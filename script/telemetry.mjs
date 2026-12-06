import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, rename as renameFile, stat as statFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";

const markets = ["Morpho", "Aave v3"];
const kinds = ["scan", "no_opportunity", "eligible", "model_proposed", "model_skipped", "approved", "rejected"];

export function opportunityId({ chainId, market, strategyId, borrower, anchor }) {
  assert.ok(chainId && market && strategyId && borrower && anchor != null && anchor !== "", "Missing opportunity input");
  const key = `${chainId}|${market}|${strategyId.toLowerCase()}|${borrower.toLowerCase()}|${String(anchor)}`;
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 32);
}

// Outbox IDs are `${chainId}:${executor}:${strategyId}:${borrower}:${txHash}:${logIndex}`; the anchor is the event that last
// changed the position, so it stays the same until the position changes.
export function parseOutboxId(id) {
  if (typeof id !== "string") return null;
  const parts = id.split(":");
  if (parts.length !== 6) return null;
  const [chain, executor, strategyId, borrower, anchorHash, logIndex] = parts;
  if (!/^\d+$/.test(chain) || !/^0x[0-9a-f]{40}$/i.test(executor) || !/^0x[0-9a-f]{64}$/i.test(strategyId)
    || !/^0x[0-9a-f]{40}$/i.test(borrower) || !/^0x[0-9a-f]{64}$/i.test(anchorHash) || !/^\d+$/.test(logIndex)) return null;
  const chainId = Number(chain);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return null;
  return { chainId, executor, strategyId, borrower, anchor: `${anchorHash}:${logIndex}` };
}

// Never throws: a telemetry ID that cannot be built is left out of the event.
export function safeOpportunityId(fields) {
  try {
    return opportunityId(fields);
  } catch {
    return undefined;
  }
}

// strategyId -> market for every strategy that shares the outbox, so a worker that recovers another worker's settlement
// labels it with that strategy's market. Unknown strategies get no settlement event rather than a wrong one.
export function strategyMarkets({ strategyId, market, configured = {} }) {
  const table = new Map();
  for (const [id, name] of Object.entries(configured ?? {})) {
    assert.match(id, /^0x[0-9a-fA-F]{64}$/, "Invalid telemetry strategy ID");
    assert.ok(markets.includes(name), "Invalid telemetry market");
    table.set(id.toLowerCase(), name);
  }
  assert.ok(!table.has(strategyId.toLowerCase()) || table.get(strategyId.toLowerCase()) === market,
    "Telemetry market for this worker's strategy disagrees with its config");
  table.set(strategyId.toLowerCase(), market);
  return (id) => table.get(String(id).toLowerCase());
}

// The event for a recovered settlement, or null when it is not final or its strategy's market is unknown.
export function recoveredEvent({ id, outcome, marketOf }) {
  if (outcome?.status !== "SETTLED" && outcome?.status !== "REJECTED") return null;
  const parsed = parseOutboxId(id);
  const market = parsed && marketOf(parsed.strategyId);
  if (!market) return null;
  return { chainId: parsed.chainId, market, kind: outcome.status === "SETTLED" ? "approved" : "rejected",
    opportunity: safeOpportunityId({ ...parsed, market }), transaction: outcome.hash };
}

export function telemetryEvent({ chainId, market, kind, opportunity, transaction, now }) {
  assert.ok(Number.isInteger(chainId) && chainId > 0, "Invalid chain ID");
  assert.ok(markets.includes(market), "Invalid market");
  assert.ok(kinds.includes(kind), "Invalid event kind");
  const event = { chainId, market, kind, ts: (now ?? new Date()).toISOString() };
  if (opportunity !== undefined) {
    assert.match(opportunity, /^[0-9a-f]{32}$/, "Invalid opportunity ID");
    event.opportunity = opportunity;
  }
  if (transaction !== undefined) {
    assert.match(transaction, /^0x[0-9a-fA-F]{64}$/, "Invalid transaction hash");
    event.transaction = transaction;
  }
  return event;
}

export function createTelemetry({
  path = process.env.FLASHSQUAD_TELEMETRY ?? `${homedir()}/.flashsquad/telemetry.ndjson`,
  maxBytes = 1_048_576, append = appendFile, stat = statFile, rename = renameFile,
} = {}) {
  let queue = Promise.resolve();
  let directoryReady = false;
  return {
    emit(fields) {
      try {
        const line = `${JSON.stringify(telemetryEvent(fields))}\n`;
        queue = queue.then(async () => {
          if (!directoryReady) {
            await mkdir(dirname(path), { recursive: true, mode: 0o700 });
            directoryReady = true;
          }
          let current = { size: 0, ino: null };
          try {
            current = await stat(path);
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
          }
          if (current.size + Buffer.byteLength(line) > maxBytes) {
            try {
              // Both workers share the file: if the other already rotated it, the inode changed and this one must not
              // rename the fresh file over the archive.
              const again = await stat(path);
              if (again.ino === current.ino) await rename(path, `${path}.1`);
            } catch {}
          }
          await append(path, line, { mode: 0o600 });
        }).catch(() => {});
      } catch {}
    },
    flush: () => queue,
  };
}
