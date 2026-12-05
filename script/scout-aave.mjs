import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPublicClient, getAddress, http, zeroAddress } from "viem";
import { baseSepolia } from "viem/chains";
import { loadModularMarket, quoteModularSize, reviewModularPlan, selectModularSearch } from "./modular-scout.mjs";
import { createScoutRoutePolicy } from "./scout-route-policy.mjs";

import { aaveBaseSepoliaPool as pool, scanAaveMarket } from "./aave-scout.mjs";

const [window = "20000", ...flags] = process.argv.slice(2);
const pairFlags = flags.filter((flag) => /^--pair=0x[0-9a-f]{40},0x[0-9a-f]{40}$/i.test(flag));
const replayFlags = flags.filter((flag) => /^--at-block=\d+$/.test(flag));
const strategyFlags = flags.filter((flag) => /^--strategy=.+$/.test(flag));
assert.ok(pairFlags.length <= 1 && replayFlags.length <= 1 && strategyFlags.length <= 1
  && flags.length === pairFlags.length + replayFlags.length + strategyFlags.length,
  "Use optional --pair=<loan>,<collateral>, --at-block=<number>, and --strategy=<config.json>");
const pair = pairFlags.length ? pairFlags[0].slice("--pair=".length).split(",").map((address) => getAddress(address)) : null;
if (pair) assert.ok(pair[0] !== pair[1] && !pair.includes(zeroAddress), "Pass two distinct reserve assets");
assert.ok(!strategyFlags.length || pair, "A strategy requires an explicit Aave reserve pair");
assert.ok(/^[1-9]\d{0,4}$/.test(window) && Number(window) <= 50_000,
  "Pass a scan window of 1–50,000 blocks");
const client = createPublicClient({
  chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com"),
});
assert.equal(await client.getChainId(), baseSepolia.id, "Aave Scout requires Base Sepolia");
const block = await client.getBlock(replayFlags.length ? { blockNumber: BigInt(replayFlags[0].slice("--at-block=".length)) }
  : { blockTag: strategyFlags.length ? "latest" : "finalized" });
const fromBlock = block.number + 1n - BigInt(window);
assert.ok(fromBlock >= 0n, "Scan window precedes genesis");
const { discovered, positions, provider } = await scanAaveMarket({ client, pool, pair, fromBlock, block });
let strategyResult;
if (strategyFlags.length) {
  const policy = JSON.parse(await readFile(strategyFlags[0].slice("--strategy=".length), "utf8"));
  assert.match(policy.strategyId, /^0x[0-9a-f]{64}$/i, "Invalid strategy ID");
  const costs = Object.fromEntries(["minimumNet", "baseCost", "combinedCost", "arbInput"].map((name) => {
    const value = policy[name];
    assert.ok(typeof value === "string" && /^\d{1,36}$/.test(value), `Invalid ${name}`);
    return [name, BigInt(value)];
  }));
  assert.ok(costs.minimumNet > 0n && costs.arbInput > 0n && costs.combinedCost >= costs.baseCost, "Invalid quote policy");
  const context = await loadModularMarket({ chainId: baseSepolia.id,
    client, executor: getAddress(policy.executor), strategyId: policy.strategyId, aave: { pool, loan: pair[0], collateral: pair[1] },
    salePool: policy.salePool, alternativePool: policy.alternativePool, block,
  });
  const candidates = positions.filter((position) => position.liquidatable)
    .sort((a, b) => a.debtInReserve > b.debtInReserve ? -1 : a.debtInReserve < b.debtInReserve ? 1 : 0).slice(0, 8);
  strategyResult = { checkedBorrowers: candidates.length, quote: null };
  if (candidates.length) {
    const search = await selectModularSearch(context, createScoutRoutePolicy());
    let best;
    for (const { borrower, debtInReserve, collateralInReserve } of candidates) {
      const quote = await quoteModularSize(context, { borrower, principal: debtInReserve, seizedAssets: collateralInReserve },
        { ...costs, deadlineSeconds: 120n, loanBufferBps: 10n }, search);
      if (quote.trade && (!best || quote.expectedNet > best.expectedNet)) best = quote;
    }
    strategyResult = { ...strategyResult, discovery: search, quote: best ?? null };
    if (best && replayFlags.length === 0) strategyResult.review = await reviewModularPlan(context, best.trade);
  }
}
assert.equal((await client.getBlock({ blockNumber: block.number })).hash, block.hash, "Aave snapshot changed");
console.log(JSON.stringify({ chainId: baseSepolia.id, pool, fromBlock, blockNumber: block.number, blockHash: block.hash,
  ...(pair && { pair: { loan: pair[0], collateral: pair[1] }, provider }),
  ...strategyResult, discovered, positions }, (_, value) => typeof value === "bigint" ? String(value) : value));
