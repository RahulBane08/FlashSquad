import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, open, rename as renameFile, stat as statFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { sniperSizeBps } from "./swarm.mjs";

const markets = ["Morpho", "Aave v3"];
const kinds = ["scan", "no_opportunity", "eligible", "model_proposed", "model_skipped", "approved", "rejected", "capture", "risk_explained"];
const riskSummary = /^[A-Za-z ,.;:'()-]{12,220}$/;
const winners = ["baseline", "scout", "sniper"];
const decimalQuote = /^-?\d{1,40}$/;
const captureKeys = ["healthFactorBps", "token", "baselineQuote", "combinedQuote", "route", "inference", "winner"];
const inferenceKeys = ["considered", "proposal", "reason"];
const lineLimit = 4096;
const tailBytes = 512 * 1024;
const hasKeys = (value, keys) => value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

export function isCaptureToken(token) {
  return hasKeys(token, ["symbol", "decimals"])
    && typeof token.symbol === "string" && /^[A-Za-z0-9.\-_ ]{1,16}$/.test(token.symbol)
    && Number.isInteger(token.decimals) && token.decimals >= 0 && token.decimals <= 36;
}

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

// The event for a recovered settlement, or null when it is not final, this process did not finalize it, or its
// strategy's market is unknown. Both workers share the outbox and both reconcile its pending entry; only the one whose
// compare-and-set closed the row writes the event, so each settlement is written exactly once by whichever worker
// reached it first (an owner-only rule lost the event whenever the other worker got there first, seen live).
export function recoveredEvent({ id, outcome, marketOf }) {
  if (outcome?.status !== "SETTLED" && outcome?.status !== "REJECTED") return null;
  if (outcome.finalized !== true) return null;
  const parsed = parseOutboxId(id);
  if (!parsed) return null;
  const market = marketOf(parsed.strategyId);
  if (!market) return null;
  return { chainId: parsed.chainId, market, kind: outcome.status === "SETTLED" ? "approved" : "rejected",
    opportunity: safeOpportunityId({ ...parsed, market }), transaction: outcome.hash };
}

function quoteAmount(value, decimals) {
  const scale = 10n ** BigInt(decimals);
  const cents = ((value < 0n ? -value : value) * 100n + scale / 2n) / scale;
  return `${value < 0n ? "-" : ""}${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}

function selectionReason(baseline, combined, selectedCombined, token) {
  const amount = (value) => quoteAmount(value, token.decimals);
  const base = amount(baseline);
  if (combined == null) return `Liquidation alone was the only quote at ${base} ${token.symbol}`;
  const alternative = amount(combined);
  if (!selectedCombined) return `The arbitrage leg added nothing: liquidation alone ${base} vs ${alternative} combined`;
  const margin = amount(combined - baseline);
  const difference = margin === "0.00" ? "less than 0.01" : margin;
  const comparison = `Liquidation + arbitrage ${alternative} beat liquidation alone ${base}`;
  const reason = `${comparison} by ${difference} ${token.symbol}`;
  return reason.length <= 160 ? reason : `${comparison} ${token.symbol}`;
}

export function buildCapture({ healthFactorBps, token, best, hints, candidates, proposal }) {
  const selectedCombined = best.mode === "LIQUIDATION_PLUS_ARB";
  const baseline = best.expectedNet - best.addedNet;
  const combined = selectedCombined ? best.expectedNet : best.alternativeNet ?? null;
  const baselineQuote = String(baseline);
  const combinedQuote = combined === null ? null : String(combined);
  return {
    healthFactorBps: String(healthFactorBps),
    token,
    baselineQuote,
    combinedQuote,
    route: { mode: best.mode, routeId: best.trade.routeId },
    inference: {
      ran: hints.length > 0 || candidates.some((candidate) => candidate.agent !== "baseline"),
      changedRoute: best.agent !== "baseline",
      source: best.agent === "baseline" ? "rules" : best.agent,
    },
    winner: best.agent,
    considered: [
      { route: "liquidation_only", quote: baselineQuote, selected: !selectedCombined },
      ...(combinedQuote === null ? [] : [{ route: "combined", quote: combinedQuote, selected: selectedCombined }]),
    ],
    proposal: proposal ? { agent: "sniper", routeId: proposal.routeId, sizeBps: proposal.sizeBps } : null,
    reason: selectionReason(baseline, combined, selectedCombined, token),
  };
}

export function telemetryEvent(fields) {
  const { chainId, market, kind, opportunity, transaction, capture, summary, now } = fields;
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
  if (kind === "capture") {
    assert.ok(opportunity !== undefined, "Capture requires an opportunity ID");
    assert.ok(Object.keys(fields).every((key) =>
      ["chainId", "market", "kind", "opportunity", "transaction", "capture", "now"].includes(key)), "Invalid capture event fields");
    const legacy = hasKeys(capture, captureKeys);
    assert.ok(legacy || hasKeys(capture, [...captureKeys, ...inferenceKeys]), "Invalid capture fields");
    const { healthFactorBps, token, baselineQuote, combinedQuote, route, inference, winner } = capture;
    assert.match(healthFactorBps, /^\d+$/, "Invalid capture health factor");
    assert.ok(isCaptureToken(token), "Invalid capture token");
    assert.match(baselineQuote, decimalQuote, "Invalid capture baseline quote");
    if (combinedQuote !== null) assert.match(combinedQuote, decimalQuote, "Invalid capture combined quote");
    assert.ok(hasKeys(route, ["mode", "routeId"])
      && ["LIQUIDATION_ALONE", "LIQUIDATION_PLUS_ARB"].includes(route.mode)
      && ["direct", "sale-first", "alternative-first"].includes(route.routeId), "Invalid capture route");
    assert.ok(hasKeys(inference, ["ran", "changedRoute", "source"])
      && typeof inference.ran === "boolean" && typeof inference.changedRoute === "boolean"
      && ["sniper", "scout", "rules"].includes(inference.source), "Invalid capture inference");
    assert.ok(winners.includes(winner), "Invalid capture winner");
    if (!legacy) {
      const { considered, proposal, reason } = capture;
      assert.ok(Array.isArray(considered) && considered.length >= 1 && considered.length <= 2
        && considered.every((entry) => hasKeys(entry, ["route", "quote", "selected"])
          && ["liquidation_only", "combined"].includes(entry.route)
          && typeof entry.quote === "string" && decimalQuote.test(entry.quote)
          && typeof entry.selected === "boolean")
        && new Set(considered.map((entry) => entry.route)).size === considered.length
        && considered.filter((entry) => entry.selected).length === 1, "Invalid considered quotes");
      assert.ok(proposal === null || (hasKeys(proposal, ["agent", "routeId", "sizeBps"]) && proposal.agent === "sniper"
        && ["sale-first", "alternative-first"].includes(proposal.routeId)
        && sniperSizeBps.includes(proposal.sizeBps)), "Invalid sniper proposal");
      assert.ok(typeof reason === "string" && reason.length >= 1 && reason.length <= 160
        && !/[^A-Za-z0-9 .,:+\-·()_%]/.test(reason), "Invalid selection reason");
    }
    event.capture = capture;
  } else {
    assert.ok(!("capture" in fields), "Capture data requires the capture kind");
  }
  if (kind === "risk_explained") {
    assert.ok(opportunity !== undefined && typeof summary === "string" && riskSummary.test(summary), "Invalid Risk explanation");
    event.summary = summary;
  } else {
    assert.ok(!("summary" in fields), "A summary requires the risk_explained kind");
  }
  return event;
}

export function findLatestCapture(text, opportunity) {
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    try {
      const event = JSON.parse(lines[index]);
      if (event?.kind === "capture" && event.opportunity === opportunity) return event;
    } catch {}
  }
  return null;
}

async function readFeedTail(path, limit) {
  let file;
  try {
    file = await open(path, "r");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, limit));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

export function createTelemetry({
  path = process.env.FLASHSQUAD_TELEMETRY ?? `${homedir()}/.flashsquad/telemetry.ndjson`,
  maxBytes = 1_048_576, append = appendFile, stat = statFile, rename = renameFile,
} = {}) {
  let queue = Promise.resolve();
  let directoryReady = false;
  async function write(line) {
    const bytes = Buffer.byteLength(line);
    if (bytes >= lineLimit) return;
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
    if (current.size + bytes > maxBytes) {
      try {
        // Both workers share the file: if the other already rotated it, the inode changed and this one must not
        // rename the fresh file over the archive.
        const again = await stat(path);
        if (again.ino === current.ino) await rename(path, `${path}.1`);
      } catch {}
    }
    await append(path, line, { mode: 0o600 });
  }
  return {
    emit(fields) {
      try {
        const line = `${JSON.stringify(telemetryEvent(fields))}\n`;
        queue = queue.then(() => write(line)).catch(() => {});
      } catch {}
    },
    settleCapture(fields) {
      try {
        const { opportunity, transaction, readTail = readFeedTail } = fields;
        if (!opportunity || !transaction) return;
        queue = queue.then(async () => {
          const latest = findLatestCapture(await readTail(path, tailBytes), opportunity)
            ?? findLatestCapture(await readTail(`${path}.1`, tailBytes), opportunity);
          if (!latest || latest.transaction !== undefined) return;
          const { ts, ...event } = latest;
          await write(`${JSON.stringify(telemetryEvent({ ...event, transaction }))}\n`);
        }).catch(() => {});
      } catch {}
    },
    flush: () => queue,
  };
}
