import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { readInnerOutcomes } from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, parseAbi, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia, foundry } from "viem/chains";
import { signModularAction } from "./modular-governance.mjs";
import { modularAbi } from "./modular-scout.mjs";

const [filename, mode] = process.argv.slice(2);
assert.ok(filename && (process.argv.length === 3 || (process.argv.length === 4 && mode === "--apply")),
  "Pass a strategy split JSON file with optional --apply");
const { executor: target, strategyId, expectedVersion, split, maxFeePerGasWei } = JSON.parse(await readFile(filename, "utf8"));
const executor = getAddress(target);
assert.match(strategyId, /^0x[0-9a-f]{64}$/i, "Invalid strategy ID");
assert.ok(typeof expectedVersion === "string" && /^[1-9]\d{0,19}$/.test(expectedVersion),
  "Expected policy version must be a positive decimal string");
const { lpBps, agentsBps, treasuryBps } = split;
assert.ok([lpBps, agentsBps, treasuryBps].every((value) => Number.isInteger(value) && value >= 0 && value < 10_000)
  && lpBps > 0 && lpBps + agentsBps + treasuryBps === 10_000, "Invalid surplus split");

const url = new URL(process.env.FLASHSQUAD_CONFIG_RPC_URL ?? "http://127.0.0.1:8545");
const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
assert.ok(loopback || url.protocol === "https:", "Remote RPC must use HTTPS");
const transport = http(url.toString(), { timeout: 12_000, retryCount: 1 });
const client = createPublicClient({ transport });
const chainId = await client.getChainId();
const chain = chainId === baseSepolia.id ? baseSepolia : chainId === foundry.id && loopback ? foundry : null;
assert.ok(chain, "Use Base Sepolia or loopback Anvil");

const abi = parseAbi([
  "function updateSplit(bytes32 id,(uint16 lpBps,uint16 agentsBps,uint16 treasuryBps) split)",
  "event SplitUpdated(bytes32 indexed strategyId,uint64 version,uint16 lpBps,uint16 agentsBps,uint16 treasuryBps)",
]);
const read = (functionName, args = [], blockNumber) => client.readContract({
  address: executor, abi: modularAbi, functionName, args, blockNumber,
});
const block = await client.getBlock({ blockTag: "latest" });
const [account, policy] = await Promise.all([read("governedAccount", [], block.number), read("strategy", [strategyId], block.number)]);
assert.equal(policy.version.toString(), expectedVersion, "Strategy policy version changed");
assert.ok(policy.split.lpBps !== lpBps || policy.split.agentsBps !== agentsBps || policy.split.treasuryBps !== treasuryBps,
  "Split already matches the requested values");
const args = [strategyId, { lpBps, agentsBps, treasuryBps }];
const data = encodeFunctionData({ abi, functionName: "updateSplit", args });
await client.simulateContract({ address: executor, abi, functionName: "updateSplit", args, account, blockNumber: block.number });
assert.equal((await client.getBlock({ blockNumber: block.number })).hash, block.hash, "Policy snapshot changed");

const report = { chainId, executor, account, strategyId, expectedVersion, previousSplit: policy.split, split: args[1], data };
if (mode === "--apply") {
  assert.ok(typeof maxFeePerGasWei === "string" && /^\d{1,18}$/.test(maxFeePerGasWei) && BigInt(maxFeePerGasWei) > 0n,
    "Apply requires a positive maxFeePerGasWei");
  const signerPath = process.env.FLASHSQUAD_CONFIG_SIGNERS;
  assert.ok(signerPath, "Set FLASHSQUAD_CONFIG_SIGNERS to an owner-only file with recovery and setup keys");
  const info = await stat(signerPath);
  assert.ok(info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0, "Configuration keys must be owner-only");
  const keys = JSON.parse(await readFile(signerPath, "utf8"));
  const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain, transport });
  const signer = wallet(keys.recovery);
  const broadcaster = wallet(keys.setup);
  assert.notEqual(signer.account.address, broadcaster.account.address, "Configuration signer and broadcaster must differ");
  const envelope = await signModularAction({ context: { client, executor, account }, chain, wallet: signer,
    data, operation: "updateSplit", gasLimit: 1_500_000n });
  const accountAbi = JSON.parse(await readFile(new URL("../node_modules/@bloxchain/contracts/artifacts/BasicAccount.json", import.meta.url), "utf8")).abi;
  const fees = await client.estimateFeesPerGas();
  assert.ok(fees.maxFeePerGas <= BigInt(maxFeePerGasWei), "Current fee exceeds the configured cap");
  const request = { address: account, abi: accountAbi, functionName: "requestAndApproveExecution",
    args: [envelope], account: broadcaster.account, gas: 2_300_000n, ...fees };
  await client.simulateContract(request);
  assert.equal((await read("strategy", [strategyId])).version, policy.version, "Strategy version changed before broadcast");
  const hash = await broadcaster.writeContract(request);
  const receipt = await client.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success", hash);
  const inner = readInnerOutcomes(receipt, { abi, address: account });
  assert.deepEqual(inner.map(({ statusName }) => statusName), ["COMPLETED"], hash);
  const updates = parseEventLogs({ abi, eventName: "SplitUpdated",
    logs: receipt.logs.filter((log) => getAddress(log.address) === executor) });
  assert.equal(updates.length, 1, hash);
  const applied = updates[0].args;
  assert.deepEqual(applied, { strategyId: strategyId.toLowerCase(), version: policy.version + 1n, ...args[1] }, hash);
  Object.assign(report, { status: "APPLIED", version: applied.version.toString(), hash });
} else {
  report.status = "SIMULATED";
}
console.log(JSON.stringify(report));
