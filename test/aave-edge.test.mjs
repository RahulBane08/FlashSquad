import assert from "node:assert/strict";
import test from "node:test";
import { borrowUnits, edgeWithdrawWei, healthFactorBps, isqrt, nextPhase, oracleSqrtPriceX96, repegSwap } from "../script/aave-edge.mjs";

// Borrower A shape: WETH at $1300 (8-decimal base), liquidation threshold 85%, opened at max LTV 83.5%.
const price = 1_300_00000000n;
const collateralBase = 13_00000000n; // 0.01 WETH
const debtBase = 10_85500000n; // 83.5% of collateral
const position = { collateralBase, debtBase, thresholdBps: 8_500n };

test("health factor follows Aave's collateral x threshold / debt", () => {
  assert.equal(healthFactorBps(position), 10_179n);
  // Exactly at the threshold: $100 collateral, $85 debt, 85% threshold is a health factor of 1.0000.
  assert.equal(healthFactorBps({ collateralBase: 100n, debtBase: 85n, thresholdBps: 8_500n }), 10_000n);
  assert.throws(() => healthFactorBps({ ...position, debtBase: 0n }), /No debt/);
});

test("the withdrawal parks the position at the target, never below it", () => {
  const wei = edgeWithdrawWei({ ...position, targetHfBps: 10_020n, collateralPriceBase: price });
  assert.equal(wei, 156_823_523_076_923n);
  const left = collateralBase - wei * price / 10n ** 18n;
  assert.equal(healthFactorBps({ ...position, collateralBase: left }), 10_020n);
  // Kept collateral is the rounded-up minimum (+1 from rounding the wei down); 2 base units less breaks the target.
  assert.ok(healthFactorBps({ ...position, collateralBase: left - 2n }) < 10_020n);
});

test("nothing is withdrawn when the position already sits at or below the target", () => {
  assert.equal(edgeWithdrawWei({ ...position, targetHfBps: 10_179n, collateralPriceBase: price }), 0n);
  assert.equal(edgeWithdrawWei({ ...position, targetHfBps: 10_500n, collateralPriceBase: price }), 0n);
});

test("a target of 1 or less is refused: Aave would reject the withdrawal", () => {
  assert.throws(() => edgeWithdrawWei({ ...position, targetHfBps: 10_000n, collateralPriceBase: price }), /above 1/);
});

test("the next phase comes from chain state, so a rerun after any crash resumes at the right step", () => {
  const round = { collateralWei: 10n ** 16n, roundCollateralBase: 13_00000000n, withdrawWei: 0n };
  const at = (state) => nextPhase({ ...round, walletWei: 0n, collateralBase: 0n, debtBase: 0n, ...state });
  assert.equal(at({}), "fund");
  // Leftover collateral from a liquidation is not a supplied round.
  assert.equal(at({ collateralBase: 1_64000000n }), "fund");
  assert.equal(at({ walletWei: 10n ** 16n - 1n }), "fund");
  assert.equal(at({ walletWei: 10n ** 16n }), "supply");
  assert.equal(at({ collateralBase: 11_70000000n }), "borrow"); // exactly 90%
  assert.equal(at({ collateralBase: 11_69999999n }), "fund");
  // Supplied wins over a funded wallet: never supply twice.
  assert.equal(at({ collateralBase: 13_00000000n, walletWei: 10n ** 16n }), "borrow");
  assert.equal(at({ collateralBase: 13_00000000n, debtBase: 1n, withdrawWei: 1n }), "withdraw");
  assert.equal(at({ collateralBase: 13_00000000n, debtBase: 1n }), "parked");
  // With debt, never borrow or fund again, whatever the collateral.
  assert.equal(at({ debtBase: 1n }), "parked");
});

test("the borrow takes 99.9% of the limit in debt-asset units", () => {
  // $10.855 available, USDC at $0.99977405, 6 decimals.
  assert.equal(borrowUnits({ availableBorrowsBase: debtBase, debtPriceBase: 99_977_405n, debtDecimals: 6 }), 10_846_595n);
});

test("isqrt is the floor square root", () => {
  for (const [n, r] of [[0n, 0n], [1n, 1n], [3n, 1n], [4n, 2n], [15n, 3n], [16n, 4n], [10n ** 36n, 10n ** 18n], [10n ** 36n - 1n, 10n ** 18n - 1n]]) {
    assert.equal(isqrt(n), r);
  }
});

test("the oracle price maps to the pool's sqrtPriceX96 (WETH/USDC, 18/6 decimals)", () => {
  // ETH $1317.89, USDC $0.99977405: pool price = 1318.19 USDC per WETH.
  const sqrt = oracleSqrtPriceX96({ wethUsd: 131789442406n, usdcUsd: 99977405n });
  assert.equal(sqrt, 2876530372358388236152881n); // floor(sqrt(floor(wethUsd * 2^192 / (usdcUsd * 1e12)))), computed independently in Python
  const price = (Number(sqrt) / 2 ** 96) ** 2 * 1e12;
  assert.ok(Math.abs(price - 131789442406 / 99977405) < 1e-6, String(price));
  // A $1 ETH move changes it: the mapping reads the ETH price, not a constant.
  assert.ok(oracleSqrtPriceX96({ wethUsd: 131889442406n, usdcUsd: 99977405n }) > sqrt);
  // A dearer USDC lowers the WETH price in USDC.
  assert.ok(oracleSqrtPriceX96({ wethUsd: 131789442406n, usdcUsd: 100077405n }) < sqrt);
});

test("the re-peg buys WETH when the pool is below the oracle, sells when above, and stops at the oracle", () => {
  assert.deepEqual(repegSwap({ currentSqrtPriceX96: 99n, targetSqrtPriceX96: 100n }), { zeroForOne: false, sqrtPriceLimitX96: 100n });
  assert.deepEqual(repegSwap({ currentSqrtPriceX96: 101n, targetSqrtPriceX96: 100n }), { zeroForOne: true, sqrtPriceLimitX96: 100n });
  assert.equal(repegSwap({ currentSqrtPriceX96: 100n, targetSqrtPriceX96: 100n }), null);
});
