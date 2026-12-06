import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ContractFunctionRevertedError, encodeAbiParameters, encodeEventTopics, parseAbi } from "viem";
import { backfillWinner, createTrackRecorder, verifyAgentIdentity } from "../script/ens-directory.mjs";

async function useLock(t) {
  const folder = await mkdtemp(join(tmpdir(), "flashsquad-ens-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const lock = join(folder, "ens-writer.lock");
  const previous = process.env.FLASHSQUAD_ENS_LOCK;
  process.env.FLASHSQUAD_ENS_LOCK = lock;
  t.after(() => {
    if (previous === undefined) delete process.env.FLASHSQUAD_ENS_LOCK;
    else process.env.FLASHSQUAD_ENS_LOCK = previous;
  });
  return lock;
}

const [scout, risk, exec, treasury] = ["0x1", "0x2", "0xabc", "0x4"].map((n) => `0x${n.slice(2).padStart(40, "0")}`);
const ensClient = (records) => ({
  getBlockNumber: async () => 7n,
  getEnsAddress: async ({ name }) => records[name.split(".")[0]],
  getEnsText: async () => null,
});
const client = { getCode: async () => "0x6080", readContract: async ({ functionName }) => {
  // An executor without a Sniper payee reverts on sniper().
  if (functionName === "sniper") throw new ContractFunctionRevertedError({ abi: [], functionName });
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

test("settlements in two payout assets keep separate ENS totals and ignore legacy unkeyed totals", async () => {
  const { decodeFunctionData, encodeAbiParameters, encodeEventTopics, parseAbi, toHex } = await import("viem");
  const { packetToBytes } = await import("viem/ens");
  const { recordSettlement, trackRecordKeys } = await import("../script/ens-directory.mjs");
  const abi = parseAbi([
    "event PlanSettled(bytes32 indexed strategyId,uint64 version,address indexed borrower,uint256 principal,uint256 debt,uint256 donation,uint256 netSurplus,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)",
    "function setText(bytes name,string key,string value)", "function multicall(bytes[] data) returns(bytes[])",
  ]);
  const usdc = "0xBa50Cd2A20f6DA35D788639E581bca8d0B5d4D5f";
  const fixture = "0x4AD57a5253B95C38A3f1f37D1224F6faA3BfC58f";
  const strategies = { [`0x${"1".repeat(64)}`]: usdc, [`0x${"2".repeat(64)}`]: fixture };
  const settlement = (strategyId, hashDigit, donation, eachAgent) => ({ transactionHash: `0x${hashDigit.repeat(64)}`, to: treasury, blockNumber: 9n, logs: [{
    address: exec, topics: encodeEventTopics({ abi, eventName: "PlanSettled", args: { strategyId, borrower: scout } }),
    data: encodeAbiParameters(Array(8).fill({ type: "uint256" }).map((t, i) => i ? t : { type: "uint64" }), [1n, 500n, 400n, donation, 100n, 3n, eachAgent, 2n]) }] });
  const client = {
    getChainId: async () => 84532,
    readContract: async ({ address, functionName, args: [id], blockNumber }) => {
      assert.deepEqual([address, functionName, blockNumber], [exec, "strategy", 9n]);
      return { loan: strategies[id] };
    },
  };
  const stored = { "scout.flashsquad.eth": { "flashsquad.last-settlement": `0x${"e".repeat(64)}`,
    "flashsquad.settlements": "1", "flashsquad.earned": "35485", "flashsquad.lp-donated": "567772" } };
  const ensClient = {
    getEnsText: async ({ name, key }) => stored[name]?.[key] ?? null,
    getEnsResolver: async () => treasury,
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  const wallet = { writeContract: async ({ args: [calls] }) => {
    for (const data of calls) {
      const [packet, key, value] = decodeFunctionData({ abi, data }).args;
      const name = ["scout", "risk", "exec"].map((role) => `${role}.flashsquad.eth`).find((n) => toHex(packetToBytes(n)) === packet);
      (stored[name] ??= {})[key] = value;
    }
    return "0xabc";
  } };
  await assert.rejects(recordSettlement({ ensClient, client, wallet, namespace: "flashsquad.eth",
    receipt: settlement(`0x${"1".repeat(64)}`, "e", 80n, 5n) }), /Settlement .* already recorded/);
  assert.equal(await recordSettlement({ ensClient, client, wallet, namespace: "flashsquad.eth", receipt: settlement(`0x${"1".repeat(64)}`, "a", 80n, 5n) }), "0xabc");
  await recordSettlement({ ensClient, client, wallet, namespace: "flashsquad.eth", receipt: settlement(`0x${"2".repeat(64)}`, "b", 9n * 10n ** 17n, 7n * 10n ** 16n) });
  const read = (role, chainToken) => trackRecordKeys(84532, chainToken).map((key) => stored[`${role}.flashsquad.eth`][key]);
  assert.deepEqual(read("scout", usdc), [`0x${"b".repeat(64)}`, "3", "5", "80"]);
  assert.deepEqual(read("scout", fixture), [`0x${"b".repeat(64)}`, "3", "70000000000000000", "900000000000000000"]);
  assert.deepEqual(read("exec", usdc).slice(1), ["2", "5", "80"]);
  assert.equal(stored["scout.flashsquad.eth"]["flashsquad.earned"], "35485");
  // Literal record names, so a change to the key format cannot pass by also changing the helper.
  assert.deepEqual(trackRecordKeys(84532, usdc), ["flashsquad.last-settlement", "flashsquad.settlements",
    "flashsquad.earned:84532:0xba50cd2a20f6da35d788639e581bca8d0b5d4d5f", "flashsquad.lp-donated:84532:0xba50cd2a20f6da35d788639e581bca8d0b5d4d5f"]);
  assert.equal(stored["scout.flashsquad.eth"]["flashsquad.earned:84532:0x4ad57a5253b95c38a3f1f37d1224f6faa3bfc58f"], "70000000000000000");
  await assert.rejects(recordSettlement({ ensClient, client, wallet, namespace: "flashsquad.eth",
    receipt: settlement(`0x${"1".repeat(64)}`, "a", 80n, 5n) }), /Settlement .* already recorded/);
  assert.equal(stored["scout.flashsquad.eth"]["flashsquad.settlements"], "3");
  await assert.rejects(recordSettlement({ ensClient, client, wallet, namespace: "flashsquad.eth", receipt: { ...settlement(`0x${"1".repeat(64)}`, "c", 1n, 1n), logs: [] } }), /No PlanSettled/);
});

test("a failed track-record write is reported and the next one still runs", async (t) => {
  await useLock(t);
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

test("a transient RPC failure is retried, up to two times; other failures are not", async (t) => {
  await useLock(t);
  const reports = [];
  const calls = {};
  const failures = { "0xa": ["HTTP request failed."], "0xb": ["HTTP request failed.", "The request took too long to respond.", "HTTP request failed."],
    "0xc": ["execution reverted: Settlement already recorded"] };
  const record = createTrackRecorder(async (hash) => {
    calls[hash] = (calls[hash] ?? 0) + 1;
    const message = failures[hash]?.[calls[hash] - 1];
    if (message) throw new Error(message);
    return `ens-${hash}`;
  }, (value) => reports.push(value), { retryDelays: [1, 1] });
  record("0xa");
  record("0xb");
  await record("0xc");
  // 0xa recovers on its second try; 0xb fails three times and is reported; 0xc is not a transient error, one try only.
  assert.deepEqual(calls, { "0xa": 2, "0xb": 3, "0xc": 1 });
  assert.deepEqual(reports, [
    { status: "ENS_TRACK_RECORD", hash: "ens-0xa" },
    { status: "ENS_TRACK_RECORD_FAILED", error: "HTTP request failed." },
    { status: "ENS_TRACK_RECORD_FAILED", error: "execution reverted: Settlement already recorded" },
  ]);
});

test("two track recorders sharing a lock serialize writes", async (t) => {
  const lock = await useLock(t);
  const events = [];
  const reports = [];
  const write = async (hash) => {
    events.push(`start ${hash}`);
    await delay(25);
    events.push(`end ${hash}`);
    return hash;
  };
  const recorders = [1, 2].map(() => createTrackRecorder(write, (report) => reports.push(report)));
  await Promise.all(recorders.map((record, i) => record(i)));
  assert.deepEqual(events.map((event) => event.split(" ")[0]), ["start", "end", "start", "end"]);
  assert.deepEqual(reports.map(({ status }) => status), ["ENS_TRACK_RECORD", "ENS_TRACK_RECORD"]);
  await assert.rejects(stat(lock), { code: "ENOENT" });
});

test("a track recorder breaks a stale lock before writing", async (t) => {
  const lock = await useLock(t);
  await mkdir(lock);
  const stale = new Date(Date.now() - 6 * 60_000);
  await utimes(lock, stale, stale);
  const record = createTrackRecorder(async () => Date.now() - (await stat(lock)).mtimeMs, (report) => report);
  const { status, hash: age } = await record("0x1");
  assert.equal(status, "ENS_TRACK_RECORD");
  assert.ok(age < 60_000, `Lock was still stale during the write (${age} ms)`);
  await assert.rejects(stat(lock), { code: "ENOENT" });
});

test("track writers retry nonce errors once and report other errors immediately", async (t) => {
  const lock = await useLock(t);
  const liveMessage = "Nonce provided for the transaction is lower than the current nonce of the account";
  for (const [message, attemptsExpected, recover] of [
    [liveMessage, 2, true],
    ["nonce too low", 2, false],
    ["already known", 2, true],
    ["replacement transaction underpriced", 2, true],
    ["Sepolia RPC down", 1, false],
  ]) {
    let attempts = 0;
    const record = createTrackRecorder(async () => {
      attempts++;
      if (recover && attempts === 2) return "0xens";
      throw new Error(message);
    }, (report) => report);
    assert.deepEqual(await record("0x1"), recover ? { status: "ENS_TRACK_RECORD", hash: "0xens" }
      : { status: "ENS_TRACK_RECORD_FAILED", error: message });
    assert.equal(attempts, attemptsExpected, message);
    await assert.rejects(stat(lock), { code: "ENOENT" });
  }
});

test("a hand-recorded settlement takes its winner from SniperPaid, or must be told", () => {
  const abi = parseAbi([
    "event PlanSettled(bytes32 indexed strategyId,uint64 version,address indexed borrower,uint256 principal,uint256 debt,uint256 donation,uint256 netSurplus,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)",
    "event SniperPaid(bytes32 indexed strategyId,address indexed sniper,uint256 amount)",
  ]);
  const executor = "0x53cd1e3cf7c3bb613a7a31eba84f602de596c2d2";
  const strategyId = `0x${"85".repeat(32)}`;
  const settled = { address: executor, topics: encodeEventTopics({ abi, eventName: "PlanSettled",
    args: { strategyId, borrower: "0x80f78D0582769f2053DeFE1700962305E0Bea028" } }),
    data: encodeAbiParameters(Array(8).fill({ type: "uint256" }), [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]) };
  const paid = (address) => ({ address, topics: encodeEventTopics({ abi, eventName: "SniperPaid",
    args: { strategyId, sniper: "0xB3Ab83A4CA29625125Fb6f30c776eA4730E5Ae7a" } }), data: encodeAbiParameters([{ type: "uint256" }], [7n]) });
  const sniperWin = { logs: [settled, paid(executor)] };
  assert.equal(backfillWinner({ receipt: sniperWin }), "sniper");
  assert.equal(backfillWinner({ receipt: sniperWin, winner: "sniper" }), "sniper");
  assert.throws(() => backfillWinner({ receipt: sniperWin, winner: "baseline" }), /the winner is sniper/);
  // A SniperPaid from another contract is not this executor paying the Sniper.
  const baseline = { logs: [settled, paid("0x0000000000000000000000000000000000000bad")] };
  assert.throws(() => backfillWinner({ receipt: baseline }), /pass --winner=scout or --winner=baseline/);
  assert.throws(() => backfillWinner({ receipt: baseline, winner: "sniper" }), /pass --winner/);
  assert.equal(backfillWinner({ receipt: baseline, winner: "baseline" }), "baseline");
  assert.equal(backfillWinner({ receipt: baseline, winner: "scout" }), "scout");
  assert.throws(() => backfillWinner({ receipt: { logs: [] } }), /No PlanSettled/);
});
