import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { keccak256, TransactionNotFoundError, TransactionReceiptNotFoundError } from "viem";

// A claim taken before Risk signs lapses after this long, so a worker that crashed mid-claim does not block a position.
export const claimTtlMs = 10 * 60_000;

export function openSubmissionOutbox(filename) {
  // The file contains signed testnet transactions. Reject symlinks and shared permissions before opening it.
  const fd = openSync(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd);
    assert.ok(info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0,
      "Use an owner-only outbox file");
  } finally {
    closeSync(fd);
  }
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS settlements (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      hash TEXT NOT NULL UNIQUE,
      raw TEXT,
      deadline TEXT NOT NULL,
      day TEXT NOT NULL,
      gasCap INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING'
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_pending_per_signer ON settlements(scope) WHERE status = 'PENDING';
  `);
  // One submission per position (lender + market + borrower + state), across strategies and agents that share
  // this file. The migration runs in a write transaction so two workers opening an old file cannot both add the column.
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("PRAGMA table_info(settlements)").all().some(({ name }) => name === "opportunity")) {
      db.exec("ALTER TABLE settlements ADD COLUMN opportunity TEXT");
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS one_submission_per_opportunity ON settlements(opportunity) WHERE opportunity IS NOT NULL;
      CREATE TABLE IF NOT EXISTS claims (opportunity TEXT PRIMARY KEY, id TEXT NOT NULL, at INTEGER NOT NULL);
      -- The winning agent of each settlement, and the forward of its share once the settlement is final.
      -- status: AWAITING -> SIGNED -> PAID | FAILED | STUCK, or AWAITING -> NONE (nothing to forward) | VOID (rejected).
      -- payer and recipient are fixed by the worker that journaled the settlement; one payer nonce is used once.
      CREATE TABLE IF NOT EXISTS payouts (
        settlement TEXT PRIMARY KEY, agent TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'AWAITING',
        payer TEXT, recipient TEXT, token TEXT, amount TEXT, nonce INTEGER, hash TEXT UNIQUE, raw TEXT
      );
    `);
    if (!db.prepare("PRAGMA table_info(payouts)").all().some(({ name }) => name === "payer")) {
      db.exec("ALTER TABLE payouts ADD COLUMN payer TEXT");
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS one_payout_per_nonce ON payouts(payer, nonce) WHERE nonce IS NOT NULL");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  const get = db.prepare("SELECT id, scope, hash, raw, deadline, status FROM settlements WHERE id = ?");
  const pending = db.prepare("SELECT id, scope, hash, raw, deadline, status FROM settlements WHERE scope = ? AND status = 'PENDING'");
  const insert = db.prepare(
    "INSERT OR IGNORE INTO settlements(id, scope, hash, raw, deadline, day, gasCap, opportunity) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const submitted = db.prepare("SELECT 1 FROM settlements WHERE opportunity = ?");
  const claimOf = db.prepare("SELECT id, at FROM claims WHERE opportunity = ?");
  const takeClaim = db.prepare("INSERT INTO claims(opportunity, id, at) VALUES (?, ?, ?) ON CONFLICT(opportunity) DO UPDATE SET id = excluded.id, at = excluded.at");
  const dropClaim = db.prepare("DELETE FROM claims WHERE opportunity = ? AND id = ?");
  const live = (claim, now) => claim && now - claim.at < claimTtlMs;
  const reserved = db.prepare("SELECT COALESCE(SUM(gasCap), 0) AS total FROM settlements WHERE scope = ? AND day = ?");
  reserved.setReadBigInts(true);
  const finish = db.prepare("UPDATE settlements SET status = ?, raw = NULL WHERE hash = ? AND status = 'PENDING'");
  const expectPayout = db.prepare("INSERT OR IGNORE INTO payouts(settlement, agent, status, payer, recipient) VALUES (?, ?, ?, ?, ?)");
  const voidPayout = db.prepare("UPDATE payouts SET status = 'VOID' WHERE settlement = ? AND status = 'AWAITING'");
  const payoutsDue = db.prepare(`SELECT p.* FROM payouts p JOIN settlements s ON s.hash = p.settlement
    WHERE s.status = 'SETTLED' AND p.status IN ('AWAITING', 'SIGNED') AND p.payer = ? ORDER BY s.rowid`);
  const payoutOf = db.prepare("SELECT * FROM payouts WHERE settlement = ?");
  const signPayout = db.prepare(`UPDATE payouts SET status = 'SIGNED', token = ?, amount = ?, nonce = ?, hash = ?, raw = ?
    WHERE settlement = ? AND status = 'AWAITING'`);
  const closePayout = db.prepare("UPDATE payouts SET status = ?, raw = NULL WHERE settlement = ? AND status = ?");
  return {
    get: (id) => get.get(id),
    pending: (scope) => pending.get(scope),
    // True when the position was journaled, or another worker holds a live claim on it.
    claimed: (opportunity, now = Date.now()) => Boolean(submitted.get(opportunity)) || Boolean(live(claimOf.get(opportunity), now)),
    // Taken before Risk signs. Returns false if the position was journaled or another id holds a live claim.
    claim: (opportunity, id, now = Date.now()) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const held = claimOf.get(opportunity);
        const free = !submitted.get(opportunity) && (!live(held, now) || held.id === id);
        if (free) takeClaim.run(opportunity, id, now);
        db.exec("COMMIT");
        return free;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    release: (opportunity, id) => { dropClaim.run(opportunity, id); },
    // With a position, only the worker that currently holds its claim may journal it.
    // payout: { payer, recipient } of the winner's share when this worker forwards it, or null.
    enqueue: ({ id, scope, raw, deadline, day, gasCap, dailyLimit, opportunity = null, claim = null, winner = null, payout = null }) => {
      const hash = keccak256(raw);
      db.exec("BEGIN IMMEDIATE");
      try {
        const available = dailyLimit - reserved.get(scope, day).total;
        const holder = opportunity && claimOf.get(opportunity);
        const accepted = gasCap > 0n && gasCap <= available && (!opportunity || (holder && holder.id === claim))
          && insert.run(id, scope, hash, raw, String(deadline), day, gasCap, opportunity).changes === 1;
        if (accepted && opportunity) dropClaim.run(opportunity, claim);
        // The winner is journaled with the settlement, so a forward can never lose track of whom it pays.
        if (accepted && winner) {
          const forward = payout?.payer && payout?.recipient;
          expectPayout.run(hash, winner, forward ? "AWAITING" : "NONE", forward ? payout.payer : null, forward ? payout.recipient : null);
        }
        db.exec("COMMIT");
        return accepted ? { id, scope, raw, hash, deadline: String(deadline), status: "PENDING" } : null;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    // Compare-and-set: true only for the one process whose update moved the row out of PENDING.
    finish: (hash, status) => {
      assert.ok(status === "SETTLED" || status === "REJECTED");
      const finalized = finish.run(status, hash).changes === 1;
      if (status === "REJECTED") voidPayout.run(hash);
      return finalized;
    },
    payoutsDue: (payer) => payoutsDue.all(payer),
    payoutOf: (settlement) => payoutOf.get(settlement),
    // Compare-and-set: only one process can move a payout from AWAITING to SIGNED, and the signed bytes are kept.
    // A nonce another payout of the same payer already holds is refused too.
    signPayout: (settlement, { token, amount, nonce, hash, raw }) => {
      try {
        return signPayout.run(token, String(amount), nonce, hash, raw, settlement).changes === 1;
      } catch (error) {
        if (error?.code === "ERR_SQLITE_ERROR" && /UNIQUE constraint failed/.test(error.message)) return false;
        throw error;
      }
    },
    closePayout: (settlement, status, from) => {
      assert.ok((from === "AWAITING" && status === "NONE") || (from === "SIGNED" && ["PAID", "FAILED", "STUCK"].includes(status)));
      return closePayout.run(status, settlement, from).changes === 1;
    },
    close: () => db.close(),
  };
}

async function present(action, Missing) {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof Missing)) throw error;
    return null;
  }
}

export async function reconcileSubmission({ client, outbox, entry, blockTimestamp, verify, confirmed = () => true }) {
  const receipt = await present(
    () => client.getTransactionReceipt({ hash: entry.hash }), TransactionReceiptNotFoundError,
  );
  if (receipt) {
    if (!await confirmed(receipt)) return { status: "CONFIRMING", hash: entry.hash };
    // A governed transaction can return a successful outer receipt with a failed inner call.
    const status = receipt.status === "success" && verify(receipt) ? "SETTLED" : "REJECTED";
    // Both workers share the outbox and may reconcile the same entry; `finalized` marks the one that closed it.
    const finalized = outbox.finish(entry.hash, status);
    return { status, hash: entry.hash, finalized };
  }
  const submitted = await present(() => client.getTransaction({ hash: entry.hash }), TransactionNotFoundError);
  if (submitted) return { status: "PENDING", hash: entry.hash };
  if (blockTimestamp >= BigInt(entry.deadline)) return { status: "EXPIRED_PENDING", hash: entry.hash };
  assert.equal(keccak256(entry.raw), entry.hash, "Stored transaction hash differs from the signed bytes");
  try {
    const sent = await client.sendRawTransaction({ serializedTransaction: entry.raw });
    assert.equal(sent, entry.hash, "RPC returned an unexpected transaction hash");
  } catch (error) {
    // Check an ambiguous reply. Leave the raw transaction in the outbox on any unresolved failure.
    if (!await present(() => client.getTransaction({ hash: entry.hash }), TransactionNotFoundError)) throw error;
  }
  return { status: "PENDING", hash: entry.hash };
}
