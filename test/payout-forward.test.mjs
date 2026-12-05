import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, erc20Abi, keccak256, parseAbi, parseTransaction,
  TransactionNotFoundError, TransactionReceiptNotFoundError } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { forwardPayout, runPayouts } from "../script/payout-forward.mjs";
import { openSubmissionOutbox } from "../script/submission-outbox.mjs";

// Anvil's first public test key: never funded on a real network.
const account = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const address = (digit) => `0x${digit.repeat(40)}`;
const [executor, token, sniper, risk, exec, treasury] = ["e", "7", "5", "2", "3", "4"].map(address);
const settledAbi = parseAbi([
  "event PlanSettled(bytes32 indexed strategyId,uint64 version,address indexed borrower,uint256 principal,uint256 debt,uint256 donation,uint256 netSurplus,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)",
]);
const log = (abi, eventName, args, at) => {
  const event = abi.find((item) => item.name === eventName);
  const data = event.inputs.filter((input) => !input.indexed);
  return { address: at, topics: encodeEventTopics({ abi, eventName, args }), data: encodeAbiParameters(data, data.map((input) => args[input.name])) };
};
const eachAgent = 1_234n;
const proposal = { scope: "84532:executor", deadline: 120n, day: "2026-12-05", gasCap: 1n, dailyLimit: 100n };

function setup(t, { winner = "sniper", settle = "SETTLED" } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "flashsquad-payout-"));
  const file = join(directory, "outbox.sqlite");
  const handles = [];
  const open = () => { const outbox = openSubmissionOutbox(file); handles.push(outbox); return outbox; };
  t.after(() => { for (const outbox of handles) outbox.close(); rmSync(directory, { recursive: true, force: true }); });
  const outbox = open();
  outbox.claim("position", "worker");
  const entry = outbox.enqueue({ ...proposal, id: "settlement", raw: "0xabcd", opportunity: "position", claim: "worker", winner });
  if (settle) outbox.finish(entry.hash, settle);
  const chain = { sent: [], mempool: new Set(), receipts: new Map(), nonce: { pending: 5, latest: 5 }, balance: 10_000n,
    fees: { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }, failSend: false, signatures: 0 };
  chain.receipts.set(entry.hash, { status: "success", blockNumber: 9n, logs: [log(settledAbi, "PlanSettled", {
    strategyId: "0x" + "1".repeat(64), version: 1n, borrower: address("b"), principal: 1n, debt: 1n, donation: 0n, netSurplus: 1n,
    costReserve: 0n, eachAgent, treasuryPayout: 0n }, executor)] });
  const client = {
    getTransactionReceipt: async ({ hash }) => {
      const receipt = chain.receipts.get(hash);
      if (!receipt) throw new TransactionReceiptNotFoundError({ hash });
      return receipt;
    },
    getTransaction: async ({ hash }) => {
      if (!chain.mempool.has(hash)) throw new TransactionNotFoundError({ hash });
      return { hash };
    },
    sendRawTransaction: async ({ serializedTransaction }) => {
      chain.sent.push(serializedTransaction);
      if (chain.failSend) throw new Error("connection reset");
      const hash = keccak256(serializedTransaction);
      chain.mempool.add(hash);
      return hash;
    },
    getTransactionCount: async ({ address: owner, blockTag }) => { assert.equal(owner, account.address); return chain.nonce[blockTag]; },
    readContract: async ({ functionName }) => ({ strategy: { loan: token }, recipients: [account.address, risk, exec, treasury],
      balanceOf: chain.balance })[functionName],
    estimateFeesPerGas: async () => chain.fees,
  };
  const mine = (hash, transfer = { from: account.address, to: sniper, value: eachAgent }) => {
    chain.mempool.delete(hash);
    chain.nonce.latest++;
    chain.receipts.set(hash, { status: "success", logs: [log(erc20Abi, "Transfer", transfer, token)] });
  };
  const signer = { ...account, signTransaction: (tx) => { chain.signatures++; return account.signTransaction(tx); } };
  const run = async (box = outbox) => {
    const reports = [];
    await runPayouts({ client, outbox: box, report: (value) => reports.push(value), recipients: { sniper }, account: signer,
      chainId: 84532, feeCap: 50n });
    return reports;
  };
  return { outbox, open, chain, client, mine, run, settlement: entry.hash, signer };
}

test("a Sniper win is forwarded once, and every retry rebroadcasts the same signed bytes", async (t) => {
  const { outbox, chain, mine, run, settlement } = setup(t);
  const [sent] = await run();
  assert.equal(sent.status, "PAYOUT_SENT");
  const tx = parseTransaction(chain.sent[0]);
  assert.deepEqual([tx.to, tx.nonce, tx.chainId, tx.maxFeePerGas], [token, 5, 84532, 50n]);
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: tx.data }).args, [sniper, eachAgent]);
  assert.equal((await run())[0].status, "PAYOUT_PENDING"); // still in the mempool: nothing sent
  assert.equal(chain.sent.length, 1);
  chain.mempool.clear(); // dropped by the node
  assert.equal((await run())[0].status, "PAYOUT_PENDING");
  assert.deepEqual(chain.sent, [chain.sent[0], chain.sent[0]]);
  mine(sent.hash);
  assert.equal((await run())[0].status, "PAYOUT_PAID");
  assert.deepEqual(await run(), []);
  assert.equal(chain.signatures, 1);
  const row = outbox.payoutOf(settlement);
  assert.deepEqual([row.status, row.agent, row.recipient, row.amount, row.hash, row.raw], ["PAID", "sniper", sniper, "1234", sent.hash, null]);
});

test("a restart after signing resends the journaled bytes instead of signing again", async (t) => {
  const { open, chain, run } = setup(t);
  chain.failSend = true;
  const [failed] = await run();
  assert.equal(failed.status, "PAYOUT_FAILED_STEP");
  chain.failSend = false;
  const restarted = open();
  assert.equal((await run(restarted))[0].status, "PAYOUT_PENDING");
  assert.equal(chain.sent.length, 2);
  assert.equal(chain.sent[1], chain.sent[0]);
  assert.equal(chain.signatures, 1);
});

test("when two processes race for one payout, only one signature is journaled and broadcast", async (t) => {
  const { outbox, open, chain, client, signer } = setup(t);
  const other = open();
  const [rowA] = outbox.payoutsDue();
  const [rowB] = other.payoutsDue();
  const forward = (box, row) => forwardPayout({ client, outbox: box, row, recipients: { sniper }, account: signer, chainId: 84532, feeCap: 50n });
  assert.equal((await forward(outbox, rowA)).status, "PAYOUT_SENT");
  assert.equal((await forward(other, rowB)).status, "PAYOUT_TAKEN");
  assert.equal(chain.sent.length, 1);
});

test("a baseline or Scout win forwards nothing, and a rejected settlement never pays", async (t) => {
  for (const winner of ["baseline", "scout"]) {
    const { outbox, chain, run, settlement } = setup(t, { winner });
    assert.equal((await run())[0].status, "PAYOUT_NONE");
    assert.deepEqual([chain.sent.length, chain.signatures, outbox.payoutOf(settlement).status], [0, 0, "NONE"]);
    assert.deepEqual(await run(), []);
  }
  const pending = setup(t, { settle: null }); // not final yet
  assert.deepEqual(await pending.run(), []);
  assert.equal(pending.outbox.payoutOf(pending.settlement).status, "AWAITING");
  const { outbox, chain, run, settlement } = setup(t, { settle: "REJECTED" });
  assert.deepEqual(await run(), []);
  assert.deepEqual([chain.signatures, outbox.payoutOf(settlement).status], [0, "VOID"]);
});

test("a forward whose nonce another transaction used is left for an operator, never re-signed", async (t) => {
  const { chain, run } = setup(t);
  await run();
  chain.mempool.clear();
  chain.nonce.latest = 6;
  chain.nonce.pending = 6;
  assert.equal((await run())[0].status, "PAYOUT_STUCK");
  assert.deepEqual(await run(), []);
  assert.deepEqual([chain.signatures, chain.sent.length], [1, 1]);
});

test("a forward waits for Scout's in-flight transaction and for enough balance, and checks the transfer", async (t) => {
  const { chain, run, mine } = setup(t);
  chain.nonce.pending = 6;
  assert.equal((await run())[0].status, "PAYOUT_WAIT");
  chain.nonce.pending = 5;
  chain.balance = eachAgent - 1n;
  assert.equal((await run())[0].status, "PAYOUT_FUNDS_SHORT");
  chain.balance = eachAgent;
  chain.fees.maxFeePerGas = 51n;
  assert.equal((await run())[0].status, "FEE_CAP");
  chain.fees.maxFeePerGas = 10n;
  const [sent] = await run();
  assert.equal(chain.signatures, 1);
  mine(sent.hash, { from: account.address, to: sniper, value: eachAgent - 1n });
  assert.equal((await run())[0].status, "PAYOUT_FAILED");
});

test("only the executor's Scout wallet may forward, and never to itself", async (t) => {
  const { client, outbox, run } = setup(t);
  const readContract = client.readContract;
  client.readContract = async (call) => (call.functionName === "recipients" ? [address("9"), risk, exec, treasury] : readContract(call));
  const [wrongKey] = await run();
  assert.equal(wrongKey.status, "PAYOUT_FAILED_STEP");
  assert.match(wrongKey.error, /not the executor's Scout wallet/);
  client.readContract = readContract;
  const [self] = await forwardPayoutTo(outbox, client, account.address);
  assert.match(self.error, /is the Scout wallet/);
});

async function forwardPayoutTo(outbox, client, recipient) {
  const reports = [];
  await runPayouts({ client, outbox, report: (value) => reports.push(value), recipients: { sniper: recipient }, account, chainId: 84532, feeCap: 50n });
  return reports;
}
