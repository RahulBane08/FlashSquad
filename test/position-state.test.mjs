import assert from "node:assert/strict";
import test from "node:test";
import { createPublicClient, custom, encodeAbiParameters, encodeEventTopics, parseAbi, toEventSelector } from "viem";
import { discoverAaveBorrowers } from "../script/aave-scout.mjs";
import { discoverMorphoBorrowers } from "../script/morpho-scout.mjs";

const address = (digit) => `0x${digit.repeat(40)}`;
const block = { number: 20n, hash: "snapshot" };

// Serves eth_getLogs from real ABI-encoded logs, so viem decodes them exactly as it would from an RPC.
function rpc(abi, entries, filters) {
  const logs = entries.map(([eventName, args, logIndex], index) => {
    const event = abi.find((item) => item.name === eventName);
    const topics = encodeEventTopics({ abi, eventName, args });
    const data = encodeAbiParameters(event.inputs.filter((input) => !input.indexed),
      event.inputs.filter((input) => !input.indexed).map((input) => args[input.name]));
    return { address: address("a"), topics, data, blockNumber: "0xa", blockHash: "0x" + "b".repeat(64), logIndex: `0x${logIndex.toString(16)}`,
      transactionHash: "0x" + (index + 1).toString(16).padStart(64, "0"), transactionIndex: "0x0", removed: false };
  });
  return createPublicClient({ transport: custom({ request: async ({ method, params }) => {
    assert.equal(method, "eth_getLogs");
    filters.push(params[0].topics[0]);
    return logs;
  } }) });
}

test("Morpho position state follows the latest borrow, repay, collateral or liquidation event of that market", async () => {
  const abi = parseAbi([
    "event Borrow(bytes32 indexed id,address caller,address indexed onBehalf,address indexed receiver,uint256 assets,uint256 shares)",
    "event Repay(bytes32 indexed id,address indexed caller,address indexed onBehalf,uint256 assets,uint256 shares)",
    "event SupplyCollateral(bytes32 indexed id,address indexed caller,address indexed onBehalf,uint256 assets)",
    "event WithdrawCollateral(bytes32 indexed id,address caller,address indexed onBehalf,address indexed receiver,uint256 assets)",
    "event Liquidate(bytes32 indexed id,address indexed caller,address indexed borrower,uint256 repaidAssets,uint256 repaidShares,uint256 seizedAssets,uint256 badDebtAssets,uint256 badDebtShares)",
  ]);
  const market = "0x" + "1".repeat(64);
  const other = "0x" + "2".repeat(64);
  const filters = [];
  const client = rpc(abi, [
    ["Borrow", { id: market, caller: address("c"), onBehalf: address("1"), receiver: address("c"), assets: 1n, shares: 1n }, 1],
    ["Borrow", { id: market, caller: address("c"), onBehalf: address("2"), receiver: address("c"), assets: 1n, shares: 1n }, 2],
    ["Borrow", { id: other, caller: address("c"), onBehalf: address("3"), receiver: address("c"), assets: 1n, shares: 1n }, 3],
    ["Repay", { id: market, caller: address("c"), onBehalf: address("4"), assets: 1n, shares: 1n }, 4], // never borrowed here
    ["Liquidate", { id: market, caller: address("c"), borrower: address("1"), repaidAssets: 1n, repaidShares: 1n,
      seizedAssets: 1n, badDebtAssets: 0n, badDebtShares: 0n }, 5],
    ["SupplyCollateral", { id: other, caller: address("c"), onBehalf: address("2"), assets: 1n }, 6], // other market
    ["WithdrawCollateral", { id: market, caller: address("c"), onBehalf: address("2"), receiver: address("c"), assets: 1n }, 7],
  ], filters);
  const anchors = await discoverMorphoBorrowers({ client, morpho: address("a"), marketId: market, fromBlock: 10n, block });
  assert.deepEqual([...anchors], [
    [address("1"), "0x" + "5".padStart(64, "0") + ":5"],
    [address("2"), "0x" + "7".padStart(64, "0") + ":7"],
  ]);
  assert.deepEqual(filters[0], abi.map(toEventSelector));
});

test("Aave position state follows the account's latest event on any reserve", async () => {
  const abi = parseAbi([
    "event Borrow(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint8 interestRateMode,uint256 borrowRate,uint16 indexed referralCode)",
    "event Repay(address indexed reserve,address indexed user,address indexed repayer,uint256 amount,bool useATokens)",
    "event Supply(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint16 indexed referralCode)",
    "event Withdraw(address indexed reserve,address indexed user,address indexed to,uint256 amount)",
    "event LiquidationCall(address indexed collateralAsset,address indexed debtAsset,address indexed user,uint256 debtToCover,uint256 liquidatedCollateralAmount,address liquidator,bool receiveAToken)",
    "event ReserveUsedAsCollateralEnabled(address indexed reserve,address indexed user)",
    "event ReserveUsedAsCollateralDisabled(address indexed reserve,address indexed user)",
    "event UserEModeSet(address indexed user,uint8 categoryId)",
  ]);
  const [loan, collateral, otherReserve] = [address("d"), address("e"), address("f")];
  const borrow = (onBehalfOf, reserve) => ({ reserve, user: address("c"), onBehalfOf, amount: 1n, interestRateMode: 2, borrowRate: 1n, referralCode: 0 });
  const filters = [];
  const client = rpc(abi, [
    ["Borrow", borrow(address("1"), loan), 1],
    ["Borrow", borrow(address("2"), loan), 2],
    ["Borrow", borrow(address("3"), otherReserve), 3], // another debt reserve does not discover
    ["Supply", { reserve: otherReserve, user: address("c"), onBehalfOf: address("1"), amount: 1n, referralCode: 0 }, 4],
    ["UserEModeSet", { user: address("4"), categoryId: 1 }, 5], // unknown account
    ["Repay", { reserve: loan, user: address("2"), repayer: address("c"), amount: 1n, useATokens: false }, 6],
    ["LiquidationCall", { collateralAsset: collateral, debtAsset: loan, user: address("1"), debtToCover: 1n,
      liquidatedCollateralAmount: 1n, liquidator: address("c"), receiveAToken: false }, 7],
    ["ReserveUsedAsCollateralDisabled", { reserve: otherReserve, user: address("2") }, 8],
  ], filters);
  const anchors = await discoverAaveBorrowers({ client, pool: address("a"), pair: [loan, collateral], fromBlock: 10n, block });
  assert.deepEqual([...anchors], [
    [address("1"), "0x" + "7".padStart(64, "0") + ":7"],
    [address("2"), "0x" + "8".padStart(64, "0") + ":8"],
  ]);
  assert.deepEqual(filters[0], abi.map(toEventSelector));
});
