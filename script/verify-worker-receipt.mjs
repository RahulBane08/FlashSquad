import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPublicClient, getAddress, http, parseAbiItem, parseEventLogs } from "viem";
import { baseSepolia } from "viem/chains";
import { readInnerOutcomes } from "@bloxchain/sdk";
import { modularAbi } from "./modular-scout.mjs";
import { baseNetworkFee } from "./base-network-fee.mjs";

const setup = JSON.parse(readFileSync(new URL("../demo/worker.json", import.meta.url)));
const { hash, morpho } = setup;
const { executor, strategyId } = setup.quotePolicy;
const client = createPublicClient({ chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com") });
assert.equal(await client.getChainId(), baseSepolia.id);
const [receipt, safe, block] = await Promise.all([
  client.getTransactionReceipt({ hash }),
  client.getBlock({ blockTag: "safe" }),
  client.getBlock({ blockNumber: BigInt(setup.block) }),
]);
assert.equal(receipt.status, "success");
assert.equal(receipt.blockNumber, BigInt(setup.block));
assert.ok(safe.number >= receipt.blockNumber);
assert.equal(block.hash, receipt.blockHash);
assert.equal(receipt.gasUsed, BigInt(setup.gasUsed));
assert.equal(getAddress(receipt.to), getAddress(setup.governedAccount));
const governance = readInnerOutcomes(receipt, { address: setup.governedAccount, abi: modularAbi });
assert.deepEqual(governance.map((outcome) => outcome.statusName), ["COMPLETED"]);

function readEvents(address, signature) {
  const event = parseAbiItem(signature);
  const logs = receipt.logs.filter((log) => getAddress(log.address) === getAddress(address));
  const matches = parseEventLogs({ abi: [event], logs, eventName: event.name, strict: true });
  return matches.map((entry) => entry.args);
}
function readEvent(address, signature) {
  const matches = readEvents(address, signature);
  assert.equal(matches.length, 1, signature);
  return matches[0];
}
const payout = readEvent(executor, "event PlanSettled(bytes32 indexed strategyId,uint64 version,address indexed borrower,uint256 principal,uint256 debt,uint256 donation,uint256 netSurplus,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)");
const donation = readEvent(setup.manager, "event Donate(bytes32 indexed id,address indexed sender,uint256 amount0,uint256 amount1)");
const liquidation = readEvent(morpho, "event Liquidate(bytes32 indexed id,address indexed caller,address indexed borrower,uint256 repaidAssets,uint256 repaidShares,uint256 seizedAssets,uint256 badDebtAssets,uint256 badDebtShares)");
const borrowEvent = parseAbiItem("event Borrow(bytes32 indexed id,address caller,address indexed onBehalf,address indexed receiver,uint256 assets,uint256 shares)");
const borrows = await client.getLogs({ address: morpho, event: borrowEvent, args: {id: setup.marketId, onBehalf: setup.borrower },
  fromBlock: BigInt(setup.fromBlock), toBlock: receipt.blockNumber, strict: true });
assert.equal(borrows.length, 1);
assert.equal(borrows[0].transactionHash, setup.borrowHash);
assert.ok(borrows[0].blockNumber < receipt.blockNumber);
assert.equal(payout.borrower, borrows[0].args.onBehalf);
assert.equal(payout.borrower, liquidation.borrower);
assert.equal(liquidation.id, setup.marketId);
assert.equal(getAddress(liquidation.caller), getAddress(setup.adapter));
assert.equal(payout.strategyId, strategyId);
assert.equal(payout.version.toString(), setup.policyVersion);
assert.ok(payout.principal >= payout.debt && payout.donation > 0n);
assert.equal(payout.debt, liquidation.repaidAssets);
assert.equal(liquidation.badDebtAssets, 0n);
assert.equal(donation.amount0 + donation.amount1, payout.donation);
assert.equal(getAddress(donation.sender), getAddress(executor));
assert.equal(payout.donation + payout.eachAgent * 3n + payout.treasuryPayout, payout.netSurplus);
assert.equal(payout.eachAgent, payout.netSurplus * BigInt(setup.surplusSplit.agentsBps) / 30_000n);
assert.equal(payout.donation, payout.netSurplus * BigInt(setup.surplusSplit.lpBps) / 10_000n);
const swaps = readEvents(setup.manager,
  "event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)");
assert.equal(swaps.length, setup.route === "LIQUIDATION_PLUS_ARB" ? 3 : 1);
assert.ok(swaps.every(({ sender }) => getAddress(sender) === getAddress(executor)));
for (const [field, value] of Object.entries(payout)) assert.equal(String(value), setup.payout[field], field);

const networkFee = await baseNetworkFee(client, receipt);
console.log(JSON.stringify({ chainId: setup.chainId, borrowHash: borrows[0].transactionHash, hash, block: receipt.blockNumber,
  payout, liquidation, gasUsed: receipt.gasUsed, payer: receipt.from, networkFee }, (_, value) => typeof value === "bigint" ? value.toString() : value));
