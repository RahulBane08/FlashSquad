import assert from "node:assert/strict";
import {
  createPublicClient, encodeAbiParameters, formatUnits, http, keccak256, parseAbi, parseAbiItem,
  parseAbiParameters, parseUnits, zeroAddress,
} from "viem";
import { mainnet } from "viem/chains";
import { evaluateOpportunity, gasInUsdc, hasMarginalSpread, splitSurplus } from "./replay-policy.mjs";

const poolManager = "0x000000000004444c5dc75cb358380d2e3de08a90";
const stateView = "0x7ffe42c4a5deea5b0fec41c94c136cf115597227";
const quoter = "0x99bd42b2b22e531f283b7f8a86dff631eb16a9d1";
const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const keyAbi = parseAbiParameters("address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks");
const pools = [[100, 1], [500, 10]].map(([fee, tickSpacing]) => ({
  currency0: zeroAddress, currency1: usdc, fee, tickSpacing, hooks: zeroAddress,
}));
const poolIds = pools.map((p) => keccak256(encodeAbiParameters(keyAbi,
  [p.currency0, p.currency1, p.fee, p.tickSpacing, p.hooks])));
const swapEvent = parseAbiItem(
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
);
const stateAbi = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)",
]);
const quoterAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)",
]);
const sizes = ["1000", "5000", "20000"].map((size) => parseUnits(size, 6));

function envInt(name, fallback, min, max) {
  const value = process.env[name] ?? String(fallback);
  assert.match(value, /^[0-9]+$/, name);
  const parsed = BigInt(value);
  assert.ok(parsed >= min && parsed <= max, name);
  return parsed;
}

const blockCount = envInt("REPLAY_BLOCKS", 64, 2n, 5000n);
const gasUnits = envInt("REPLAY_TRADE_GAS", 765000, 21000n, 5000000n);
const failedGasUnits = envInt("REPLAY_FAILED_GAS", 150000, 21000n, 5000000n);
const priorityGwei = envInt("REPLAY_PRIORITY_GWEI", 1, 0n, 50n);
const lpBps = envInt("REPLAY_LP_BPS", 4000, 1n, 9999n);
const agentsBps = envInt("REPLAY_AGENTS_BPS", 1800, 0n, 9999n);
const inferencePerReview = envInt("REPLAY_INFERENCE_MICRO_USDC", 5000, 0n, 1000000000n);
assert.ok(lpBps + agentsBps <= 10_000n, "Split exceeds 100%");

const client = createPublicClient({
  chain: mainnet,
  transport: http(process.env.ETHEREUM_REPLAY_RPC_URL ?? "https://ethereum-rpc.publicnode.com", {
    retryCount: 1, timeout: 12_000,
  }),
});

async function quoteExact(blockNumber, poolKey, zeroForOne, exactAmount) {
  const { result: [amountOut] } = await client.simulateContract({
    address: quoter, abi: quoterAbi, functionName: "quoteExactInputSingle",
    args: [{ poolKey, zeroForOne, exactAmount, hookData: "0x" }], blockNumber,
  });
  return amountOut;
}

async function quoteRoundTrip(blockNumber, buy, sell, input) {
  const ethOut = await quoteExact(blockNumber, pools[buy], false, input);
  const usdcOut = await quoteExact(blockNumber, pools[sell], true, ethOut);
  return usdcOut - input;
}

async function readOpeningState(blockNumber) {
  return Promise.all(poolIds.map(async (id) => {
    const [slot, liquidity] = await Promise.all(["getSlot0", "getLiquidity"].map((functionName) =>
      client.readContract({ address: stateView, abi: stateAbi, functionName, args: [id], blockNumber })));
    assert.ok(slot[0] > 0n && liquidity > 0n, `Pool is not active at opening block: ${id}`);
    return slot[0];
  }));
}

async function costsAtClose(blockNumber, sqrtPrice) {
  const header = await client.getBlock({ blockNumber });
  assert.ok(header.baseFeePerGas != null, `Missing base fee at ${blockNumber}`);
  const price = header.baseFeePerGas + priorityGwei * 1_000_000_000n;
  return {
    gas: gasInUsdc(gasUnits, price, sqrtPrice),
    failedGas: gasInUsdc(failedGasUnits, price, sqrtPrice),
  };
}

async function main() {
  assert.equal(await client.getChainId(), 1, "Historical RPC must be Ethereum mainnet");
  const head = await client.getBlockNumber();
  const end = envInt("REPLAY_END_BLOCK", head - 2n, blockCount, head - 1n);
  const start = end - blockCount + 1n;
  const opening = await readOpeningState(start - 1n);
  const logs = [];
  for (let first = start; first <= end + 1n; first += 100n) {
    const last = first + 99n < end + 1n ? first + 99n : end + 1n;
    logs.push(...await client.getLogs({
      address: poolManager, event: swapEvent, args: { id: poolIds },
      fromBlock: first, toBlock: last, strict: true,
    }));
  }
  logs.sort((a, b) => a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1);
  const prices = [...opening];
  const closes = new Map();
  const touched = new Set();
  let cursor = 0;
  for (let block = start; block <= end + 1n; block++) {
    while (cursor < logs.length && logs[cursor].blockNumber === block) {
      const { id, sqrtPriceX96 } = logs[cursor++].args;
      const index = poolIds.indexOf(id.toLowerCase());
      assert.notEqual(index, -1, "Log does not match either pool");
      prices[index] = sqrtPriceX96;
      touched.add(block);
    }
    closes.set(block, [...prices]);
  }

  const reviews = [];
  let nextSignalBlock = start;
  let marginalBlocks = 0;
  let quoteCount = 0;
  let positiveGrossQuotes = 0;
  let bestInitialGross = 0n;
  for (let block = start; block <= end; block++) {
    if (!touched.has(block) || block < nextSignalBlock) continue;
    const close = closes.get(block);
    const buy = close[0] <= close[1] ? 0 : 1;
    const sell = 1 - buy;
    if (!hasMarginalSpread(close[buy], close[sell], pools[buy].fee, pools[sell].fee)) continue;
    marginalBlocks++;
    const { gas } = await costsAtClose(block, close[buy]);
    let best;
    for (const input of sizes) {
      const gross = await quoteRoundTrip(block, buy, sell, input);
      quoteCount++;
      if (gross <= 0n) continue;
      positiveGrossQuotes++;
      if (gross > bestInitialGross) bestInitialGross = gross;
      const split = splitSurplus(gross, lpBps, agentsBps);
      const modeledNet = split.agents + split.treasury - gas - inferencePerReview;
      if (modeledNet > 0n && (!best || modeledNet > best.modeledNet)) {
        best = { block, buy, sell, input, gross, modeledNet };
      }
    }
    if (!best) continue;
    nextSignalBlock = block + 2n;
    reviews.push(await evaluateOpportunity(best, async (candidate) => {
      const next = candidate.block + 1n;
      const gross = await quoteRoundTrip(next, candidate.buy, candidate.sell, candidate.input);
      quoteCount++;
      const costs = await costsAtClose(next, closes.get(next)[candidate.buy]);
      return { ...costs, gross, split: splitSurplus(gross > 0n ? gross : 0n, lpBps, agentsBps) };
    }, { inferencePerReview }));
  }

  const sum = (key) => reviews.reduce((total, entry) => total + (entry[key] ?? 0n), 0n);
  // Verify both historical quote legs even when no candidate clears the filter.
  const smokeRoundTrip = await quoteRoundTrip(end, 0, 1, sizes[0]);
  const grossCapture = reviews.reduce((total, row) =>
    total + (row.outcome === "positive-at-next-close" ? row.laterGross : 0n), 0n);
  console.log(JSON.stringify({
    chainId: 1, pair: "ETH/USDC", poolIds, start, end, swapsObservedIncludingLookahead: logs.length,
    touchedBlocks: touched.size - Number(touched.has(end + 1n)),
    marginalBlocks, roundTripQuotes: quoteCount, positiveGrossQuotes,
    bestInitialGrossUsdc: formatUnits(bestInitialGross, 6), smokeRoundTripUsdc: formatUnits(smokeRoundTrip, 6), modelCalls: 0,
    reviewed: reviews.length, positiveAtNextClose: reviews.filter((r) => r.outcome === "positive-at-next-close").length,
    assumptions: { inputSizesUsdc: sizes.map((size) => formatUnits(size, 6)), gasUnits, failedGasUnits,
      priorityGwei, lpBps, agentsBps, inferenceUsdcPerReview: formatUnits(inferencePerReview, 6) },
    usdc: {
      conditionalCapturedSurplus: formatUnits(grossCapture, 6),
      lpRebates: formatUnits(sum("lpRebate"), 6),
      operatorTreasuryGross: formatUnits(sum("treasury"), 6),
      successfulGas: formatUnits(sum("gas"), 6),
      inference: formatUnits(sum("inference"), 6),
      stressedFailedSubmissionGas: formatUnits(sum("stressFailureGas"), 6),
      deskNetWithPreflight: formatUnits(sum("treasury") + sum("agents") - sum("gas") - sum("inference"), 6),
      deskNetWithFailedSubmissions: formatUnits(
        sum("treasury") + sum("agents") - sum("gas") - sum("inference") - sum("stressFailureGas"), 6),
    },
    interpretation: "Conditional next-block-close quotes. No orders, inclusion guarantees, or actual revenue.",
    reviews,
  }, (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
}

try {
  await main();
} catch (error) {
  if (error.details?.includes("Archive requests require")) {
    console.error("Replay needs historical state. Try a shorter recent window or supply an archive RPC.");
  } else {
    console.error(`Replay failed: ${error.shortMessage ?? error.message.split("\n")[0]}`);
  }
  process.exitCode = 1;
}
