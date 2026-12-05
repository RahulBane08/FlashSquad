import assert from "node:assert/strict";
import test from "node:test";
import { ContractFunctionRevertedError } from "viem";
import { verifyAgentIdentity } from "../script/ens-directory.mjs";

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
  const stored = { "scout.flashsquad.eth": { "flashsquad.settlements": "1", "flashsquad.earned": "35485", "flashsquad.lp-donated": "567772" } };
  const ensClient = {
    getEnsText: async ({ name, key }) => stored[name]?.[key] ?? null,
    getEnsResolver: async () => treasury,
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  const wallet = { writeContract: async ({ args: [calls] }) => {
    assert.equal(calls.length, 12);
    for (const data of calls) {
      const [packet, key, value] = decodeFunctionData({ abi, data }).args;
      const name = ["scout", "risk", "exec"].map((role) => `${role}.flashsquad.eth`).find((n) => toHex(packetToBytes(n)) === packet);
      (stored[name] ??= {})[key] = value;
    }
    return "0xabc";
  } };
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
  await assert.rejects(recordSettlement({ ensClient, client, wallet, namespace: "flashsquad.eth", receipt: { ...settlement(`0x${"1".repeat(64)}`, "c", 1n, 1n), logs: [] } }), /No PlanSettled/);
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
