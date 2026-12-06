import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readInnerOutcomes } from "@bloxchain/sdk";
import {
  AbiErrorSignatureNotFoundError, createPublicClient, createWalletClient, decodeErrorResult, decodeFunctionResult, encodeAbiParameters,
  encodeFunctionData, getAddress, http, keccak256, parseAbi, parseAbiParameters, parseEventLogs,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "./fee-cap.mjs";
import { signModularAction } from "./modular-governance.mjs";
import { modularAbi } from "./modular-scout.mjs";

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const errorAbi = await readJson(new URL("../node_modules/@bloxchain/contracts/abi/BaseStateMachine.abi.json", import.meta.url));
const poolKey = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const executorAbi = parseAbi([
  `function setPoolPermission(bytes32 id,${poolKey} pool,bool enabled)`,
  "event PoolPermissionUpdated(bytes32 indexed strategyId,bytes32 indexed poolId,uint64 version,bool enabled)",
]);

export function decodeGuardRejection(revertData, expectedAccount) {
  assert.ok(revertData && revertData !== "0x", "Guard returned empty revert data");
  let decoded;
  try {
    decoded = decodeErrorResult({ abi: errorAbi, data: revertData });
  } catch (error) {
    assert.fail(error instanceof AbiErrorSignatureNotFoundError ? "Unknown guard error selector" : "Malformed guard revert data");
  }
  assert.equal(decoded.errorName, "NoPermission", "Expected NoPermission guard error");
  assert.equal(revertData.length, 74, "Malformed NoPermission revert data");
  const account = getAddress(decoded.args[0]);
  assert.equal(account, getAddress(expectedAccount), "NoPermission account mismatch");
  return { error: decoded.errorName, account };
}

export function assertAllowedReceipt({ receipt, executor, previousVersion, strategyId, poolId }) {
  assert.equal(receipt.status, "success", "Setup transaction must succeed");
  const updates = parseEventLogs({ abi: executorAbi, eventName: "PoolPermissionUpdated",
    logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(executor)) });
  assert.equal(updates.length, 1, "Expected exactly one PoolPermissionUpdated event from the executor");
  const { version, strategyId: updatedStrategy, poolId: updatedPool, enabled } = updates[0].args;
  assert.equal(updatedStrategy.toLowerCase(), strategyId.toLowerCase(), "PoolPermissionUpdated is for another strategy");
  assert.equal(updatedPool.toLowerCase(), poolId.toLowerCase(), "PoolPermissionUpdated is for another pool");
  assert.equal(enabled, true, "PoolPermissionUpdated must keep the pool enabled");
  assert.equal(version, previousVersion + 1n, "PoolPermissionUpdated version must increment by one");
  return version;
}

async function simulateRejection(client, request, blockNumber) {
  try {
    await client.call({ ...request, blockNumber });
  } catch (error) {
    const rpcError = error.walk?.((cause) => typeof cause?.data === "string" || typeof cause?.data?.data === "string");
    const data = rpcError?.data;
    return decodeGuardRejection(typeof data === "string" ? data : data?.data, request.account);
  }
  assert.fail("Scout call unexpectedly succeeded");
}

export async function assertOutboxClear(filename) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const pending = db.prepare("SELECT 1 FROM settlements WHERE status = 'PENDING' LIMIT 1").get();
    const hasPayouts = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'payouts'").get();
    const signed = hasPayouts && db.prepare("SELECT 1 FROM payouts WHERE status = 'SIGNED' LIMIT 1").get();
    assert.ok(!pending && !signed, "Outbox contains a pending transaction");
  } finally {
    db.close();
  }
}

async function main() {
  const [filename, mode, ...extra] = process.argv.slice(2);
  assert.ok(filename && !extra.length && (mode === undefined || mode === "--send"),
    "Pass a worker config JSON file with optional --send");
  const { quotePolicy: { executor: target, strategyId, salePool }, submission: { maxFeePerGasWei } } = await readJson(filename);
  const executor = getAddress(target);
  assert.match(strategyId, /^0x[0-9a-f]{64}$/i, "Invalid strategy ID");
  assert.ok(typeof maxFeePerGasWei === "string" && /^\d+$/.test(maxFeePerGasWei) && BigInt(maxFeePerGasWei) > 0n,
    "Expected a positive maxFeePerGasWei");

  const url = new URL(process.env.FLASHSQUAD_CONFIG_RPC_URL ?? "http://127.0.0.1:8545");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  assert.ok(url.protocol === "https:" || (loopback && url.protocol === "http:"), "Remote RPC must use HTTPS");
  const transport = cappedTransport(http(url.toString(), { timeout: 12_000, retryCount: 1 }), BigInt(maxFeePerGasWei));
  const client = createPublicClient({ chain: baseSepolia, transport, ccipRead: false });
  const chainId = await client.getChainId();
  assert.equal(chainId, baseSepolia.id, "Use Base Sepolia or a loopback fork with chain ID 84532");

  const keyFile = process.env.FLASHSQUAD_KEYS ?? join(homedir(), ".flashsquad", "sepolia-keys.json");
  const info = await stat(keyFile);
  assert.ok(info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0, "Configuration keys must be owner-only");
  const keys = await readJson(keyFile);
  const wallet = (role) => {
    const entry = keys[role];
    const key = typeof entry === "string" ? entry : entry?.privateKey;
    assert.ok(typeof key === "string" && /^0x[0-9a-f]{64}$/i.test(key), `Invalid ${role} key`);
    return createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport });
  };
  const recovery = wallet("recovery");
  const setup = wallet("setup");
  const scout = wallet("scout");
  assert.equal(new Set([recovery, setup, scout].map(({ account }) => account.address)).size, 3, "Role keys must differ");

  const poolId = keccak256(encodeAbiParameters(parseAbiParameters(poolKey), [salePool]));
  const read = (functionName, args = [], blockNumber) => client.readContract({
    address: executor, abi: modularAbi, functionName, args, blockNumber,
  });
  const blockNumber = await client.getBlockNumber();
  const [governedAccount, policy, approved] = await Promise.all([
    read("governedAccount", [], blockNumber), read("strategy", [strategyId], blockNumber),
    read("approvedPools", [strategyId, poolId], blockNumber),
  ]);
  assert.ok(policy.version > 0n, "Strategy does not exist");
  assert.ok(approved, "Sale pool must already be permitted");

  const { abi: accountAbi } = await readJson(new URL("../node_modules/@bloxchain/contracts/artifacts/BasicAccount.json", import.meta.url));
  const action = encodeFunctionData({ abi: executorAbi, functionName: "setPoolPermission", args: [strategyId, salePool, true] });
  const envelope = await signModularAction({ context: { client, executor, account: governedAccount }, chain: baseSepolia,
    wallet: recovery, data: action, operation: "setPoolPermission", gasLimit: 1_500_000n });
  const data = encodeFunctionData({ abi: accountAbi, functionName: "requestAndApproveExecution", args: [envelope] });
  const tx = { to: governedAccount, data };
  const scoutCall = { ...tx, account: scout.account.address };
  const rejected = await simulateRejection(client, scoutCall);
  const setupSimulation = await client.call({ ...tx, account: setup.account.address });
  assert.ok(setupSimulation.data, "Setup simulation returned no data");
  decodeFunctionResult({ abi: accountAbi, functionName: "requestAndApproveExecution", data: setupSimulation.data });

  const report = { chainId, governedAccount, executor, strategyId,
    rejected: { hash: null, from: scout.account.address, ...rejected },
    allowed: { hash: null, from: setup.account.address, inner: null, version: null } };
  if (mode !== "--send") {
    console.log(JSON.stringify({ ...report, dryRun: true }));
    return;
  }

  // A worker plan signed against the old policy version fails the executor's version check, so a race costs one failed
  // transaction, never funds. Checking the shared outbox before each broadcast keeps that window small.
  const outboxFile = process.env.FLASHSQUAD_TX_OUTBOX;
  assert.ok(outboxFile, "Set FLASHSQUAD_TX_OUTBOX to the workers' outbox before --send");
  await assertOutboxClear(outboxFile);
  const scoutGas = 400_000n;
  const rejectedHash = await scout.sendTransaction({ ...tx, gas: scoutGas });
  const rejectedReceipt = await client.waitForTransactionReceipt({ hash: rejectedHash });
  assert.equal(rejectedReceipt.transactionHash, rejectedHash, "Scout transaction was replaced");
  assert.equal(rejectedReceipt.status, "reverted", "Scout transaction must revert");
  assert.ok(rejectedReceipt.gasUsed < scoutGas, "Scout transaction ran out of gas, so its revert is not the guard's");
  // No trace API on public RPCs: the guard must reject scout both before and after the mined block.
  const before = await simulateRejection(client, scoutCall, rejectedReceipt.blockNumber - 1n);
  const after = await simulateRejection(client, scoutCall, rejectedReceipt.blockNumber);
  assert.deepEqual(after, before, "Guard rejection changed within the scout transaction's block");
  Object.assign(report.rejected, { hash: rejectedHash, ...before });

  assert.equal((await read("strategy", [strategyId])).version, policy.version, "Strategy version changed before setup broadcast");
  await assertOutboxClear(outboxFile);
  const allowedHash = await setup.sendTransaction({ ...tx, gas: 2_300_000n });
  const allowedReceipt = await client.waitForTransactionReceipt({ hash: allowedHash });
  assert.equal(allowedReceipt.transactionHash, allowedHash, "Setup transaction was replaced");
  const version = assertAllowedReceipt({ receipt: allowedReceipt, executor, previousVersion: policy.version, strategyId, poolId });
  const inner = readInnerOutcomes(allowedReceipt, { abi: executorAbi, address: governedAccount });
  assert.deepEqual(inner.map(({ statusName }) => statusName), ["COMPLETED"], "Setup inner execution must complete");
  Object.assign(report.allowed, { hash: allowedHash, inner: inner[0].statusName, version: String(version) });
  if (!loopback) {
    report.explorer = { rejected: `https://sepolia.basescan.org/tx/${rejectedHash}`, allowed: `https://sepolia.basescan.org/tx/${allowedHash}` };
  }
  console.log(JSON.stringify(report));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    // RPC errors can contain signed calldata or raw transactions.
    console.error(error instanceof assert.AssertionError ? error.message : "Governed config demo failed while preparing, simulating, or sending the call");
    process.exitCode = 1;
  });
}
