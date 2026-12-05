import assert from "node:assert/strict";
import { getAddress, parseAbi, zeroAddress } from "viem";

// Official Aave V3 Base Sepolia address book.
export const aaveBaseSepoliaPool = "0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27";
// Aave health is account-wide, so the state is the account's latest event on any reserve.
const positionEvents = parseAbi([
  "event Borrow(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint8 interestRateMode,uint256 borrowRate,uint16 indexed referralCode)",
  "event Repay(address indexed reserve,address indexed user,address indexed repayer,uint256 amount,bool useATokens)",
  "event Supply(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint16 indexed referralCode)",
  "event Withdraw(address indexed reserve,address indexed user,address indexed to,uint256 amount)",
  "event LiquidationCall(address indexed collateralAsset,address indexed debtAsset,address indexed user,uint256 debtToCover,uint256 liquidatedCollateralAmount,address liquidator,bool receiveAToken)",
  "event ReserveUsedAsCollateralEnabled(address indexed reserve,address indexed user)",
  "event ReserveUsedAsCollateralDisabled(address indexed reserve,address indexed user)",
  "event UserEModeSet(address indexed user,uint8 categoryId)",
]);
const accountOf = ({ eventName, args }) => (eventName === "Borrow" || eventName === "Supply" ? args.onBehalfOf : args.user);
const abi = parseAbi([
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase,uint256 totalDebtBase,uint256 availableBorrowsBase,uint256 currentLiquidationThreshold,uint256 ltv,uint256 healthFactor)",
  "function ADDRESSES_PROVIDER() view returns (address)",
]);
const addressesAbi = parseAbi(["function getPoolDataProvider() view returns (address)"]);
const dataAbi = parseAbi([
  "function getReserveTokensAddresses(address asset) view returns (address aToken,address stableDebtToken,address variableDebtToken)",
  "function getUserReserveData(address asset,address user) view returns (uint256 aTokenBalance,uint256 stableDebt,uint256 variableDebt,uint256 principalStableDebt,uint256 scaledVariableDebt,uint256 stableBorrowRate,uint256 liquidityRate,uint40 rateLastUpdated,bool collateralEnabled)",
]);

// Accounts per scan round. viem still splits each round into ~1 KB eth_calls, which the public RPC needs:
// one unsplit call for 100 accounts is rejected. Fewer rounds still cut a tick's scan from ~7 s to ~3 s.
const scanBatch = 100;

export async function discoverAaveBorrowers({ client, pool, pair, fromBlock, block, known = new Map() }) {
  const borrowers = new Map(known);
  for (let start = fromBlock; start <= block.number; start += 2_000n) {
    const end = start + 1_999n;
    const logs = await client.getLogs({
      address: pool, events: positionEvents, fromBlock: start,
      toBlock: end < block.number ? end : block.number, strict: true,
    });
    for (const log of logs) {
      const account = getAddress(accountOf(log));
      // Borrows of the loan reserve discover positions; every other event only moves the state of a known one.
      const discovers = log.eventName === "Borrow" && (!pair || getAddress(log.args.reserve) === getAddress(pair[0]));
      if (!discovers && !borrowers.has(account)) continue;
      borrowers.set(account, log.transactionHash ? `${log.transactionHash}:${log.logIndex}` : null);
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
  for (let offset = 0; offset < accounts.length; offset += scanBatch) {
    const batch = accounts.slice(offset, offset + scanBatch);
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
    for (let offset = 0; offset < positions.length; offset += scanBatch) {
      const batch = positions.slice(offset, offset + scanBatch);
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
