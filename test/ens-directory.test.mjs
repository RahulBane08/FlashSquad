import assert from "node:assert/strict";
import test from "node:test";
import { verifyAgentIdentity } from "../script/ens-directory.mjs";

const [scout, risk, exec, treasury] = ["0x1", "0x2", "0xabc", "0x4"].map((n) => `0x${n.slice(2).padStart(40, "0")}`);
const ensClient = (records) => ({
  getBlockNumber: async () => 7n,
  getEnsAddress: async ({ name }) => records[name.split(".")[0]],
  getEnsText: async () => null,
});
const client = { readContract: async ({ functionName }) => {
  assert.equal(functionName, "recipients");
  return [scout, risk, exec, treasury];
} };
const check = (records) => verifyAgentIdentity({ ensClient: ensClient(records), client, executor: treasury, namespace: "flashsquad.eth" });

test("ENS names that match the executor's recipients pass", async () => {
  const directory = await check({ scout, risk, exec: exec.toUpperCase().replace("0X", "0x") });
  assert.equal(directory.exec.name, "exec.flashsquad.eth");
});

test("a swapped, missing or treasury address refuses to run", async () => {
  await assert.rejects(check({ scout: risk, risk: scout, exec }), /scout\.flashsquad\.eth resolves to 0x0+2, but the executor pays scout/);
  await assert.rejects(check({ scout, risk }), /exec\.flashsquad\.eth resolves to nothing/);
  await assert.rejects(check({ scout, risk, exec: treasury }), /executor pays exec at 0x0+abc/);
});

test("a settlement adds to each agent's ENS totals in one write", async () => {
  const { decodeFunctionData, encodeAbiParameters, encodeEventTopics, parseAbi, toHex } = await import("viem");
  const { packetToBytes } = await import("viem/ens");
  const { recordSettlement, trackRecordKeys } = await import("../script/ens-directory.mjs");
  const abi = parseAbi([
    "event PlanSettled(bytes32 indexed strategyId,uint64 version,address indexed borrower,uint256 principal,uint256 debt,uint256 donation,uint256 netSurplus,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)",
    "function setText(bytes name,string key,string value)", "function multicall(bytes[] data) returns(bytes[])",
  ]);
  const log = { address: exec, topics: encodeEventTopics({ abi, eventName: "PlanSettled", args: { strategyId: `0x${"1".repeat(64)}`, borrower: scout } }),
    data: encodeAbiParameters(Array(8).fill({ type: "uint256" }).map((t, i) => i ? t : { type: "uint64" }), [1n, 500n, 400n, 80n, 100n, 3n, 5n, 2n]) };
  const receipt = { transactionHash: `0x${"f".repeat(64)}`, logs: [log] };
  const stored = { "scout.flashsquad.eth": { "flashsquad.settlements": "2", "flashsquad.earned": "10", "flashsquad.lp-donated": "100" } };
  let sent;
  const ensClient = {
    getEnsText: async ({ name, key }) => stored[name]?.[key] ?? null,
    getEnsResolver: async () => treasury,
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  const wallet = { writeContract: async (request) => { sent = request; return "0xabc"; } };
  assert.equal(await recordSettlement({ ensClient, wallet, namespace: "flashsquad.eth", receipt }), "0xabc");
  assert.equal(sent.address, treasury);
  const written = sent.args[0].map((data) => decodeFunctionData({ abi, data }).args);
  assert.equal(written.length, 12);
  const value = (role, key) => written.find(([name, k]) => name === toHex(packetToBytes(`${role}.flashsquad.eth`)) && k === key)[2];
  assert.deepEqual(trackRecordKeys.map((key) => value("scout", key)), [receipt.transactionHash, "3", "15", "180"]);
  assert.deepEqual(trackRecordKeys.map((key) => value("exec", key)), [receipt.transactionHash, "1", "5", "80"]);
  await assert.rejects(recordSettlement({ ensClient, wallet, namespace: "flashsquad.eth", receipt: { ...receipt, logs: [] } }), /No PlanSettled/);
});

test("a failed track-record write is reported and the next one still runs", async () => {
  const { createTrackRecorder } = await import("../script/ens-directory.mjs");
  const reports = [];
  const record = createTrackRecorder(async (hash) => {
    if (hash === "0x1") throw new Error("Sepolia RPC down");
    return `ens-${hash}`;
  }, (value) => reports.push(value));
  record("0x1");
  await record("0x2");
  assert.deepEqual(reports, [
    { status: "ENS_TRACK_RECORD_FAILED", error: "Sepolia RPC down" },
    { status: "ENS_TRACK_RECORD", hash: "ens-0x2" },
  ]);
});
