import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keccak256, TransactionNotFoundError, TransactionReceiptNotFoundError } from "viem";
import { claimTtlMs, openSubmissionOutbox, reconcileSubmission } from "../script/submission-outbox.mjs";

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
  assert.deepEqual(await recover(121n), { status: "REJECTED", hash: queued.hash, finalized: true });
  assert.equal(outbox.pending(proposal.scope), undefined);
  // Reconciling the same entry again (the other worker, later) reports the outcome but did not finalize it.
  assert.deepEqual(await recover(121n), { status: "REJECTED", hash: queued.hash, finalized: false });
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
  // Compare-and-set: the first process to close the entry is told so; the second is not.
  assert.equal(first.finish(queued.hash, "SETTLED"), true);
  assert.equal(second.finish(queued.hash, "SETTLED"), false);
  assert.equal(second.enqueue({ ...other, gasCap: proposal.gasCap }), null);
  assert.equal(second.enqueue({ ...proposal, raw: "0x9012", gasCap: 1n }), null);
  assert.equal(second.enqueue(other).status, "PENDING");
});

test("one position is submitted once across strategies, and old outbox files gain the claim column", async (t) => {
  const filename = fixture(t);
  const { DatabaseSync } = await import("node:sqlite");
  const legacy = new DatabaseSync(filename);
  legacy.exec(`CREATE TABLE settlements (id TEXT PRIMARY KEY, scope TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, raw TEXT,
    deadline TEXT NOT NULL, day TEXT NOT NULL, gasCap INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING')`);
  legacy.prepare("INSERT INTO settlements(id, scope, hash, raw, deadline, day, gasCap, status) VALUES (?, ?, ?, NULL, '1', ?, 1, 'SETTLED')")
    .run("legacy", "84532:executor", keccak256("0x99"), proposal.day);
  legacy.close();
  chmodSync(filename, 0o600);
  const outbox = openSubmissionOutbox(filename);
  t.after(() => outbox.close());
  assert.equal(outbox.get("legacy").status, "SETTLED");
  const opportunity = "pool|loan/collateral|borrower|0xlog:1";
  assert.equal(outbox.claimed(opportunity), false);
  assert.equal(outbox.enqueue({ ...proposal, opportunity, claim: "worker-a" }), null); // not claimed yet
  assert.ok(outbox.claim(opportunity, "worker-a"));
  assert.ok(outbox.enqueue({ ...proposal, opportunity, claim: "worker-a" }));
  assert.equal(outbox.claimed(opportunity), true);
  assert.equal(outbox.claimed("pool|loan/collateral|borrower|0xlog:2"), false);
  // Another strategy (another id and signer) quoting the same position is not journaled.
  assert.equal(outbox.enqueue({ ...proposal, id: "strategy-b:position", scope: "84532:other", raw: "0x5678", opportunity,
    claim: "worker-b" }), null);
  assert.equal(outbox.get("strategy-b:position"), undefined);
});

test("a position is claimed before Risk signs, released when nothing is journaled, and a stale claim lapses", async (t) => {
  const outbox = openSubmissionOutbox(fixture(t));
  t.after(() => outbox.close());
  const position = "pool|market|borrower|0xlog:1";
  const now = 1_000_000;
  assert.equal(outbox.claim(position, "strategy-a", now), true);
  assert.equal(outbox.claim(position, "strategy-a", now + 1), true); // the holder may renew
  assert.equal(outbox.claimed(position, now + 1), true);
  assert.equal(outbox.claim(position, "strategy-b", now + 1), false); // a second strategy cannot sign it
  outbox.release(position, "strategy-b"); // only the holder can release
  assert.equal(outbox.claim(position, "strategy-b", now + 2), false);
  outbox.release(position, "strategy-a");
  assert.equal(outbox.claimed(position, now + 2), false);
  assert.equal(outbox.claim(position, "strategy-b", now + 2), true);
  // A crashed holder's claim lapses after claimTtlMs.
  assert.equal(outbox.claim(position, "strategy-a", now + 2 + claimTtlMs - 1), false);
  assert.equal(outbox.claimed(position, now + 2 + claimTtlMs), false);
  assert.equal(outbox.claim(position, "strategy-a", now + 2 + claimTtlMs), true);
  // A holder whose claim lapsed and was taken over cannot journal.
  assert.equal(outbox.claim(position, "strategy-b", now + 2 + 2 * claimTtlMs), true);
  assert.equal(outbox.enqueue({ ...proposal, id: "strategy-a", opportunity: position, claim: "strategy-a" }), null);
  assert.equal(outbox.get("strategy-a"), undefined);
  // Once the holder journals, the position is closed to every strategy, even after the claim would have lapsed.
  assert.ok(outbox.enqueue({ ...proposal, id: "strategy-b", opportunity: position, claim: "strategy-b" }));
  assert.equal(outbox.claimed(position, now + 10 * claimTtlMs), true);
  assert.equal(outbox.claimed(position, now + 10 * claimTtlMs), true);
  assert.equal(outbox.claim(position, "strategy-b", now + 10 * claimTtlMs), false);
  assert.equal(outbox.claim(position, "strategy-a", now + 10 * claimTtlMs), false);
});
