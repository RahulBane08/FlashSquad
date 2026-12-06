import assert from "node:assert/strict";
import test from "node:test";
import { selectLiquidationRoute } from "../script/liquidation-selector.mjs";

const baseline = { state: "block:100", route: "exit", proceeds: 1_200n, debt: 1_000n, cost: 100n };
const candidate = (fields = {}) => ({ ...baseline, route: "exit+arb", ...fields });

test("picks arbitrage only when it improves net proceeds after its own costs", () => {
  assert.deepEqual(selectLiquidationRoute(baseline, [
    candidate({ proceeds: 1_300n, cost: 240n }),
    candidate({ route: "best", proceeds: 1_260n, cost: 130n }),
  ], 115n), {
    mode: "LIQUIDATION_PLUS_ARB", route: "best", expectedNet: 130n, addedNet: 30n, alternativeNet: 130n, minimumProceeds: 1_245n,
  });
});

test("reports the best alternative net even when liquidation alone wins", () => {
  const result = selectLiquidationRoute(baseline, [
    candidate({ proceeds: 1_050n }),
    candidate({ proceeds: 1_080n }),
    candidate({ proceeds: 1_020n }),
    candidate({ state: "block:101", proceeds: 2_000n }),
  ]);
  assert.equal(result.mode, "LIQUIDATION_ALONE");
  assert.equal(result.alternativeNet, -20n);
  assert.equal(selectLiquidationRoute(baseline, [null]).alternativeNet, null);
});

test("keeps liquidation alone for a net tie, missing route or mismatched simulation", () => {
  assert.equal(selectLiquidationRoute(baseline, [
    candidate({ proceeds: 1_250n, cost: 150n }),
    null,
    candidate({ state: "block:101", proceeds: 2_000n }),
    candidate({ debt: 1_001n, proceeds: 2_000n }),
  ]).mode, "LIQUIDATION_ALONE");
});

test("bounds the combined route above the baseline even with a lower configured minimum", () => {
  const result = selectLiquidationRoute(baseline, [candidate({ proceeds: 1_260n, cost: 130n })]);
  assert.equal(result.minimumProceeds, 1_231n);
});

test("skips when neither path meets the net floor or the baseline failed", () => {
  assert.deepEqual(selectLiquidationRoute(baseline, [
    candidate({ proceeds: 1_219n, cost: 110n }),
  ], 110n), { mode: "SKIP", reason: "BELOW_MINIMUM", expectedNet: 109n });
  assert.deepEqual(selectLiquidationRoute(null, []), { mode: "SKIP", reason: "BASELINE_UNAVAILABLE" });
  assert.throws(() => selectLiquidationRoute(baseline, [], 0n), /Invalid minimum/);
});
