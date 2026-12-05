import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { keccak256, TransactionNotFoundError, TransactionReceiptNotFoundError } from "viem";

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
  // One submission per position (lender + market + borrower + state), across strategies and agents.
  if (!db.prepare("PRAGMA table_info(settlements)").all().some(({ name }) => name === "opportunity")) {
    db.exec("ALTER TABLE settlements ADD COLUMN opportunity TEXT");
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS one_submission_per_opportunity ON settlements(opportunity) WHERE opportunity IS NOT NULL");
  const get = db.prepare("SELECT id, scope, hash, raw, deadline, status FROM settlements WHERE id = ?");
  const pending = db.prepare("SELECT id, scope, hash, raw, deadline, status FROM settlements WHERE scope = ? AND status = 'PENDING'");
  const insert = db.prepare(
    "INSERT OR IGNORE INTO settlements(id, scope, hash, raw, deadline, day, gasCap, opportunity) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const claimed = db.prepare("SELECT 1 FROM settlements WHERE opportunity = ?");
  const reserved = db.prepare("SELECT COALESCE(SUM(gasCap), 0) AS total FROM settlements WHERE scope = ? AND day = ?");
  reserved.setReadBigInts(true);
  const finish = db.prepare("UPDATE settlements SET status = ?, raw = NULL WHERE hash = ? AND status = 'PENDING'");
  return {
    get: (id) => get.get(id),
    pending: (scope) => pending.get(scope),
    claimed: (opportunity) => Boolean(claimed.get(opportunity)),
    enqueue: ({ id, scope, raw, deadline, day, gasCap, dailyLimit, opportunity = null }) => {
      const hash = keccak256(raw);
      db.exec("BEGIN IMMEDIATE");
      try {
        const available = dailyLimit - reserved.get(scope, day).total;
        const accepted = gasCap > 0n && gasCap <= available
          && insert.run(id, scope, hash, raw, String(deadline), day, gasCap, opportunity).changes === 1;
        db.exec("COMMIT");
        return accepted ? { id, scope, raw, hash, deadline: String(deadline), status: "PENDING" } : null;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    finish: (hash, status) => {
      assert.ok(status === "SETTLED" || status === "REJECTED");
      finish.run(status, hash);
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
    outbox.finish(entry.hash, status);
    return { status, hash: entry.hash };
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
