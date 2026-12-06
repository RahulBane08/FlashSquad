// Sizing for a Morpho demo round. Morpho prices collateral as loan-units per collateral-unit scaled by 1e36
// (ORACLE_PRICE_SCALE); with both demo tokens at 18 decimals that is the plain price times 1e36.
const SCALE = 10n ** 36n;
const WAD = 10n ** 18n;
const VIRTUAL_SHARES = 1_000_000n;
const VIRTUAL_ASSETS = 1n;
const MAX_LIQUIDATION_INCENTIVE_FACTOR = 1_150_000_000_000_000_000n;
const LIQUIDATION_CURSOR = 300_000_000_000_000_000n;

const divUp = (numerator, denominator) => (numerator + denominator - 1n) / denominator;

export function toAssetsUp(shares, totalAssets, totalShares) {
  return divUp(shares * (totalAssets + VIRTUAL_ASSETS), totalShares + VIRTUAL_SHARES);
}

export function liquidationIncentiveFactor(lltv) {
  const factor = SCALE / (WAD - LIQUIDATION_CURSOR * (WAD - lltv) / WAD);
  return factor < MAX_LIQUIDATION_INCENTIVE_FACTOR ? factor : MAX_LIQUIDATION_INCENTIVE_FACTOR;
}

// Repayable assets from seizing all collateral round down first on oracle conversion, then on division
// by the incentive. Reverse both operations with ceilings to find the first price that covers the debt.
export function badDebtPrice({ collateral, borrowed, lltv }) {
  const requiredValue = divUp(borrowed * liquidationIncentiveFactor(lltv), WAD);
  return divUp(requiredValue * SCALE, collateral);
}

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

export function nextDropPrice({ collateral, borrowed, price, lltv, dropBps, marginBps = 50n }) {
  if (borrowed === 0n) throw new Error("Cannot drop the price with zero debt");

  let next = price * (10_000n - dropBps) / 10_000n;
  if (!isLiquidatable({ collateral, price: next, lltv, borrowed })) {
    // Reverse the health check's two floors to find the first healthy price. One tick below it
    // is the highest liquidatable price, to which we apply the margin.
    const requiredValue = divUp(borrowed * WAD, lltv);
    const highestLiquidatable = divUp(requiredValue * SCALE, collateral) - 1n;
    next = highestLiquidatable * (10_000n - marginBps) / 10_000n;
  }
  if (next < badDebtPrice({ collateral, borrowed, lltv })) {
    throw new Error("Oracle drop would cause bad debt");
  }
  return next;
}

// Gap between the sale and alternative pools (collateral is currency0 in both), in bps of the alternative price.
// Positive when collateral is cheaper in the sale pool, which is where every liquidation sells it.
export function poolGapBps({ saleSqrtPriceX96, alternativeSqrtPriceX96 }) {
  if (alternativeSqrtPriceX96 === 0n) throw new Error("Alternative pool has no price");
  return 10_000n - saleSqrtPriceX96 * saleSqrtPriceX96 * 10_000n / (alternativeSqrtPriceX96 * alternativeSqrtPriceX96);
}

// Sale-pool sqrtPriceX96 that leaves a gap of targetGapBps below the alternative pool, rounded up so the re-pegged
// gap is never above the target. A negative target puts the sale pool above the alternative pool.
export function sqrtForGap({ alternativeSqrtPriceX96, targetGapBps }) {
  if (targetGapBps <= -10_000n || targetGapBps >= 10_000n) throw new Error("Target gap must be in (-10000, 10000) bps");
  const squared = alternativeSqrtPriceX96 * alternativeSqrtPriceX96 * (10_000n - targetGapBps);
  const root = isqrt(squared / 10_000n);
  return root * root * 10_000n < squared ? root + 1n : root;
}

function isqrt(n) {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}
