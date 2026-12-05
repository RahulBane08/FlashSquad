import assert from "node:assert/strict";
import { getAddress, parseAbi, parseAbiItem, zeroAddress } from "viem";

// Official Aave V3 Base Sepolia address book.
export const aaveBaseSepoliaPool = "0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27";
const borrowEvent = parseAbiItem(
  "event Borrow(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint8 interestRateMode,uint256 borrowRate,uint16 indexed referralCode)",
);
const abi = parseAbi([
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase,uint256 totalDebtBase,uint256 availableBorrowsBase,uint256 currentLiquidationThreshold,uint256 ltv,uint256 healthFactor)",
  "function ADDRESSES_PROVIDER() view returns (address)",
]);
const addressesAbi = parseAbi(["function getPoolDataProvider() view returns (address)"]);
const dataAbi = parseAbi([
  "function getReserveTokensAddresses(address asset) view returns (address aToken,address stableDebtToken,address variableDebtToken)",
  "function getUserReserveData(address asset,address user) view returns (uint256 aTokenBalance,uint256 stableDebt,uint256 variableDebt,uint256 principalStableDebt,uint256 scaledVariableDebt,uint256 stableBorrowRate,uint256 liquidityRate,uint40 rateLastUpdated,bool collateralEnabled)",
]);

export async function discoverAaveBorrowers({ client, pool, pair, fromBlock, block, known = new Map() }) {
  const borrowers = new Map(known);
  for (let start = fromBlock; start <= block.number; start += 2_000n) {
    const end = start + 1_999n;
    const logs = await client.getLogs({
      address: pool, event: borrowEvent, ...(pair && { args: { reserve: pair[0] } }), fromBlock: start,
      toBlock: end < block.number ? end : block.number, strict: true,
    });
    for (const { args, transactionHash, logIndex } of logs) {
      borrowers.set(getAddress(args.onBehalfOf), transactionHash ? `${transactionHash}:${logIndex}` : null);
    }
  }
  return borrowers;
}

export async function scanAaveMarket({ client, pool, pair, fromBlock, block, anchors }) {
  anchors ??= await discoverAaveBorrowers({ client, pool, pair, fromBlock, block });
  const accounts = [...anchors.keys()];
  let provider;
  if (pair) {
    const blockNumber = block.number;
    const addresses = await client.readContract({ address: pool, abi, functionName: "ADDRESSES_PROVIDER", blockNumber });
    provider = await client.readContract({ address: addresses, abi: addressesAbi, functionName: "getPoolDataProvider", blockNumber });
    const [[loanAToken, , loanDebtToken], [collateralAToken]] = await client.multicall({
      allowFailure: false, deployless: true, blockNumber,
      contracts: pair.map((asset) => ({ address: provider, abi: dataAbi, functionName: "getReserveTokensAddresses", args: [asset] })),
    });
    assert.ok([loanAToken, loanDebtToken, collateralAToken].every((address) => address !== zeroAddress), "Unknown Aave reserve pair");
  }
  let positions = [];
  for (let offset = 0; offset < accounts.length; offset += 20) {
    const batch = accounts.slice(offset, offset + 20);
    const results = await client.multicall({
      allowFailure: false, deployless: true, blockNumber: block.number,
      contracts: batch.map((borrower) => ({ address: pool, abi, functionName: "getUserAccountData", args: [borrower] })),
    });
    for (const [index, [collateral, debt, , , , healthFactor]] of results.entries()) {
      if (debt === 0n) continue;
      positions.push({ borrower: batch[index], collateral, debt, healthFactor, liquidatable: healthFactor < 10n ** 18n });
    }
  }

  if (pair) {
    const matching = [];
    for (let offset = 0; offset < positions.length; offset += 20) {
      const batch = positions.slice(offset, offset + 20);
      const balances = await client.multicall({
        allowFailure: false, deployless: true, blockNumber: block.number,
        contracts: batch.flatMap(({ borrower }) => pair.map((asset) => ({
          address: provider, abi: dataAbi, functionName: "getUserReserveData", args: [asset, borrower],
        }))),
      });
      for (const [index, position] of batch.entries()) {
        const [, stableDebt, variableDebt] = balances[2 * index];
        const [collateralInReserve, , , , , , , , collateralEnabled] = balances[2 * index + 1];
        const debtInReserve = stableDebt + variableDebt;
        if (debtInReserve > 0n && collateralInReserve > 0n && collateralEnabled) {
          matching.push({ ...position, debtInReserve, collateralInReserve });
        }
      }
    }
    positions = matching;
  }
  assert.equal((await client.getBlock({ blockNumber: block.number })).hash, block.hash, "Aave snapshot changed");
  return { provider, discovered: accounts.length, positions };
}
