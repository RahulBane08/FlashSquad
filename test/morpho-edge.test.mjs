import assert from "node:assert/strict";
import test from "node:test";
import { isLiquidatable, maxBorrow, oraclePriceFromSqrt } from "../script/morpho-edge.mjs";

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
