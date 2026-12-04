import assert from "node:assert/strict";
import {
  ContractFunctionRevertedError, createPublicClient, decodeErrorResult, encodeAbiParameters, formatUnits, http, keccak256, parseAbi, parseAbiItem,
  isAddress, parseAbiParameters, parseUnits, zeroAddress,
} from "viem";
import { base, mainnet } from "viem/chains";
import { DEFAULT_SURPLUS_SPLIT, evaluateOpportunity, firstBlockAtOrAfter, gasInUsdc, isVolatileSwap, splitSurplus } from "./replay-policy.mjs";
import { enumerateCycles, rankCycles } from "./route-graph.mjs";

const marketName = process.env.REPLAY_CHAIN ?? "ethereum";
assert.ok(marketName === "ethereum" || marketName === "base", "REPLAY_CHAIN must be ethereum or base");
const onBase = marketName === "base";
const chain = onBase ? base : mainnet;
const [poolManager, stateView, quoter, usdc] = onBase ? [
  "0x498581ff718922c3f8e6a244956af099b2652b2b", "0xa3c0c9b65bad0b08107aa264b0f3db444b867a71",
  "0xe1a6c5803e3c44368b171bd680c7d32dfc92ca47", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
] : [
  "0x000000000004444c5dc75cb358380d2e3de08a90", "0x7ffe42c4a5deea5b0fec41c94c136cf115597227",
  "0x99bd42b2b22e531f283b7f8a86dff631eb16a9d1", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
];
const feeOracle = "0x420000000000000000000000000000000000000f";
const feeOracleAbi = parseAbi([
  "function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)",
  "function getOperatorFee(uint256 gasUsed) view returns (uint256)",
]);
const keyAbi = parseAbiParameters("address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks");
const feeTiers = onBase ? [[500, 10], [3000, 60], [100, 1]] : [[100, 1], [500, 10]];
const pools = feeTiers.map(([fee, tickSpacing]) => ({
  currency0: zeroAddress, currency1: usdc, fee, tickSpacing, hooks: zeroAddress,
}));
const extraPools = JSON.parse(process.env.REPLAY_EXTRA_POOLS ?? "[]");
assert.ok(Array.isArray(extraPools) && extraPools.length <= 10, "Supply up to ten extra pool keys");
for (const { currency0, currency1, fee, tickSpacing, hooks = zeroAddress } of extraPools) {
  assert.ok(isAddress(currency0) && isAddress(currency1), "Invalid pool currencies");
  const [lower, higher] = [currency0.toLowerCase(), currency1.toLowerCase()];
  assert.ok(lower < higher, "Pool currencies must be in canonical order");
  assert.ok(Number.isInteger(fee) && fee >= 0 && fee < 1_000_000, "Use a static fee below 100%");
  assert.ok(Number.isInteger(tickSpacing) && tickSpacing >= 1 && tickSpacing <= 32_767, "Invalid tick spacing");
  assert.equal(hooks, zeroAddress, "Extra pools must be hookless");
  pools.push({ currency0: lower, currency1: higher, fee, tickSpacing, hooks: zeroAddress });
}
const poolIds = pools.map((p) => keccak256(encodeAbiParameters(keyAbi,
  [p.currency0, p.currency1, p.fee, p.tickSpacing, p.hooks])));
assert.equal(new Set(poolIds).size, poolIds.length, "Duplicate pool keys");
const swapEvent = parseAbiItem(
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
);
const stateAbi = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)",
]);
const quoterAbi = parseAbi([
  "struct PathKey { address intermediateCurrency; uint24 fee; int24 tickSpacing; address hooks; bytes hookData; }",
  "struct QuoteExactParams { address exactCurrency; PathKey[] path; uint128 exactAmount; }",
  "function quoteExactInput(QuoteExactParams params) returns (uint256 amountOut, uint256 gasEstimate)",
  "error UnexpectedRevertBytes(bytes revertData)",
  "error NotEnoughLiquidity(bytes32 poolId)",
]);
const sizes = ["1000", "5000", "20000"].map((size) => parseUnits(size, 6));

function envInt(name, fallback, min, max) {
  const value = process.env[name] ?? String(fallback);
  assert.match(value, /^[0-9]+$/, name);
  const parsed = BigInt(value);
  assert.ok(parsed >= min && parsed <= max, name);
  return parsed;
}

const blockCount = envInt("REPLAY_BLOCKS", 64, 2n, 10000n);
const maxHops = Number(envInt("REPLAY_MAX_HOPS", 4, 2n, 8n));
const cycles = enumerateCycles(pools, usdc, 0, maxHops);
const gasUnits = envInt("REPLAY_TRADE_GAS", 950000, 21000n, 5000000n);
const extraHopGas = envInt("REPLAY_EXTRA_HOP_GAS", 150000, 0n, 1000000n);
const failedGasUnits = envInt("REPLAY_FAILED_GAS", 150000, 21000n, 5000000n);
const priorityGwei = envInt("REPLAY_PRIORITY_GWEI", 1, 0n, 50n);
const priorityWei = envInt("REPLAY_PRIORITY_WEI", onBase ? 1_000_000n : priorityGwei * 1_000_000_000n, 0n, 50_000_000_000n);
const delaySeconds = onBase ? envInt("REPLAY_DELAY_SECONDS", 8, 1n, 60n) : null;
const baseTxBytes = onBase ? envInt("REPLAY_BASE_TX_BYTES", 1920, 128n, 8192n) : null;
const volatileBps = onBase ? envInt("REPLAY_VOLATILE_BPS", 80, 1n, 5000n) : null;
const lpPolicy = process.env.REPLAY_LP_POLICY ?? "gross";
assert.ok(lpPolicy === "gross" || lpPolicy === "gas-first", "REPLAY_LP_POLICY must be gross or gas-first");
const lpBps = envInt("REPLAY_LP_BPS", DEFAULT_SURPLUS_SPLIT.lpBps, 1n, 9999n);
const agentsBps = envInt("REPLAY_AGENTS_BPS", DEFAULT_SURPLUS_SPLIT.agentsBps, 0n, 9999n);
const inferencePerReview = envInt("REPLAY_INFERENCE_MICRO_USDC", 5000, 0n, 1000000000n);
assert.ok(lpBps + agentsBps <= 10_000n, "Split exceeds 100%");

const client = createPublicClient({
  chain,
  transport: http(onBase ? process.env.BASE_REPLAY_RPC_URL ?? "https://base-rpc.publicnode.com"
    : process.env.ETHEREUM_REPLAY_RPC_URL ?? "https://ethereum-rpc.publicnode.com", {
    retryCount: 1, timeout: 12_000,
  }),
});

async function quoteRoundTrip(blockNumber, route, input) {
  const path = route.map(({ pool, to }) => {
    const { fee, tickSpacing, hooks } = pools[pool];
    return { intermediateCurrency: to, fee, tickSpacing, hooks, hookData: "0x" };
  });
  try {
    const { result: [amountOut] } = await client.simulateContract({
      address: quoter, abi: quoterAbi, functionName: "quoteExactInput",
      args: [{ exactCurrency: usdc, path, exactAmount: input }], blockNumber,
    });
    return amountOut - input;
  } catch (error) {
    const revert = error.walk?.((cause) => cause instanceof ContractFunctionRevertedError);
    const name = revert?.data?.errorName;
    if (name === "NotEnoughLiquidity") return null;
    if (name === "UnexpectedRevertBytes") {
      try {
        if (decodeErrorResult({ abi: quoterAbi, data: revert.data.args[0] }).errorName === "NotEnoughLiquidity") return null;
      } catch {
        // Re-throw the original provider error below to retain its context.
      }
    }
    throw error;
  }
}

async function readOpeningState(blockNumber) {
  return Promise.all(poolIds.map(async (id) => {
    const [slot, liquidity] = await Promise.all(["getSlot0", "getLiquidity"].map((functionName) =>
      client.readContract({ address: stateView, abi: stateAbi, functionName, args: [id], blockNumber })));
    assert.ok(slot[0] > 0n && liquidity > 0n, `Pool is not active at opening block: ${id}`);
    return slot[0];
  }));
}

const headerCache = new Map();
async function headerAt(blockNumber) {
  if (!headerCache.has(blockNumber)) {
    const { baseFeePerGas, timestamp } = await client.getBlock({ blockNumber });
    assert.ok(baseFeePerGas != null, `Missing base fee at ${blockNumber}`);
    headerCache.set(blockNumber, { timestamp, price: baseFeePerGas + priorityWei });
  }
  return headerCache.get(blockNumber);
}

const timestampAt = async (block) => (await headerAt(block)).timestamp;
const feesAtCurrentBlock = new Map();
let cachedFeeBlock;
async function costsAtClose(blockNumber, sqrtPrice, hops) {
  const routeGasUnits = gasUnits + BigInt(hops - 2) * extraHopGas;
  if (cachedFeeBlock !== blockNumber) {
    cachedFeeBlock = blockNumber;
    feesAtCurrentBlock.clear();
  }
  if (onBase && !feesAtCurrentBlock.has(hops)) {
    const calls = [
      ["getL1FeeUpperBound", baseTxBytes + BigInt(hops - 2) * 128n],
      ["getOperatorFee", routeGasUnits],
      ["getOperatorFee", failedGasUnits],
    ].map(([functionName, value]) => ({ address: feeOracle, abi: feeOracleAbi, functionName, args: [value] }));
    feesAtCurrentBlock.set(hops, await client.multicall({ contracts: calls, blockNumber, allowFailure: false }));
  }
  const [l1Wei, operatorWei, failedOperatorWei] = feesAtCurrentBlock.get(hops) ?? [0n, 0n, 0n];
  const { price } = await headerAt(blockNumber);
  return {
    gas: gasInUsdc(routeGasUnits, price, sqrtPrice, l1Wei + operatorWei),
    failedGas: gasInUsdc(failedGasUnits, price, sqrtPrice, l1Wei + failedOperatorWei),
    l1DataFee: onBase ? gasInUsdc(0n, 0n, sqrtPrice, l1Wei) : undefined,
    operatorFee: onBase ? gasInUsdc(0n, 0n, sqrtPrice, operatorWei) : undefined,
  };
}

const payoutFor = (gross, gas) => splitSurplus(gross, lpBps, agentsBps, lpPolicy === "gas-first" ? gas : 0n);

async function main() {
  assert.equal(await client.getChainId(), chain.id, `Historical RPC must be ${chain.name}`);
  const head = await client.getBlockNumber();
  let defaultEnd = head - 2n;
  if (onBase && process.env.REPLAY_END_BLOCK === undefined) {
    const firstTooRecent = await firstBlockAtOrAfter(timestampAt, head - 2048n, head, await timestampAt(head) - delaySeconds);
    defaultEnd = firstTooRecent - 1n;
  }
  const end = envInt("REPLAY_END_BLOCK", defaultEnd, blockCount, head - 1n);
  const start = end - blockCount + 1n;
  const lookaheadEnd = onBase
    ? await firstBlockAtOrAfter(timestampAt, end + 1n, head, (await timestampAt(end)) + delaySeconds)
    : end + 1n;
  assert.notEqual(lookaheadEnd, null, "Replay end is too recent for the configured delay");
  const opening = await readOpeningState(start - 1n);
  const logs = [];
  for (let first = start; first <= lookaheadEnd; first += 100n) {
    const last = first + 99n < lookaheadEnd ? first + 99n : lookaheadEnd;
    logs.push(...await client.getLogs({
      address: poolManager, event: swapEvent, args: { id: poolIds },
      fromBlock: first, toBlock: last, strict: true,
    }));
  }
  logs.sort((a, b) => a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1);
  const prices = [...opening];
  const closes = new Map();
  const touched = new Map();
  const volatile = new Set();
  let cursor = 0;
  for (let block = start; block <= lookaheadEnd; block++) {
    while (cursor < logs.length && logs[cursor].blockNumber === block) {
      const { id, sqrtPriceX96 } = logs[cursor++].args;
      const index = poolIds.indexOf(id.toLowerCase());
      assert.notEqual(index, -1, "Swap log does not match a watched pool");
      if (onBase && isVolatileSwap(prices[index], sqrtPriceX96, volatileBps)) volatile.add(block);
      prices[index] = sqrtPriceX96;
      if (!touched.has(block)) touched.set(block, new Set());
      touched.get(block).add(index);
    }
    closes.set(block, [...prices]);
  }

  const reviews = [];
  let nextSignalBlock = start;
  let marginalBlocks = 0;
  let quoteCount = 0;
  let liquidityRejections = 0;
  let positiveGrossQuotes = 0;
  let bestGross;
  const cohort = () => ({
    changedBlocks: 0, signals: 0, initialQuotes: 0, positiveGrossQuotes: 0, reviewed: 0,
    positiveAfterDelay: 0, stressedNet: 0n,
  });
  const cohorts = { ordinary: cohort(), volatile: cohort() };
  for (let block = start; block <= end; block++) {
    if (!touched.has(block)) continue;
    const category = cohorts[volatile.has(block) ? "volatile" : "ordinary"];
    category.changedBlocks++;
    if (block < nextSignalBlock) continue;
    const close = closes.get(block);
    const candidates = rankCycles(cycles, pools, close, touched.get(block), 12);
    if (!candidates.length) continue;
    marginalBlocks++;
    category.signals++;
    let best;
    for (const route of candidates) {
      let costs;
      const sizeQuotes = await Promise.all(sizes.map(async (input) => ({
        input, gross: await quoteRoundTrip(block, route, input),
      })));
      for (const { input, gross } of sizeQuotes) {
        quoteCount++;
        category.initialQuotes++;
        if (gross === null) {
          liquidityRejections++;
          continue;
        }
        if (gross <= 0n) continue;
        positiveGrossQuotes++;
        category.positiveGrossQuotes++;
        costs ??= await costsAtClose(block, close[0], route.length);
        const { gas, l1DataFee } = costs;
        const split = payoutFor(gross, gas);
        const modeledNet = split.agents + split.treasury - gas - inferencePerReview;
        if (!bestGross || gross > bestGross.gross) {
          bestGross = { block, route, input, gross, gas, l1DataFee, lpRebate: split.lpRebate, modeledNet };
        }
        if (modeledNet > 0n && (!best || modeledNet > best.modeledNet)) {
          best = { block, route, input, gross, modeledNet };
        }
      }
    }
    if (!best) continue;
    const timestamp = onBase ? await timestampAt(block) : null;
    const next = onBase ? await firstBlockAtOrAfter(timestampAt, block + 1n, lookaheadEnd, timestamp + delaySeconds) : block + 1n;
    assert.notEqual(next, null, "Missing block after the configured delay");
    nextSignalBlock = next + 1n;
    const review = await evaluateOpportunity(best, async (candidate) => {
      const gross = await quoteRoundTrip(next, candidate.route, candidate.input);
      quoteCount++;
      if (gross === null) liquidityRejections++;
      const costs = await costsAtClose(next, closes.get(next)[0], candidate.route.length);
      return {
        ...costs, gross, split: payoutFor(gross !== null && gross > 0n ? gross : 0n, costs.gas),
        block: onBase ? next : undefined,
        delaySeconds: onBase ? (await timestampAt(next)) - timestamp : undefined,
      };
    }, { inferencePerReview });
    reviews.push(review);
    category.reviewed++;
    if (review.deskNet !== undefined) category.positiveAfterDelay++;
    category.stressedNet += review.deskNet ?? -review.inference - review.stressFailureGas;
  }

  const sum = (key) => reviews.reduce((total, entry) => total + (entry[key] ?? 0n), 0n);
  // Verify both historical quote legs even when no candidate clears the filter.
  const smokeRoundTrip = await quoteRoundTrip(end, cycles[0], sizes[0]);
  assert.notEqual(smokeRoundTrip, null, "Default ETH/USDC route has insufficient liquidity");
  const smokeFees = onBase ? await costsAtClose(end, closes.get(end)[0], cycles[0].length) : undefined;
  const longest = cycles.reduce((best, route) => route.length > best.length ? route : best, cycles[0]);
  let longerRouteSmoke;
  if (longest.length > 2) {
    const input = parseUnits("100", 6);
    const gross = await quoteRoundTrip(end, longest, input);
    longerRouteSmoke = { route: longest, inputUsdc: "100", grossUsdc: gross === null ? null : formatUnits(gross, 6) };
  }
  const grossCapture = reviews.reduce((total, row) =>
    total + (row.deskNet !== undefined ? row.laterGross : 0n), 0n);
  const landed = cohorts.ordinary.positiveAfterDelay + cohorts.volatile.positiveAfterDelay;
  const summarizeCohort = ({ stressedNet, ...counts }) => ({ ...counts, stressedNetUsdc: formatUnits(stressedNet, 6) });
  console.log(JSON.stringify({
    chainId: chain.id, settlement: "USDC", poolIds, cycles: cycles.length, maxHops, start, end,
    lookaheadEnd: onBase ? lookaheadEnd : undefined,
    elapsedSeconds: onBase ? (await timestampAt(end)) - (await timestampAt(start)) : undefined,
    swapsObservedIncludingLookahead: logs.length,
    touchedBlocks: cohorts.ordinary.changedBlocks + cohorts.volatile.changedBlocks,
    marginalBlocks, roundTripQuotes: quoteCount, positiveGrossQuotes,
    liquidityRejections,
    bestInitialGrossUsdc: formatUnits(bestGross?.gross ?? 0n, 6),
    bestGrossCandidate: bestGross && {
      block: bestGross.block, route: bestGross.route, inputUsdc: formatUnits(bestGross.input, 6),
      grossUsdc: formatUnits(bestGross.gross, 6), lpRebateUsdc: formatUnits(bestGross.lpRebate, 6),
      gasUsdc: formatUnits(bestGross.gas, 6), netUsdc: formatUnits(bestGross.modeledNet, 6),
      l1DataFeeUsdc: bestGross.l1DataFee === undefined ? undefined : formatUnits(bestGross.l1DataFee, 6),
    },
    smokeRoundTripUsdc: formatUnits(smokeRoundTrip, 6),
    smokeFeesUsdc: smokeFees && {
      total: formatUnits(smokeFees.gas, 6), l1DataUpperBound: formatUnits(smokeFees.l1DataFee, 6),
      operator: formatUnits(smokeFees.operatorFee, 6),
    },
    longerRouteSmoke, modelCalls: 0, reviewed: reviews.length,
    positiveAtNextClose: onBase ? undefined : landed,
    positiveAtDelayedClose: onBase ? landed : undefined,
    cohorts: onBase ? Object.fromEntries(Object.entries(cohorts).map(([key, counts]) => [key, summarizeCohort(counts)])) : undefined,
    assumptions: { inputSizesUsdc: sizes.map((size) => formatUnits(size, 6)), gasUnits, failedGasUnits,
      extraHopGas: longest.length > 2 ? extraHopGas : undefined,
      priorityGwei: onBase ? undefined : priorityGwei, priorityWei,
      delaySeconds: onBase ? delaySeconds : undefined, volatileBps: onBase ? volatileBps : undefined,
      unsignedTwoHopTransactionBytes: onBase ? baseTxBytes : undefined,
      lpPolicy, lpBps, agentsBps, inferenceUsdcPerReview: formatUnits(inferencePerReview, 6) },
    usdc: {
      conditionalCapturedSurplus: formatUnits(grossCapture, 6),
      lpRebates: formatUnits(sum("lpRebate"), 6),
      operatorTreasuryGross: formatUnits(sum("treasury"), 6),
      successfulGas: formatUnits(sum("gas"), 6),
      successfulL1DataFeesIncludedInGas: onBase ? formatUnits(sum("l1DataFee"), 6) : undefined,
      inference: formatUnits(sum("inference"), 6),
      stressedFailedSubmissionGas: formatUnits(sum("stressFailureGas"), 6),
      deskNetWithPreflight: formatUnits(sum("treasury") + sum("agents") - sum("gas") - sum("inference"), 6),
      deskNetWithFailedSubmissions: formatUnits(
        sum("treasury") + sum("agents") - sum("gas") - sum("inference") - sum("stressFailureGas"), 6),
    },
    interpretation: onBase
      ? "Conditional quotes at the first block close after the modeled delay. No orders, inclusion guarantees, or actual revenue."
      : "Conditional next-block-close quotes. No orders, inclusion guarantees, or actual revenue.",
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
