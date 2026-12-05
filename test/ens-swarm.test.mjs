import assert from "node:assert/strict";
import test from "node:test";
import { ContractFunctionRevertedError, decodeFunctionData, toFunctionSelector, encodeAbiParameters, encodeEventTopics, parseAbi, toHex } from "viem";
import { packetToBytes } from "viem/ens";
import { recordPayout, recordSettlement, traceSettlement, verifyAgentIdentity } from "../script/ens-directory.mjs";

const address = (digit) => `0x${digit.repeat(40)}`;
const [scout, risk, exec, treasury, sniper, executor, usdc] = ["1", "2", "3", "4", "5", "e", "7"].map(address);
const namespace = "flashsquad.eth";
const settlementHash = `0x${"a".repeat(64)}`;
const forwardHash = `0x${"f".repeat(64)}`;
const abi = parseAbi([
  "event PlanSettled(bytes32 indexed strategyId,uint64 version,address indexed borrower,uint256 principal,uint256 debt,uint256 donation,uint256 netSurplus,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
  "event SniperPaid(bytes32 indexed strategyId,address indexed sniper,uint256 amount)",
  "function setText(bytes name,string key,string value)", "function multicall(bytes[] data) returns(bytes[])",
]);
const encodeLog = (eventName, args, at) => {
  const event = abi.find((item) => item.name === eventName);
  const data = event.inputs.filter((input) => !input.indexed);
  return { address: at, topics: encodeEventTopics({ abi, eventName, args }), data: encodeAbiParameters(data, data.map((input) => args[input.name])) };
};
const settledReceipt = { status: "success", transactionHash: settlementHash, blockNumber: 9n, transactionIndex: 3, logs: [encodeLog("PlanSettled", {
  strategyId: `0x${"1".repeat(64)}`, version: 1n, borrower: address("b"), principal: 1n, debt: 1n, donation: 80n, netSurplus: 1n,
  costReserve: 0n, eachAgent: 5n, treasuryPayout: 2n }, executor)] };
const names = ["scout", "risk", "exec", "sniper"].map((role) => `${role}.${namespace}`);

function ens(addresses) {
  const stored = {};
  const writes = [];
  const ensClient = {
    getBlockNumber: async () => 7n,
    getEnsAddress: async ({ name }) => addresses[name.split(".")[0]] ?? null,
    getEnsText: async ({ name, key }) => stored[name]?.[key] ?? null,
    getEnsResolver: async () => treasury,
    waitForTransactionReceipt: async () => ({ status: "success" }),
  };
  const wallet = { writeContract: async ({ args: [calls] }) => {
    writes.push(calls.length);
    for (const data of calls) {
      const [packet, key, value] = decodeFunctionData({ abi, data }).args;
      const name = names.find((candidate) => toHex(packetToBytes(candidate)) === packet);
      (stored[name] ??= {})[key] = value;
    }
    return `0x${String(writes.length).padStart(64, "0")}`;
  } };
  return { ensClient, wallet, stored, writes };
}
const olderCode = "0x6080";
const sniperCode = `0x6080${"63" + toFunctionSelector("sniper()").slice(2)}`;
const chainClient = (receipts, paidScout = scout, code = olderCode) => ({
  getCode: async () => code,
  getChainId: async () => 84532,
  getTransactionReceipt: async ({ hash }) => receipts[hash],
  readContract: async ({ functionName, blockNumber }) => {
    assert.equal(blockNumber, 9n);
    return { strategy: { loan: usdc }, recipients: [paidScout, risk, exec, treasury], sniper }[functionName];
  },
});

test("Sniper is discoverable by ENS but outside the executor-paid identity check", async () => {
  const client = { getCode: async () => olderCode, readContract: async ({ functionName }) => {
    if (functionName === "sniper") throw new ContractFunctionRevertedError({ abi: [], functionName });
    return [scout, risk, exec, treasury];
  } };
  const without = await verifyAgentIdentity({ ensClient: ens({ scout, risk, exec }).ensClient, client, executor, namespace });
  assert.deepEqual([without.sniper.name, without.sniper.address], ["sniper.flashsquad.eth", null]);
  const withSniper = await verifyAgentIdentity({ ensClient: ens({ scout, risk, exec, sniper }).ensClient, client, executor, namespace });
  assert.equal(withSniper.sniper.address, sniper);
});

test("a settlement names its winner in ENS, and a Sniper win is credited on the Sniper's name only if it resolves", async () => {
  const { ensClient, wallet, stored, writes } = ens({ scout, risk, exec, sniper });
  const client = chainClient({});
  await recordSettlement({ ensClient, client, wallet, namespace, receipt: settledReceipt, winner: "sniper" });
  assert.deepEqual(writes, [15]); // 12 paid-role totals + winner record + Sniper's last win and count
  assert.equal(stored["scout.flashsquad.eth"][`flashsquad.winner:84532:${settlementHash}`], "sniper");
  assert.deepEqual([stored["sniper.flashsquad.eth"]["flashsquad.last-win"], stored["sniper.flashsquad.eth"]["flashsquad.wins"]],
    [settlementHash, "1"]);
  assert.equal(Object.keys(stored["sniper.flashsquad.eth"]).some((key) => key.startsWith("flashsquad.earned")), false);
  assert.equal(stored["scout.flashsquad.eth"]["flashsquad.wins"], undefined);
  const baselineHash = `0x${"b".repeat(64)}`;
  await recordSettlement({ ensClient, client, wallet, namespace, receipt: { ...settledReceipt, transactionHash: baselineHash }, winner: "baseline" });
  assert.deepEqual([stored["scout.flashsquad.eth"]["flashsquad.wins"], stored["scout.flashsquad.eth"][`flashsquad.winner:84532:${baselineHash}`]],
    ["1", "baseline"]);
  await recordSettlement({ ensClient, client, wallet, namespace, receipt: { ...settledReceipt, transactionHash: `0x${"c".repeat(64)}` }, winner: "agent" });
  assert.equal(stored["scout.flashsquad.eth"]["flashsquad.wins"], "2"); // any non-Sniper winner is credited to Scout
  await recordSettlement({ ensClient, client, wallet, namespace, receipt: { ...settledReceipt, transactionHash: `0x${"d".repeat(64)}` } });
  assert.equal(writes.at(-1), 13); // No winner known: totals and a per-hash marker.
  await assert.rejects(recordSettlement({ ensClient, client, wallet, namespace, receipt: settledReceipt }), /Settlement .* already recorded/);

  const unresolved = ens({ scout, risk, exec });
  await recordSettlement({ ...unresolved, client, namespace, receipt: settledReceipt, winner: "sniper" });
  assert.deepEqual(unresolved.writes, [13]);
  assert.equal(unresolved.stored["sniper.flashsquad.eth"], undefined);
});

test("a paid forward is recorded on the Sniper's name and totals accumulate per chain and token", async () => {
  const { ensClient, wallet, stored } = ens({ scout, risk, exec, sniper });
  const payout = { settlement: settlementHash, hash: forwardHash, token: usdc, amount: "5" };
  await recordPayout({ ensClient, wallet, namespace, chainId: 84532, payout });
  await recordPayout({ ensClient, wallet, namespace, chainId: 84532, payout: { ...payout, settlement: `0x${"c".repeat(64)}`, amount: "7" } });
  assert.equal(stored["sniper.flashsquad.eth"][`flashsquad.payout:84532:${settlementHash}`], forwardHash);
  assert.equal(stored["sniper.flashsquad.eth"][`flashsquad.received:84532:${usdc}`], "12");
  assert.equal(stored["scout.flashsquad.eth"][`flashsquad.forwarded:84532:${usdc}`], "12");
});

test("a trace verifies the winner and follows a Sniper payout to the exact transfer", async () => {
  const forward = (value, to = sniper, from = scout, at = { blockNumber: 10n, transactionIndex: 0 }) => ({ status: "success", ...at,
    logs: [encodeLog("Transfer", { from, to, value }, usdc)] });
  const setup = async (winner, receipts, paidScout) => {
    const { ensClient, wallet } = ens({ scout, risk, exec, sniper });
    await recordSettlement({ ensClient, client: chainClient({}), wallet, namespace, receipt: settledReceipt, winner });
    if (winner === "sniper") await recordPayout({ ensClient, wallet, namespace, chainId: 84532,
      payout: { settlement: settlementHash, hash: forwardHash, token: usdc, amount: "5" } });
    return traceSettlement({ ensClient, namespace, settlement: settlementHash,
      client: chainClient({ [settlementHash]: settledReceipt, ...receipts }, paidScout) });
  };
  const good = await setup("sniper", { [forwardHash]: forward(5n) });
  assert.deepEqual([good.winner, good.scoutPaid, good.payout, good.verified, good.eachAgent],
    ["sniper", true, { hash: forwardHash, verified: true }, true, 5n]);
  assert.equal(good.agents.sniper.address, sniper);
  assert.equal((await setup("sniper", { [forwardHash]: forward(4n) })).verified, false);
  assert.equal((await setup("sniper", { [forwardHash]: forward(5n, address("9")) })).verified, false);
  assert.equal((await setup("sniper", { [forwardHash]: forward(5n) }, address("9"))).verified, false);
  // The executor paid a Scout other than the ENS one: an exact forward from it still does not verify.
  const impostor = await setup("sniper", { [forwardHash]: forward(5n, sniper, address("9")) }, address("9"));
  assert.deepEqual([impostor.payout.verified, impostor.scoutPaid, impostor.verified], [true, false, false]);
  assert.equal((await setup("sniper", { [forwardHash]: { ...forward(5n), status: "reverted" } })).verified, false);
  // The forward must follow the settlement.
  assert.equal((await setup("sniper", { [forwardHash]: forward(5n, sniper, scout, { blockNumber: 8n, transactionIndex: 9 }) })).verified, false);
  assert.equal((await setup("sniper", { [forwardHash]: forward(5n, sniper, scout, { blockNumber: 9n, transactionIndex: 3 }) })).verified, false);
  assert.equal((await setup("sniper", { [forwardHash]: forward(5n, sniper, scout, { blockNumber: 9n, transactionIndex: 4 }) })).verified, true);
  // Exactly one transfer from Scout: an extra one alongside the exact amount does not verify.
  const extra = forward(5n);
  extra.logs.push(encodeLog("Transfer", { from: scout, to: sniper, value: 2n }, usdc));
  assert.equal((await setup("sniper", { [forwardHash]: extra })).verified, false);
  assert.equal((await setup("snpier", {})).verified, false); // an unknown winner name
  const baseline = await setup("baseline", {});
  assert.deepEqual([baseline.winner, baseline.verified, baseline.payout], ["baseline", true, undefined]);
  assert.equal((await setup(undefined, {})).verified, false); // no winner recorded
});

// An executor with a Sniper payee: the Sniper's share is paid inside the settlement.
const strategyId = `0x${"1".repeat(64)}`;
const paidSettlement = (paidTo = sniper, eventAmount = 5n, transferAmount = 5n, eventFrom = executor) => ({ ...settledReceipt, logs: [
  ...settledReceipt.logs,
  encodeLog("Transfer", { from: executor, to: paidTo, value: transferAmount }, usdc),
  encodeLog("SniperPaid", { strategyId, sniper, amount: eventAmount }, eventFrom),
] });

test("an executor that pays the Sniper requires sniper.<namespace> to resolve to its Sniper payee", async () => {
  const client = (payee) => ({ getCode: async () => sniperCode, readContract: async ({ functionName }) => functionName === "sniper" ? payee : [scout, risk, exec, treasury] });
  const directory = await verifyAgentIdentity({ ensClient: ens({ scout, risk, exec, sniper }).ensClient, client: client(sniper), executor, namespace });
  assert.equal(directory.sniper.address, sniper);
  await assert.rejects(verifyAgentIdentity({ ensClient: ens({ scout, risk, exec }).ensClient, client: client(sniper), executor, namespace }),
    /sniper\.flashsquad\.eth resolves to nothing, but the executor pays sniper/);
  await assert.rejects(verifyAgentIdentity({ ensClient: ens({ scout, risk, exec, sniper: address("9") }).ensClient, client: client(sniper), executor, namespace }),
    /but the executor pays sniper/);
  // Any other failure of sniper() is not mistaken for an older executor.
  const down = { getCode: async () => sniperCode, readContract: async ({ functionName }) => { if (functionName === "sniper") throw new Error("socket hang up"); return [scout, risk, exec, treasury]; } };
  await assert.rejects(verifyAgentIdentity({ ensClient: ens({ scout, risk, exec }).ensClient, client: down, executor, namespace }), /socket hang up/);
});

test("a settlement that paid the Sniper credits its earnings to the Sniper, not Scout", async () => {
  const { ensClient, wallet, stored, writes } = ens({ scout, risk, exec, sniper });
  await recordSettlement({ ensClient, client: chainClient({}), wallet, namespace, receipt: paidSettlement(), winner: "sniper" });
  assert.deepEqual(writes, [19]); // 16 track-record keys for four paid roles + winner record + Sniper's last win and count
  const earned = `flashsquad.earned:84532:${usdc}`;
  assert.deepEqual(["scout", "risk", "exec", "sniper"].map((role) => stored[`${role}.flashsquad.eth`][earned]), ["0", "5", "5", "5"]);
  assert.equal(stored["sniper.flashsquad.eth"]["flashsquad.wins"], "1");
  // A SniperPaid event from another contract is not the executor's.
  const other = ens({ scout, risk, exec, sniper });
  await recordSettlement({ ...other, client: chainClient({}), namespace, receipt: paidSettlement(sniper, 5n, 5n, address("9")), winner: "sniper" });
  assert.equal(other.stored["scout.flashsquad.eth"][earned], "5");
});

test("a trace verifies an on-chain Sniper payment from the settlement alone", async () => {
  const trace = async (receipt, winner = "sniper") => {
    const { ensClient, wallet } = ens({ scout, risk, exec, sniper });
    await recordSettlement({ ensClient, client: chainClient({}), wallet, namespace, receipt, winner });
    return traceSettlement({ ensClient, namespace, settlement: settlementHash, client: chainClient({ [settlementHash]: receipt }, scout, sniperCode) });
  };
  const good = await trace(paidSettlement());
  assert.deepEqual([good.verified, good.payout], [true, { hash: settlementHash, onchain: true, verified: true }]);
  assert.equal((await trace(paidSettlement(), "baseline")).verified, false); // the Sniper was paid, so it must be the winner
  assert.equal((await trace(paidSettlement(address("9")))).verified, false); // the tokens went elsewhere
  assert.equal((await trace(paidSettlement(sniper, 4n))).verified, false); // the event names another amount
  assert.equal((await trace(paidSettlement(sniper, 5n, 4n))).verified, false); // the transfer moved another amount
  assert.equal((await trace(paidSettlement(sniper, 5n, 5n, address("9")))).verified, false); // not the executor's event
});

test("on an executor with a Sniper payee, a Scout forward does not verify a Sniper win", async () => {
  const { ensClient, wallet } = ens({ scout, risk, exec, sniper });
  await recordSettlement({ ensClient, client: chainClient({}), wallet, namespace, receipt: settledReceipt, winner: "sniper" });
  await recordPayout({ ensClient, wallet, namespace, chainId: 84532, payout: { settlement: settlementHash, hash: forwardHash, token: usdc, amount: "5" } });
  const forward = { status: "success", blockNumber: 10n, transactionIndex: 0, logs: [encodeLog("Transfer", { from: scout, to: sniper, value: 5n }, usdc)] };
  const receipts = { [settlementHash]: settledReceipt, [forwardHash]: forward };
  const trace = (code) => traceSettlement({ ensClient, namespace, settlement: settlementHash, client: chainClient(receipts, scout, code) });
  assert.equal((await trace(olderCode)).verified, true); // the same records verify on an executor without a Sniper payee
  assert.deepEqual([(await trace(sniperCode)).verified, (await trace(sniperCode)).payout], [false, null]);
});
