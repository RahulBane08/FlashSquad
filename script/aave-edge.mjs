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
