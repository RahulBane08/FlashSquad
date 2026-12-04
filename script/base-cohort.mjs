import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { createPublicClient, decodeEventLog, http, parseAbi, parseAbiItem, toEventSelector } from "viem";
import { base } from "viem/chains";
import { DEFAULT_SURPLUS_SPLIT, firstBlockAtOrAfter, splitSurplus } from "./replay-policy.mjs";

const weth = "0x4200000000000000000000000000000000000006";
const cbeth = "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22";
const cbbtc = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const pool1 = "0x03bf20662f76312aec31ef28d4a024e1eca108af";
const pool2 = "0x5e3c5083f27654fac92126cb3fbd8773306cd90d";
const elfomo = "0xf0f0f0f0fb0d738452efd03a28e8be14c76d5f73";
const aeroQuoter = "0x1ddfec5058180c207f55bb77d95acdd0d8227868";
const gasOracle = "0x420000000000000000000000000000000000000f";
const elfomoTrade = parseAbiItem("event ElfomoTrade(uint256 indexed quoteId,uint256 indexed partnerId,address executor,address receiver,address fromToken,address toToken,uint256 fromAmount,uint256 toAmount)");
const aeroSwap = parseAbiItem("event Swap(address indexed sender,address indexed recipient,int256 amount0,int256 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick)");
const transferEvent = parseAbiItem("event Transfer(address indexed from,address indexed to,uint256 value)");
const abi = parseAbi([
  "function quoteExactInputSingleV3(address pool,address tokenIn,uint256 amountIn,uint160 sqrtPriceLimitX96) returns (uint256,uint160,uint32)",
  "function getAmountOut(address fromToken,address toToken,uint256 fromAmount) view returns (uint256)",
  "function getOperatorFee(uint256 gasUsed) view returns (uint256)",
]);

function eventArgs(receipt, event, address) {
  const topic = toEventSelector(event);
  return receipt.logs.filter((log) => log.address.toLowerCase() === address && log.topics[0] === topic)
    .map((log) => decodeEventLog({ abi: [event], topics: log.topics, data: log.data }).args);
}

function isPair(leg, from, to) {
  return leg.fromToken.toLowerCase() === from && leg.toToken.toLowerCase() === to;
}

export function verifyCycle(receipt) {
  if (receipt.status !== "success" || !receipt.to) return null;
  const bot = receipt.to.toLowerCase();
  const [first, ...extraFirst] = eventArgs(receipt, aeroSwap, pool1);
  const [second, ...extraSecond] = eventArgs(receipt, aeroSwap, pool2);
  const elfomoLegs = eventArgs(receipt, elfomoTrade, elfomo);
  if (!first || !second || extraFirst.length || extraSecond.length || elfomoLegs.length !== 2) return null;
  const third = elfomoLegs.find((leg) => isPair(leg, cbbtc, usdc));
  const fourth = elfomoLegs.find((leg) => isPair(leg, usdc, weth));
  const amountIn = first.amount1;
  if (!third || !fourth || amountIn <= 0n || first.amount0 >= 0n || second.amount1 >= 0n ||
      -first.amount0 !== second.amount0 || -second.amount1 !== third.fromAmount ||
      third.toAmount <= 0n || third.toAmount !== fourth.fromAmount || fourth.toAmount <= 0n) return null;

  const wethTransfers = eventArgs(receipt, transferEvent, weth);
  const repayments = wethTransfers.filter((t) => t.from.toLowerCase() === bot && t.to.toLowerCase() === pool1);
  const received = wethTransfers.filter((t) => t.to.toLowerCase() === bot);
  if (repayments.length !== 1 || repayments[0].value !== amountIn ||
      received.length !== 1 || received[0].value !== fourth.toAmount ||
      fourth.receiver.toLowerCase() !== bot) return null;
  return { amountIn, amountOut: fourth.toAmount, gross: fourth.toAmount - amountIn };
}

async function quoteCycle(client, blockNumber, amountIn) {
  async function quoteAero(pool, tokenIn, amount) {
    const { result } = await client.simulateContract({
      address: aeroQuoter, abi, blockNumber, functionName: "quoteExactInputSingleV3", args: [pool, tokenIn, amount, 0n],
    });
    return result[0];
  }
  const quoteElfomo = (from, to, amount) => client.readContract({
    address: elfomo, abi, blockNumber, functionName: "getAmountOut", args: [from, to, amount],
  });
  const amountCbeth = await quoteAero(pool1, weth, amountIn);
  const amountCbbtc = await quoteAero(pool2, cbeth, amountCbeth);
  const amountUsdc = await quoteElfomo(cbbtc, usdc, amountCbbtc);
  return quoteElfomo(usdc, weth, amountUsdc);
}

export function assessQuote(amountIn, amountOut, gasProxy, inferenceWei, lpBps) {
  const gross = amountOut - amountIn;
  const { lpRebate } = splitSurplus(gross, lpBps, 0n, gasProxy);
  const net = gross - gasProxy - inferenceWei - lpRebate;
  return { gross, lpRebate, net, passes: net > 0n };
}

export function classifyReview(now, later) {
  if (!now.passes) return "not-proposed";
  return later.passes ? "survived" : "expired";
}

export async function sampleReviewDelays(block, end, assessAt, timestampAt, delays) {
  const now = await assessAt(block);
  if (!now.passes) return { block, now, reviews: [] };

  const origin = await timestampAt(block);
  const reviews = await Promise.all(delays.map(async (delaySeconds) => {
    const delayedBlock = await firstBlockAtOrAfter(timestampAt, block + 1n, end, origin + delaySeconds);
    if (delayedBlock === null) return { delaySeconds, outcome: "unavailable" };
    const later = await assessAt(delayedBlock);
    return { delaySeconds, delayedBlock, later, outcome: classifyReview(now, later) };
  }));
  return { block, now, reviews };
}

async function latencyStudy(assessAt, timestampAt) {
  const delays = [1n, 2n, 8n];
  const stride = 83n;
  const windows = [];
  for (const start of [65_962_200n, 65_963_500n, 65_964_800n]) {
    const end = start + 850n;
    const samples = [];
    for (let index = 0n; index < 10n; index++) {
      samples.push(await sampleReviewDelays(start + index * stride, end, assessAt, timestampAt, delays));
    }
    windows.push({ start, end, samples });
  }
  const positiveControl = await sampleReviewDelays(65_961_556n, 65_962_000n, assessAt, timestampAt, delays);
  return { delays, stride, windows, positiveControl };
}

async function main() {
  const args = process.argv.slice(2);
  assert.ok(args.length === 0 || (args.length === 1 && args[0] === "--latency-study"), "Expected --latency-study or no arguments");
  const measureLatency = args.length === 1;
  const rpc = process.env.BASE_REPLAY_RPC_URL ?? "https://base-rpc.publicnode.com";
  const client = createPublicClient({ chain: base, transport: http(rpc, { retryCount: 1, timeout: 15_000 }) });
  assert.equal(await client.getChainId(), base.id, "Historical RPC must be Base");

  const discoveryStart = 65_959_000n;
  const discoveryEnd = 65_959_506n;
  const holdoutStart = 65_961_000n;
  const holdoutEnd = 65_962_000n;
  const stride = 139n;
  const delaySeconds = 8n;
  const lpBps = BigInt(process.env.COHORT_LP_BPS ?? DEFAULT_SURPLUS_SPLIT.lpBps);
  const inferenceWei = BigInt(process.env.COHORT_INFERENCE_WEI ?? 0);
  assert.ok(lpBps >= 0n && lpBps <= 10_000n && inferenceWei >= 0n, "Invalid cohort costs");

  const candidates = new Map();
  const logs = await client.getLogs({ address: elfomo, event: elfomoTrade, fromBlock: discoveryStart, toBlock: discoveryEnd, strict: true });
  for (const log of logs) {
    if (isPair(log.args, cbbtc, usdc)) candidates.set(log.transactionHash, false);
  }
  for (const log of logs) {
    if (candidates.has(log.transactionHash) && isPair(log.args, usdc, weth)) candidates.set(log.transactionHash, true);
  }
  const trades = [];
  const excluded = [];
  for (const [hash, eligible] of candidates) {
    if (!eligible) continue;
    const receipt = await client.getTransactionReceipt({ hash });
    const cycle = verifyCycle(receipt);
    if (!cycle) {
      excluded.push(hash);
      continue;
    }
    assert.ok(receipt.l1Fee != null, `Missing Base L1 fee for ${hash}`);
    const operator = await client.readContract({
      address: gasOracle, abi, blockNumber: receipt.blockNumber, functionName: "getOperatorFee", args: [receipt.gasUsed],
    });
    const fee = receipt.gasUsed * receipt.effectiveGasPrice + receipt.l1Fee + operator;
    trades.push({ hash, block: receipt.blockNumber, ...cycle, fee, net: cycle.gross - fee });
  }
  const report = {
    route: "WETH → cbETH → cbBTC → USDC → WETH",
    discovery: { start: discoveryStart, end: discoveryEnd, trades, excluded },
  };
  const costs = { lpBps, inferenceWei };
  const holdout = { start: holdoutStart, end: holdoutEnd, stride, delaySeconds, ...costs, samples: [] };
  if (measureLatency) report.latency = { ...costs, windows: [] };
  else report.holdout = holdout;
  if (trades.length >= 2) {
    const sizes = trades.map((trade) => trade.amountIn).sort((a, b) => a < b ? -1 : Number(a > b));
    const amountIn = sizes[Math.floor((sizes.length - 1) / 2)];
    const gasProxy = trades.reduce((max, trade) => trade.fee > max ? trade.fee : max, 0n);
    const timestamps = new Map();
    function timestampAt(blockNumber) {
      if (!timestamps.has(blockNumber)) {
        timestamps.set(blockNumber, client.getBlock({ blockNumber }).then((header) => header.timestamp));
      }
      return timestamps.get(blockNumber);
    }
    const assessAt = async (block) => assessQuote(amountIn, await quoteCycle(client, block, amountIn), gasProxy, inferenceWei, lpBps);
    if (measureLatency) {
      report.latency = { ...costs, amountIn, gasProxy, ...await latencyStudy(assessAt, timestampAt) };
      return report;
    }

    Object.assign(holdout, { amountIn, gasProxy });
    for (let block = holdoutStart; block <= holdoutEnd; block += stride) {
      const target = await timestampAt(block) + delaySeconds;
      const delayedBlock = await firstBlockAtOrAfter(timestampAt, block + 1n, holdoutEnd, target);
      if (delayedBlock === null) break;
      const [now, later] = await Promise.all([assessAt(block), assessAt(delayedBlock)]);
      holdout.samples.push({ block, delayedBlock, now, later, outcome: classifyReview(now, later) });
    }
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((report) => {
    console.log(JSON.stringify(report, (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
  }).catch((error) => {
    console.error(error.shortMessage ?? error.message);
    process.exitCode = 1;
  });
}
