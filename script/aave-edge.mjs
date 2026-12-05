// Sizing for a demo round on Aave: after a max-LTV borrow, withdraw collateral until the health factor sits just above 1.
// The ETH feed on Base Sepolia moves 0.2-0.3% every one to two minutes, so a position parked at 1.002 becomes
// liquidatable within minutes instead of waiting for a 1.8% drop.

const BPS = 10_000n;

// Health factor in basis points (Aave: collateral * liquidation threshold / debt), rounded down.
export function healthFactorBps({ collateralBase, debtBase, thresholdBps }) {
  if (debtBase === 0n) throw new Error("No debt: the position cannot be liquidated");
  return collateralBase * thresholdBps / debtBase;
}

// Collateral (in wei) to withdraw so the health factor lands at or just above targetHfBps.
// The kept collateral is rounded up and the withdrawal down, so rounding never leaves the position below the target.
export function edgeWithdrawWei({ collateralBase, debtBase, thresholdBps, targetHfBps, collateralPriceBase, decimals = 18 }) {
  if (targetHfBps <= BPS) throw new Error("Target health factor must stay above 1, or Aave rejects the withdrawal");
  if (healthFactorBps({ collateralBase, debtBase, thresholdBps }) <= targetHfBps) return 0n;
  const keepBase = (targetHfBps * debtBase + thresholdBps - 1n) / thresholdBps;
  return (collateralBase - keepBase) * 10n ** BigInt(decimals) / collateralPriceBase;
}

// The next step of a round, read from chain state alone, so a crash between a transaction and any local record
// can never repeat or skip a step. With debt, the round only ever withdraws toward the target, then parks.
// Without debt, collateral of at least 90% of the round's size means it was supplied (a liquidation leaves
// far less behind), and WETH in the wallet means it was funded.
export function nextPhase({ walletWei, collateralWei, collateralBase, roundCollateralBase, debtBase, withdrawWei }) {
  if (debtBase > 0n) return withdrawWei > 0n ? "withdraw" : "parked";
  if (collateralBase * 10n >= roundCollateralBase * 9n) return "borrow";
  return walletWei >= collateralWei ? "supply" : "fund";
}

// Debt-asset units for a borrow at shareBps of what Aave still allows (availableBorrowsBase is in base currency).
export function borrowUnits({ availableBorrowsBase, debtPriceBase, debtDecimals, shareBps = 9_990n }) {
  return availableBorrowsBase * shareBps / BPS * 10n ** BigInt(debtDecimals) / debtPriceBase;
}

// Integer square root (floor) for bigint.
export function isqrt(n) {
  if (n < 0n) throw new Error("Negative square root");
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}

// Re-peg the sale pool to the oracle. Pool currency0 = WETH (18 decimals), currency1 = USDC (6 decimals), so the v4
// price is USDC-units per WETH-unit: (wethUsd / usdcUsd) / 1e12, and sqrtPriceX96 = sqrt(price) * 2^96.
export function oracleSqrtPriceX96({ wethUsd, usdcUsd }) {
  return isqrt((wethUsd << 192n) / (usdcUsd * 10n ** 12n));
}

// The swap that moves the pool to the target and stops there: below the target, buy WETH with USDC (oneForZero);
// above it, sell WETH. The limit is the target itself, so the swap can never overshoot.
export function repegSwap({ currentSqrtPriceX96, targetSqrtPriceX96 }) {
  if (currentSqrtPriceX96 === targetSqrtPriceX96) return null;
  return { zeroForOne: currentSqrtPriceX96 > targetSqrtPriceX96, sqrtPriceLimitX96: targetSqrtPriceX96 };
}
