import assert from "node:assert/strict";
import test from "node:test";
import { badDebtPrice, isLiquidatable, liquidationIncentiveFactor, maxBorrow, nextDropPrice, oraclePriceFromSqrt, poolGapBps, sqrtForGap,
  toAssetsUp }
  from "../script/morpho-edge.mjs";

const WAD = 10n ** 18n;
const lltv = 8n * 10n ** 17n; // 80%

test("the oracle price matches the pool's sqrtPriceX96, in either currency order", () => {
  // sqrt(0.25) = 0.5 -> 0.5 * 2^96; price 0.25 USDC per collateral.
  const half = 1n << 95n;
  assert.equal(oraclePriceFromSqrt(half), 25n * 10n ** 34n);
  // Collateral as currency1 inverts it: 4 per unit.
  assert.equal(oraclePriceFromSqrt(half, false), 4n * 10n ** 36n);
});

test("the borrow takes 99% of the LLTV limit", () => {
  // 2000 collateral at 0.98: value 1960, 80% = 1568, 99% = 1552.32
  const price = 98n * 10n ** 34n;
  assert.equal(maxBorrow({ collateral: 2000n * WAD, price, lltv }), 155232n * 10n ** 16n);
});

test("a 5% oracle drop makes a 99%-of-LLTV position liquidatable, and a 0.5% drop does not", () => {
  const price = 98n * 10n ** 34n, collateral = 2000n * WAD;
  const borrowed = maxBorrow({ collateral, price, lltv });
  assert.equal(isLiquidatable({ collateral, price, lltv, borrowed }), false);
  assert.equal(isLiquidatable({ collateral, price: price * 995n / 1000n, lltv, borrowed }), false);
  assert.equal(isLiquidatable({ collateral, price: price * 95n / 100n, lltv, borrowed }), true);
  // Exactly at the limit is still healthy (strict >).
  const limit = collateral * price / 10n ** 36n * lltv / WAD;
  assert.equal(isLiquidatable({ collateral, price, lltv, borrowed: limit }), false);
  assert.equal(isLiquidatable({ collateral, price, lltv, borrowed: limit + 1n }), true);
});

const E36 = 10n ** 36n;

test("shareBps is applied, and the limit rounds down at wei scale", () => {
  const collateral = 2000n * WAD;
  assert.equal(maxBorrow({ collateral, price: E36, lltv, shareBps: 5_000n }), 800n * WAD);
  assert.equal(maxBorrow({ collateral, price: E36, lltv }), 1584n * WAD);
  // 2 wei at 1.4 -> value 2 (floor of 2.8), 80% -> 1 (floor of 1.6).
  const price = 14n * 10n ** 35n;
  assert.equal(isLiquidatable({ collateral: 2n, price, lltv, borrowed: 1n }), false);
  assert.equal(isLiquidatable({ collateral: 2n, price, lltv, borrowed: 2n }), true);
});

test("borrow shares convert to assets with Morpho's virtual shares, rounded up", () => {
  // ceil(500000 * (100 + 1) / (1000000 + 1e6)) = ceil(25.25) = 26; the old formula gave 50.
  assert.equal(toAssetsUp(500_000n, 100n, 1_000_000n), 26n);
  assert.equal(toAssetsUp(0n, 100n, 1_000_000n), 0n);
});

test("the liquidation incentive factor follows Morpho Blue and its 1.15 cap", () => {
  // 1e36 / (1e18 - 0.3e18 * 0.2e18 / 1e18) = 1e36 / 0.94e18 = 1063829787234042553 (floor).
  assert.equal(liquidationIncentiveFactor(lltv), 1_063_829_787_234_042_553n);
  // At 50% LLTV: 1 / 0.85 = 1.176 -> capped.
  assert.equal(liquidationIncentiveFactor(5n * 10n ** 17n), 1_150_000_000_000_000_000n);
});

test("the bad-debt price splits repayable from unrepayable for a 99%-of-LLTV position", () => {
  const collateral = 2000n * WAD, borrowed = 1584n * WAD;
  const lif = liquidationIncentiveFactor(lltv);
  // Repayable by seizing all collateral, as Morpho computes it: ceil(ceil(c * p / 1e36) * 1e18 / LIF).
  const repayable = (price) => {
    const value = (collateral * price + E36 - 1n) / E36;
    return (value * WAD + lif - 1n) / lif;
  };
  const edge = badDebtPrice({ collateral, borrowed, lltv });
  assert.ok(repayable(edge) >= borrowed);
  assert.ok(repayable(edge - 10n ** 18n) < borrowed);
  assert.ok(8n * 10n ** 35n < edge, "a 20% drop is bad debt");
  assert.ok(95n * 10n ** 34n > edge, "a 5% drop is not");
});

test("the next drop price crosses into liquidation and never into bad debt", () => {
  const collateral = 2000n * WAD;
  const full = maxBorrow({ collateral, price: E36, lltv });
  // (i) the configured 5% drop is enough for a full position.
  const next = nextDropPrice({ collateral, borrowed: full, price: E36, lltv, dropBps: 500n });
  assert.equal(next, 95n * 10n ** 34n);
  assert.ok(isLiquidatable({ collateral, price: next, lltv, borrowed: full }));
  // (ii) a small residual debt needs more than 5%: it gets the threshold price lowered by the margin.
  const small = 500n * WAD;
  const residual = nextDropPrice({ collateral, borrowed: small, price: E36, lltv, dropBps: 500n });
  assert.ok(residual < 95n * 10n ** 34n);
  assert.ok(isLiquidatable({ collateral, price: residual, lltv, borrowed: small }));
  assert.ok(!isLiquidatable({ collateral, price: residual * 10_100n / 10_000n, lltv, borrowed: small }), "within ~1% of the threshold");
  assert.ok(residual >= badDebtPrice({ collateral, borrowed: small, lltv }));
  // (iii) a 20% drop on a full position is refused; (iv) no debt is refused.
  assert.throws(() => nextDropPrice({ collateral, borrowed: full, price: E36, lltv, dropBps: 2_000n }), /bad debt/);
  assert.throws(() => nextDropPrice({ collateral, borrowed: 0n, price: E36, lltv, dropBps: 500n }), /zero debt/);
});

test("the pool gap is measured below the alternative pool, and the re-peg target leaves exactly the target gap", () => {
  const Q96 = 1n << 96n;
  // Sale at price 0.64 (sqrt 0.8), alternative at 1.0: collateral is 36% cheaper in the sale pool.
  assert.equal(poolGapBps({ saleSqrtPriceX96: 4n * Q96, alternativeSqrtPriceX96: 5n * Q96 }), 3_600n);
  // Sale above the alternative: a negative gap, which never triggers a re-peg.
  assert.equal(poolGapBps({ saleSqrtPriceX96: 11n * Q96, alternativeSqrtPriceX96: 10n * Q96 }), -2_100n);
  // Negative targets lift the sale pool above the alternative (the demo cycle's liquidation-only rounds).
  for (const targetGapBps of [-200n, -1n, 0n, 1_000n, 2_999n]) {
    const target = sqrtForGap({ alternativeSqrtPriceX96: Q96, targetGapBps });
    const gap = poolGapBps({ saleSqrtPriceX96: target, alternativeSqrtPriceX96: Q96 });
    assert.ok(gap <= targetGapBps, `gap ${gap} above target ${targetGapBps}`);
    assert.ok(gap >= targetGapBps - 1n, `gap ${gap} far below target ${targetGapBps}`);
    // One unit lower is above the target: the root is the smallest price meeting it.
    assert.ok(poolGapBps({ saleSqrtPriceX96: target - (1n << 40n), alternativeSqrtPriceX96: Q96 }) >= gap);
  }
  assert.throws(() => sqrtForGap({ alternativeSqrtPriceX96: Q96, targetGapBps: 10_000n }), /Target gap/);
  assert.throws(() => sqrtForGap({ alternativeSqrtPriceX96: Q96, targetGapBps: -10_000n }), /Target gap/);
});
