import assert from "node:assert/strict";
import test from "node:test";
import { evaluateOpportunity, gasInUsdc, hasMarginalSpread, splitSurplus } from "../script/replay-policy.mjs";

test("marginal spread must clear both swap fees in the right direction", () => {
  assert.equal(hasMarginalSpread(10000n, 10002n, 100, 500), false);
  assert.equal(hasMarginalSpread(10000n, 10004n, 100, 500), true);
  assert.equal(hasMarginalSpread(10004n, 10000n, 100, 500), false);
});

test("gas converts wei into raw USDC units using the pool ratio", () => {
  const sqrtPrice = (1n << 96n) / 20_000n;
  assert.equal(gasInUsdc(100_000n, 2_000_000_000n, sqrtPrice), 500_000n);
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
