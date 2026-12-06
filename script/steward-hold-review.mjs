// Operator review of the Steward's on-chain holds. Runs on the Mac only: it uses the recovery key, which never leaves it.
// No flag: lists every pending request on the governed account, the Steward's held changes first, and the
// TransactionEvent history of the held selectors (--history-blocks=N, default 20000).
// --cancel=<txId>: cancels it (direct call, recovery key).
// --approve=<txId>: approves it. After the time-lock this is the direct call; before it, the recovery key signs an early
// approval and the Setup key submits it (only granted when the time-lock is over 15 min).
// Usage: node --env-file=.env.flashsquad.local script/steward-hold-review.mjs [--approve=<txId> | --cancel=<txId>]
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { GuardController, GUARD_CONTROLLER_FUNCTION_SELECTORS as g, MetaTransactionSigner, TxAction } from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, decodeFunctionData, getAddress, http, parseAbiItem, toFunctionSelector, toFunctionSignature } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "./fee-cap.mjs";
import { modularAbi } from "./modular-scout.mjs";
import { approvePath, pendingHolds, statusName } from "./steward-hold.mjs";
import { stewardMandate } from "./steward-policy.mjs";

process.on("uncaughtException", (error) => {
  const text = error instanceof assert.AssertionError ? error.message : `${error?.name ?? "Error"}: ${error?.shortMessage ?? error?.message ?? ""}`;
  console.error(`Hold review stopped. ${text.replace(/0x[0-9a-fA-F]{64,}/g, "0x[redacted]").split("\n")[0]}`);
  process.exit(1);
});

const flag = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const [approveId, cancelId] = [flag("approve"), flag("cancel")];
assert.ok(!(approveId && cancelId), "Approve or cancel, not both");
const txId = approveId ?? cancelId;
if (txId !== undefined) assert.match(txId, /^\d+$/, "The txId is a whole number, as the list prints it");
const home = process.env.HOME;
const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`;
const info = statSync(keyFile);
assert.ok(info.uid === process.getuid() && (info.mode & 0o077) === 0, "The key file must be owner-only");
const keys = JSON.parse(readFileSync(keyFile, "utf8"));
assert.ok(/^0x[0-9a-fA-F]{64}$/.test(keys.recovery ?? ""), "No recovery key: the review runs on the operator's Mac only");
const maxFeePerGas = BigInt(process.env.FLASHSQUAD_STEWARD_MAX_FEE_WEI ?? 50_000_000n);
const transport = cappedTransport(http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000 }), maxFeePerGas);
const client = createPublicClient({ chain: baseSepolia, transport });
assert.equal(await client.getChainId(), baseSepolia.id, "The RPC must serve Base Sepolia or a fork of it");
const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport });
const stewardAddress = privateKeyToAccount(keys.steward).address; // only the Steward's own requests are reviewed here
const recovery = wallet(keys.recovery);
const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const executor = getAddress(json("../demo/morpho-worker.json").quotePolicy.executor);
const governed = await client.readContract({ address: executor, abi: modularAbi, functionName: "governedAccount" });
const accountAbi = json("../node_modules/@bloxchain/contracts/artifacts/BasicAccount.json").abi;
const executorAbi = json("../out/ModularLiquidationExecutor.sol/ModularLiquidationExecutor.json").abi;
const heldSelectors = stewardMandate.map((name) => toFunctionSelector(toFunctionSignature(executorAbi.find((item) => item.type === "function" && item.name === name))));
const account = (functionName, args = []) => client.readContract({ address: governed, abi: accountAbi, functionName, args, account: recovery.account.address });
assert.equal(await account("getRecovery"), recovery.account.address, "This key is not the account's recovery address");
const timeLockSec = await account("getTimeLockPeriodSec");

const describe = (record) => {
  let call = null;
  try {
    const { functionName, args } = decodeFunctionData({ abi: executorAbi, data: `${record.params.executionSelector}${record.params.executionParams.slice(2)}` });
    call = { functionName, args: args.map((arg) => (typeof arg === "bigint" ? String(arg) : arg)) };
  } catch { call = { selector: record.params.executionSelector }; }
  return { txId: String(record.txId), status: statusName(record.status), requester: record.params.requester, target: record.params.target,
    releaseTime: new Date(Number(record.releaseTime) * 1000).toISOString(), call };
};

if (txId === undefined) {
  const ids = await account("getPendingTransactions");
  const records = await Promise.all(ids.map((id) => account("getTransaction", [id])));
  const held = pendingHolds(records, { executor, heldSelectors, requester: stewardAddress });
  const event = parseAbiItem("event TransactionEvent(uint256 indexed txId, bytes4 indexed functionHash, uint8 status, address indexed requester, address target, bytes32 operationType, bytes32 resultHash)");
  const latest = await client.getBlockNumber();
  const span = BigInt(flag("history-blocks") ?? 20_000);
  const logs = (await Promise.all(heldSelectors.map((functionHash) => client.getLogs({ address: governed, event, args: { functionHash },
    fromBlock: latest > span ? latest - span : 0n, toBlock: latest })))).flat().sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
  console.log(JSON.stringify({ governed, timeLockSec: String(timeLockSec), stewardHolds: held.map(describe),
    otherPending: records.filter((record) => !held.includes(record)).map(describe),
    history: logs.map(({ args, transactionHash }) => ({ txId: String(args.txId), status: statusName(args.status), requester: args.requester, tx: transactionHash })) }, null, 1));
  process.exit(0);
}

const record = await account("getTransaction", [BigInt(txId)]);
assert.equal(statusName(record.status), "PENDING", `Request ${txId} is ${statusName(record.status)}, not PENDING`);
assert.equal(pendingHolds([record], { executor, heldSelectors, requester: stewardAddress }).length, 1, `Request ${txId} is not a Steward hold on this executor`);
console.error(JSON.stringify({ reviewing: describe(record) }));
const fees = await client.estimateFeesPerGas();
assert.ok(fees.maxFeePerGas <= maxFeePerGas, `Gas price ${fees.maxFeePerGas} wei is above the ${maxFeePerGas} cap`);
let hash;
let path = "direct";
const now = (await client.getBlock()).timestamp;
if (cancelId) {
  hash = await recovery.writeContract({ address: governed, abi: accountAbi, functionName: "cancelTimeLockExecution", args: [BigInt(txId)], gas: 1_000_000n });
} else {
  path = approvePath({ releaseTime: record.releaseTime, now, timeLockSec });
  assert.ok(path, `The time-lock runs until ${new Date(Number(record.releaseTime) * 1000).toISOString()}; approve after that`);
  if (path === "direct") {
    hash = await recovery.writeContract({ address: governed, abi: accountAbi, functionName: "approveTimeLockExecution", args: [BigInt(txId)], gas: 2_500_000n });
  } else {
    assert.ok(/^0x[0-9a-fA-F]{64}$/.test(keys.setup ?? ""), "An early approval is submitted by the Setup key: none in the key file");
    const setup = wallet(keys.setup);
    const guard = new GuardController(client, setup, governed, baseSepolia);
    const params = await guard.createMetaTxParams(governed, g.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR, TxAction.SIGN_META_APPROVE, 600n, 0n, recovery.account.address);
    const signer = new MetaTransactionSigner(client, recovery, governed, baseSepolia);
    const signed = await signer.signMetaTransactionWithWallet(await signer.createUnsignedMetaTransactionForExisting(BigInt(txId), params));
    hash = await setup.writeContract({ address: governed, abi: accountAbi, functionName: "approveTimeLockExecutionWithMetaTx", args: [signed], gas: 2_500_000n });
  }
}
const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
assert.equal(receipt.status, "success", `The ${cancelId ? "cancel" : "approve"} transaction reverted`);
const after = await account("getTransaction", [BigInt(txId)]);
console.log(JSON.stringify({ action: cancelId ? "cancel" : "approve", path, txId, hash, statusAfter: statusName(after.status) }));
// A mined approve whose inner call reverted records FAILED: that is not a success.
assert.equal(statusName(after.status), cancelId ? "CANCELLED" : "COMPLETED", `Request ${txId} ended ${statusName(after.status)}`);
