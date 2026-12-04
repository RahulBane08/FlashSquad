import assert from "node:assert/strict";
import test from "node:test";
import { allocateSurplus } from "../script/liquidation-benchmark.mjs";
import { DEFAULT_SURPLUS_SPLIT } from "../script/replay-policy.mjs";

test("liquidation payouts account for debt, network fees and inference before splitting", () => {
  const result = allocateSurplus(12_001n, 10_000n, 900n, 100n, 4_000n);
  assert.deepEqual(result, { gross: 2_001n, distributable: 1_001n, lpRebate: 400n, eachAgent: 60n, treasury: 421n });
  assert.equal(result.lpRebate + 3n * result.eachAgent + result.treasury, result.distributable);
});

test("an exit that cannot cover all costs makes no payments", () => {
  const result = allocateSurplus(10_999n, 10_000n, 900n, 100n, 4_000n);
  assert.deepEqual(result, { gross: 999n, distributable: -1n, lpRebate: 0n, eachAgent: 0n, treasury: 0n });
  assert.equal(allocateSurplus(10_000n, 10_000n, 0n, 0n, 4_000n).treasury, 0n);
});

test("the LP-first policy allocates the post-cost surplus to LPs, agents and treasury", () => {
  const { lpBps, agentsBps } = DEFAULT_SURPLUS_SPLIT;
  assert.deepEqual(allocateSurplus(12_000n, 10_000n, 900n, 100n, lpBps, agentsBps), {
    gross: 2_000n, distributable: 1_000n, lpRebate: 720n, eachAgent: 60n, treasury: 100n,
  });
});
