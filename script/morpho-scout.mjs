import assert from "node:assert/strict";
import { getAddress, parseAbi, zeroAddress } from "viem";

import { sizeMorphoLiquidation } from "./morpho-sizing.mjs";

// A position's state is its latest event: any of these changes its debt or collateral.
const positionEvents = parseAbi([
  "event Borrow(bytes32 indexed id,address caller,address indexed onBehalf,address indexed receiver,uint256 assets,uint256 shares)",
  "event Repay(bytes32 indexed id,address indexed caller,address indexed onBehalf,uint256 assets,uint256 shares)",
  "event SupplyCollateral(bytes32 indexed id,address indexed caller,address indexed onBehalf,uint256 assets)",
  "event WithdrawCollateral(bytes32 indexed id,address caller,address indexed onBehalf,address indexed receiver,uint256 assets)",
  "event Liquidate(bytes32 indexed id,address indexed caller,address indexed borrower,uint256 repaidAssets,uint256 repaidShares,uint256 seizedAssets,uint256 badDebtAssets,uint256 badDebtShares)",
]);
const morphoAbi = parseAbi([
  "function idToMarketParams(bytes32) view returns (address loanToken,address collateralToken,address oracle,address irm,uint256 lltv)",
  "function accrueInterest((address loanToken,address collateralToken,address oracle,address irm,uint256 lltv) marketParams)",
  "function market(bytes32) view returns (uint128 totalSupplyAssets,uint128 totalSupplyShares,uint128 totalBorrowAssets,uint128 totalBorrowShares,uint128 lastUpdate,uint128 fee)",
  "function position(bytes32,address) view returns (uint256 supplyShares,uint128 borrowShares,uint128 collateral)",
]);
const oracleAbi = parseAbi(["function price() view returns (uint256)"]);

export async function discoverMorphoBorrowers({ client, morpho, marketId, fromBlock, block, known = new Map() }) {
  const borrowers = new Map(known);
  for (let start = fromBlock; start <= block.number; start += 2_000n) {
    const end = start + 1_999n;
    const logs = await client.getLogs({
      address: morpho, events: positionEvents, fromBlock: start,
      toBlock: end < block.number ? end : block.number, strict: true,
    });
    for (const log of logs) {
      if (log.args.id?.toLowerCase() !== marketId.toLowerCase()) continue;
      const account = getAddress(log.eventName === "Liquidate" ? log.args.borrower : log.args.onBehalf);
      // Borrows discover positions; the other events only move the state of a known one.
      if (log.eventName !== "Borrow" && !borrowers.has(account)) continue;
      borrowers.set(account, log.transactionHash ? `${log.transactionHash}:${log.logIndex}` : null);
    }
  }
  return borrowers;
}

export async function scanMorphoMarket({ client, morpho, marketId, fromBlock, block, includeSizes = false, anchors }) {
  assert.ok(block.hash && fromBlock >= 0n && fromBlock <= block.number, "Invalid scan block range");
  const [loanToken, collateralToken, oracle, irm, lltv] = await client.readContract({
    address: morpho, abi: morphoAbi, functionName: "idToMarketParams", args: [marketId], blockNumber: block.number,
  });
  assert.notEqual(loanToken, zeroAddress, "Unknown Morpho market");

  const borrowerMap = anchors ?? await discoverMorphoBorrowers({ client, morpho, marketId, fromBlock, block });
  const accounts = [...borrowerMap.keys()];
  const positions = [];
  for (let offset = 0; offset < accounts.length; offset += 20) {
    const batch = accounts.slice(offset, offset + 20);
    const [_, market, price, ...snapshot] = await client.multicall({
      blockNumber: block.number, deployless: true, allowFailure: false, batchSize: 0,
      contracts: [
        { address: morpho, abi: morphoAbi, functionName: "accrueInterest", args: [{ loanToken, collateralToken, oracle, irm, lltv }] },
        { address: morpho, abi: morphoAbi, functionName: "market", args: [marketId] },
        { address: oracle, abi: oracleAbi, functionName: "price" },
        ...batch.map((borrower) => ({
          address: morpho, abi: morphoAbi, functionName: "position", args: [marketId, borrower],
        })),
      ],
    });
    const [, , totalBorrowAssets, totalBorrowShares] = market;
    for (const [index, [, shares, collateral]] of snapshot.entries()) {
      if (shares === 0n) continue;
      // Morpho Blue rounds debt up and applies the LLTV after rounding collateral value down.
      const denominator = totalBorrowShares + 1_000_000n;
      const debt = (shares * (totalBorrowAssets + 1n) + denominator - 1n) / denominator;
      const maxBorrow = ((collateral * price / 10n ** 36n) * lltv) / 10n ** 18n;
      const liquidatable = debt > maxBorrow;
      const position = { borrower: batch[index], collateral, debt, maxBorrow, liquidatable };
      if (includeSizes && liquidatable) {
        position.sizes = sizeMorphoLiquidation({ shares, collateral, totalBorrowAssets, totalBorrowShares, price, lltv });
      }
      positions.push(position);
    }
  }

  const canonical = await client.getBlock({ blockNumber: block.number });
  assert.equal(canonical.hash, block.hash, "Morpho snapshot changed during scan");
  return { marketId, collateralToken, fromBlock, blockNumber: block.number, blockHash: block.hash, discovered: accounts.length, positions };
}
