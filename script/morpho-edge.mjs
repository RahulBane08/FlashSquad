// Sizing for a Morpho demo round. Morpho prices collateral as loan-units per collateral-unit scaled by 1e36
// (ORACLE_PRICE_SCALE); with both demo tokens at 18 decimals that is the plain price times 1e36.
const SCALE = 10n ** 36n;
const WAD = 10n ** 18n;

// Oracle price matching a v4 pool where currency0 is the collateral: price = (sqrtPriceX96 / 2^96)^2.
export function oraclePriceFromSqrt(sqrtPriceX96, collateralIsCurrency0 = true) {
  const squared = sqrtPriceX96 * sqrtPriceX96;
  return collateralIsCurrency0 ? squared * SCALE >> 192n : (SCALE << 192n) / squared;
}

// Borrow at shareBps of what the LLTV allows (Morpho: collateral * price / 1e36 * lltv / 1e18), rounded down.
export function maxBorrow({ collateral, price, lltv, shareBps = 9_900n }) {
  return collateral * price / SCALE * lltv / WAD * shareBps / 10_000n;
}

// Morpho's health check: a position is liquidatable when borrowed > collateral * price / 1e36 * lltv / 1e18.
export function isLiquidatable({ collateral, price, lltv, borrowed }) {
  return borrowed > collateral * price / SCALE * lltv / WAD;
}
