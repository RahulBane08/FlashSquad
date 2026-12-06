import { basename, dirname, join } from "node:path";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { buildDeskSnapshot } from "./desk-data.mjs";
import { emptyHolds, holdActivity } from "./steward-holds.mjs";

const chunk = 1_500n;
const defaultChunkBudget = 4;
const balanceInterval = 90_000;
const telemetryFreshMs = 300_000;
const emptyTelemetry = { activity: [], last_scan: null, updated_at: null };
const key = (log) => `84532-${log.transactionHash}-${log.logIndex}`;

// chunkBudget: block ranges scanned per refresh. A long-running server refreshes every 15 s and keeps the default; a
// serverless instance may start hours behind its bundled index, so it scans more per refresh to catch up.
export function createDeskCache({ source, firstBlock, statePath, seedPath, indexId, telemetryReader, now = Date.now, report = console.warn,
  chunkBudget = defaultChunkBudget, ensReader = null, ensBudget = 4, ensRetryMs = 60_000, preferenceReader = null, agentNames = {}, preferenceRefreshMs = 600_000, holdReader = null, holdRefreshMs = 30_000 }) {
  const ensChecked = new Map();
  const preferenceChecked = new Map();
  let preferences = {};
  let holds = emptyHolds();
  let holdsChecked = -Infinity;
  let records = new Map();
  let cursor = firstBlock;
  let anchor = null;
  let balances = {};
  let telemetry = emptyTelemetry;
  let lastChainUpdate = null;
  let lastBalancesUpdate = null;
  let balanceTokens = "";
  let lastError = false;
  let balanceError = false;
  let telemetryError = false;
  let caughtUp = false;
  let inflight;

  async function initialize() {
    if (!statePath) return;
    try {
      // seedPath: a read-only index bundled with a deployment, used until statePath holds a newer one.
      const saved = JSON.parse(await readFile(statePath, "utf8").catch((error) => {
        if (error.code === "ENOENT" && seedPath) return readFile(seedPath, "utf8");
        throw error;
      }));
      if (saved.index !== indexId || BigInt(saved.cursor) <= firstBlock || !Array.isArray(saved.records) ||
        !/^0x[0-9a-f]{64}$/i.test(saved.anchor ?? "")) return;
      records = new Map(saved.records.map((record) => [record.id, record]));
      cursor = BigInt(saved.cursor);
      anchor = saved.anchor;
      lastChainUpdate = saved.updatedAt;
      balances = saved.balances ?? {};
      lastBalancesUpdate = saved.balancesUpdatedAt ?? null;
      balanceTokens = saved.balanceTokens ?? "";
      preferences = saved.preferences ?? {};
      holds = saved.holds ?? emptyHolds();
    } catch (error) {
      if (error.code !== "ENOENT") report("The saved index was unavailable. Rebuilding from Base Sepolia.");
    }
  }

  async function persist() {
    if (!statePath) return;
    try {
      await mkdir(dirname(statePath), { recursive: true });
      const temporaryPath = join(dirname(statePath), `.${basename(statePath)}.${process.pid}.tmp`);
      await writeFile(temporaryPath, JSON.stringify({
        index: indexId, cursor: String(cursor), anchor, updatedAt: lastChainUpdate, balances, balancesUpdatedAt: lastBalancesUpdate, balanceTokens, preferences, holds, records: [...records.values()],
      }), { mode: 0o600 });
      await rename(temporaryPath, statePath);
    } catch {
      report("Could not save the desk index. The in-memory feed is still available.");
    }
  }

  async function indexSafeBlocks() {
    const { number: safe, hash: safeHash } = await source.safeBlock();
    let changed = false;
    const previous = cursor - 1n;
    const canonical = !anchor || previous > safe ? null
      : previous === safe ? safeHash : await source.blockHash(previous);
    if (anchor && canonical !== anchor) {
      // A safe head can still rewind or change. Replay from the configured checkpoint.
      records = new Map();
      cursor = firstBlock;
      anchor = null;
      lastChainUpdate = null;
      lastBalancesUpdate = null;
      balances = {};
      changed = true;
    }
    for (let batch = 0; cursor <= safe && batch < chunkBudget; batch++) {
      const to = cursor + chunk - 1n < safe ? cursor + chunk - 1n : safe;
      const logs = await source.settlements(cursor, to);
      // Hydrate sequentially so a burst of settlements cannot fan out arbitrarily.
      const hydrated = [];
      for (const log of new Map(logs.map((log) => [key(log), log])).values()) {
        if (!records.has(key(log))) {
          const record = await source.capture(log);
          if (record.id !== key(log)) throw new Error("Receipt identity mismatch");
          hydrated.push(record);
        }
      }
      const canonicalHash = to === safe ? safeHash : await source.blockHash(to);
      for (const record of hydrated) records.set(record.id, record);
      cursor = to + 1n;
      anchor = canonicalHash;
      changed = true;
    }
    caughtUp = cursor > safe;
    lastChainUpdate = now();
    const addresses = [...new Set([...records.values()].map((record) => record.loan.address))].sort();
    const tokenKey = addresses.join(",");
    if (lastBalancesUpdate !== null && now() - lastBalancesUpdate < balanceInterval && tokenKey === balanceTokens) {
      if (changed) await persist();
      return;
    }
    try {
      const verified = await source.balances(addresses, safe);
      balances = verified;
      balanceTokens = tokenKey;
      lastBalancesUpdate = now();
      balanceError = false;
      changed = true;
    } catch {
      balanceError = true;
      report("Wallet balances unavailable. Keeping the previous safe snapshot.");
    }
    if (changed) await persist();
  }

  // Fills in each settlement's ENS track record, a few per refresh. A record not yet written is retried later.
  async function readEns() {
    if (!ensReader) return;
    const pending = [...records.values()].filter((record) => !record.ens && now() - (ensChecked.get(record.id) ?? -Infinity) >= ensRetryMs)
      .sort((a, b) => Number(b.block) - Number(a.block)).slice(0, ensBudget);
    let changed = false;
    for (const record of pending) {
      ensChecked.set(record.id, now());
      try {
        const found = await ensReader(record.hash);
        if (found) { records.set(record.id, { ...record, ens: found }); changed = true; }
      } catch {
        report("ENS track record unavailable. Retrying later.");
        break;
      }
    }
    if (changed) await persist();
  }

  // Each agent's ENSIP-31 payment preference. A read that fails or finds nothing leaves the previous value; it is retried later.
  async function readPreferences() {
    if (!preferenceReader) return;
    let changed = false;
    for (const [id, name] of Object.entries(agentNames)) {
      if (now() - (preferenceChecked.get(id) ?? -Infinity) < (preferences[id]?.length ? preferenceRefreshMs : ensRetryMs)) continue;
      preferenceChecked.set(id, now());
      try {
        const entries = await preferenceReader(name);
        if (entries.length && JSON.stringify(entries) !== JSON.stringify(preferences[id])) { preferences = { ...preferences, [id]: entries }; changed = true; }
      } catch { /* shown as nothing */ }
    }
    if (changed) await persist();
  }

  // The Steward's on-chain holds. A failed read leaves the previous rows (or none) and never fails the refresh.
  // Detached from the refresh: a slow or hung hold read never delays the chain scan or the worker data.
  let holdsInflight = false;
  async function readHolds() {
    if (!holdReader || holdsInflight || now() - holdsChecked < holdRefreshMs) return;
    holdsChecked = now();
    holdsInflight = true;
    try {
      const next = await holdReader(holds);
      if (JSON.stringify(next) !== JSON.stringify(holds)) { holds = next; await persist(); }
    } catch { /* shown as nothing */ } finally { holdsInflight = false; }
  }

  const initialized = initialize();
  return {
    refresh() {
      if (!inflight) {
        inflight = initialized.then(async () => {
          const [chain, worker] = await Promise.allSettled([
            indexSafeBlocks().then(readEns).then(readPreferences).then(() => { readHolds(); }), Promise.resolve().then(telemetryReader ?? (() => emptyTelemetry)),
          ]);
          lastError = chain.status === "rejected";
          telemetryError = worker.status === "rejected";
          if (lastError && !telemetryError) {
            const name = chain.reason?.name;
            const category = typeof name === "string" && /^[A-Za-z]{1,50}$/.test(name) ? ` (${name})` : "";
            report(`Base Sepolia refresh failed${category}. Keeping the previous safe snapshot.`);
          } else if (lastError) report("Chain and telemetry refresh failed. Keeping the previous snapshots.");
          if (!telemetryError) telemetry = worker.value;
        }).finally(() => { inflight = undefined; });
      }
      return inflight;
    },
    snapshot() {
      const workerTime = telemetry.updated_at ? Date.parse(telemetry.updated_at) : null;
      const status = {
        chain: lastError ? (lastChainUpdate === null ? "unavailable" : "stale")
          : lastChainUpdate === null ? "loading" : caughtUp ? "current" : "catching_up",
        chain_updated_at: lastChainUpdate === null ? null : new Date(lastChainUpdate).toISOString(),
        indexed_from: String(firstBlock),
        indexed_to: cursor > firstBlock ? String(cursor - 1n) : null,
        balances: balanceError || lastError ? (lastBalancesUpdate === null ? "unavailable" : "stale")
          : lastBalancesUpdate === null ? "loading" : "current",
        balances_updated_at: lastBalancesUpdate === null ? null : new Date(lastBalancesUpdate).toISOString(),
        worker: workerTime === null ? "unavailable" : telemetryError || now() - workerTime > telemetryFreshMs ? "stale" : "current",
        worker_updated_at: telemetry.updated_at,
      };
      return buildDeskSnapshot(records.values(), balances, telemetry, status, preferences, holdActivity(holds));
    },
  };
}
