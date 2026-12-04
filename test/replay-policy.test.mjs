import assert from "node:assert/strict";
import test from "node:test";
import { evaluateOpportunity, firstBlockAtOrAfter, gasInUsdc, isVolatileSwap, splitSurplus } from "../script/replay-policy.mjs";
import { enumerateCycles, rankCycles } from "../script/route-graph.mjs";

const pools = [["a", "u"], ["a", "u"], ["a", "b"], ["b", "c"], ["c", "u"], ["b", "u"]]
  .map(([currency0, currency1]) => ({ currency0, currency1, fee: 500 }));

test("cycle search closes through the rebate pool and obeys a configurable hop cap", () => {
  for (const [cap, expected] of [[2, [2, 2]], [3, [2, 2, 3, 3]], [4, [2, 2, 3, 3, 4, 4]]]) {
    const routes = enumerateCycles(pools, "u", 0, cap);
    assert.deepEqual(routes.map((route) => route.length).sort(), expected);
    for (const route of routes) {
      assert.equal(route.at(-1).to, "u");
      assert.equal(new Set(route.map((step) => step.to)).size, route.length);
      assert.equal(new Set(route.map((step) => step.pool)).size, route.length);
      assert.ok(route.some((step) => step.pool === 0));
    }
  }
});

test("the marginal screen selects the strongest changed cycle after fees", () => {
  const routes = enumerateCycles(pools, "u", 0, 4);
  const q96 = 1n << 96n;
  const prices = [q96, q96 * 110n / 100n, q96, q96 * 120n / 100n, q96, q96];
  const ranked = rankCycles(routes, pools, prices, new Set([1, 3]), 1);
  assert.deepEqual(ranked.map((route) => route.map((step) => step.pool)), [[0, 2, 3, 4]]);
  assert.deepEqual(rankCycles(routes, pools, prices, new Set([5]), 12), []);
  const feeOnly = [q96, q96 * 10002n / 10000n, q96, q96, q96, q96];
  assert.deepEqual(rankCycles(routes, pools, feeOnly, new Set([0]), 12), []);
});

test("marginal spread must clear both swap fees in the right direction", () => {
  const pair = [{ ...pools[0], fee: 100 }, pools[1]];
  const routes = enumerateCycles(pair, "u", 0, 2);
  const updated = new Set([0]);
  assert.deepEqual(rankCycles(routes, pair, [10000n, 10002n], updated, 12), []);
  assert.deepEqual(rankCycles(routes, pair, [10000n, 10004n], updated, 12), [routes[0]]);
  assert.deepEqual(rankCycles(routes, pair, [10004n, 10000n], updated, 12), [routes[1]]);
});

test("gas converts wei into raw USDC units using the pool ratio", () => {
  const sqrtPrice = (1n << 96n) / 20_000n;
  assert.equal(gasInUsdc(100_000n, 2_000_000_000n, sqrtPrice), 500_000n);
  assert.equal(gasInUsdc(100_000n, 2_000_000_000n, sqrtPrice, 40_000_000_000_000n), 600_000n);
});

test("delay search selects the first eligible close across repeated block timestamps", async () => {
  const timestamps = [100n, 100n, 101n, 101n, 102n, 102n, 104n];
  const read = async (block) => timestamps[Number(block)];
  assert.equal(await firstBlockAtOrAfter(read, 1n, 6n, 102n), 4n);
  assert.equal(await firstBlockAtOrAfter(read, 1n, 6n, 103n), 6n);
  assert.equal(await firstBlockAtOrAfter(read, 1n, 6n, 105n), null);
});

test("volatility uses the price change in either direction and an 80 bps cutoff", () => {
  assert.equal(isVolatileSwap(10000n, 10039n, 80n), false);
  assert.equal(isVolatileSwap(10000n, 10040n, 80n), true);
  assert.equal(isVolatileSwap(10000n, 9959n, 80n), true);
});

test("gas-first sensitivity changes only the donation basis and conserves gross surplus", () => {
  assert.deepEqual(splitSurplus(2_814_752n, 4000n, 1800n, 1_706_766n), {
    lpRebate: 443_194n, agents: 168_885n * 3n, treasury: 1_864_903n,
  });
  assert.equal(splitSurplus(5n, 4000n, 1800n, 9n).lpRebate, 0n);
});

test("positive initial quote expires when the same trade fails the next-close cost screen", async () => {
  const candidate = { block: 5n, input: 2000n, gross: 500n };
  const later = { gross: 100n, gas: 59n, failedGas: 10n, split: splitSurplus(100n, 4000n, 1800n) };
  const result = await evaluateOpportunity(candidate, async (request) => {
    assert.equal(request, candidate);
    return later;
  }, { inferencePerReview: 2n });
  assert.equal(result.outcome, "expired");
  assert.equal(result.laterGross, 100n);
  assert.equal(result.stressFailureGas, 10n);
  assert.equal(result.inference, 2n);
  assert.equal(result.lpRebate, undefined);
});

test("settlement conserves the surplus and charges costs to desk net once", async () => {
  const result = await evaluateOpportunity({}, async () => ({
    gross: 101n, gas: 10n, failedGas: 3n, split: splitSurplus(101n, 4000n, 1800n),
  }), { inferencePerReview: 1n });
  assert.equal(result.outcome, "positive-at-next-close");
  assert.equal(result.lpRebate, 40n);
  assert.equal(result.agents, 18n);
  assert.equal(result.treasury, 43n);
  assert.equal(result.deskNet, 50n);
});
