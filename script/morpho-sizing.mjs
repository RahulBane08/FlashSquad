const wad = 10n ** 18n;
const oracleScale = 10n ** 36n;
const ceil = (numerator, denominator) => (numerator + denominator - 1n) / denominator;

export function sizeMorphoLiquidation({ shares, collateral, totalBorrowAssets, totalBorrowShares, price, lltv }) {
  if (price === 0n || collateral === 0n) return [];
  // Match Morpho's seized-assets branch and share conversions, including virtual liquidity.
  const assetBase = totalBorrowAssets + 1n;
  const shareBase = totalBorrowShares + 1_000_000n;
  const factor = wad * wad / (wad - (3n * (wad - lltv) / 10n));
  const incentive = factor < 115n * wad / 100n ? factor : 115n * wad / 100n;
  const repayable = shares * assetBase / shareBase;
  const capacity = (repayable * incentive / wad) * oracleScale / price;
  const maxSeize = collateral < capacity ? collateral : capacity;
  const sizes = new Set([maxSeize / 4n, maxSeize / 2n, maxSeize]);
  return [...sizes].flatMap((seizedAssets) => {
    if (seizedAssets === 0n) return [];
    const collateralValue = ceil(seizedAssets * price, oracleScale);
    const repaidShares = ceil(ceil(collateralValue * wad, incentive) * shareBase, assetBase);
    if (repaidShares > shares) return [];
    return [{ seizedAssets, principal: ceil(repaidShares * assetBase, shareBase) }];
  });
}
