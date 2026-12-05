import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keccak256, TransactionNotFoundError, TransactionReceiptNotFoundError } from "viem";
import { openSubmissionOutbox, reconcileSubmission } from "../script/submission-outbox.mjs";

const proposal = {
  id: "position:log-1", scope: "84532:executor", raw: "0x1234", deadline: 120n,
  day: "2026-12-05", gasCap: 10_000_000_000_000_000n, dailyLimit: 15_000_000_000_000_000n,
};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "flashsquad-outbox-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "outbox.sqlite");
}

test("journals before broadcast and restarts with the exact signed bytes", async (t) => {
  const filename = fixture(t);
  const initial = openSubmissionOutbox(filename);
  const queued = initial.enqueue(proposal);
  assert.equal(queued.hash, keccak256(proposal.raw));
  initial.close();

  const outbox = openSubmissionOutbox(filename);
  t.after(() => outbox.close());
  const entry = outbox.pending(proposal.scope);
  assert.deepEqual({ ...entry }, queued);
  const calls = [];
  let receipt;
  const client = {
    async getTransactionReceipt({ hash }) {
      if (!receipt) throw new TransactionReceiptNotFoundError({ hash });
      return receipt;
    },
    async getTransaction({ hash }) { throw new TransactionNotFoundError({ hash }); },
    async sendRawTransaction({ serializedTransaction }) {
      calls.push(serializedTransaction);
      if (calls.length === 1) throw new Error("RPC dropped the response");
      return keccak256(serializedTransaction);
    },
  };
  const recover = (blockTimestamp, confirmed) => reconcileSubmission({
    client, outbox, entry, blockTimestamp, verify: () => false, confirmed,
  });
  await assert.rejects(recover(119n), /RPC dropped the response/);
  assert.equal((await recover(120n)).status, "EXPIRED_PENDING");
  assert.equal(outbox.pending(proposal.scope).hash, queued.hash);
  assert.equal((await recover(119n)).status, "PENDING");
  assert.deepEqual(calls, [proposal.raw, proposal.raw]);

  receipt = { status: "success" };
  assert.equal((await recover(121n, async () => false)).status, "CONFIRMING");
  assert.equal(outbox.pending(proposal.scope).hash, queued.hash);
  assert.equal((await recover(121n)).status, "REJECTED");
  assert.equal(outbox.pending(proposal.scope), undefined);
  assert.equal(outbox.get(proposal.id).raw, null);
});

test("a second process cannot reserve a second pending nonce or exceed the gas budget", (t) => {
  const filename = fixture(t);
  const first = openSubmissionOutbox(filename);
  const second = openSubmissionOutbox(filename);
  t.after(() => { first.close(); second.close(); });
  const queued = first.enqueue(proposal);
  const other = { ...proposal, id: "position:log-2", raw: "0x5678", gasCap: 1n };
  assert.equal(second.enqueue(other), null);
  first.finish(queued.hash, "SETTLED");
  assert.equal(second.enqueue({ ...other, gasCap: proposal.gasCap }), null);
  assert.equal(second.enqueue({ ...proposal, raw: "0x9012", gasCap: 1n }), null);
  assert.equal(second.enqueue(other).status, "PENDING");
});
