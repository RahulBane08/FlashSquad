import { open } from "node:fs/promises";

const limit = 128 * 1024;
const lineLimit = 4096;
const messages = {
  scan: ["scout", "Market scan completed."],
  no_opportunity: ["scout", "Scan found no eligible position."],
  eligible: ["scout", "An eligible borrower was found."],
  model_proposed: ["sniper", "The model proposed an arbitrage route."],
  model_skipped: ["sniper", "No model route was used for this scan."],
  rejected: ["risk", "The candidate failed a risk check."],
  approved: ["risk", "The candidate passed risk review."],
  steward_proposed: ["steward", "The Steward proposed a config change (dry run)."],
  steward_held: ["steward", "The Steward's change is held for the operator."],
  steward_rejected: ["steward", "The chain rejected the Steward's change."],
  steward_allowed: ["steward", "The chain allowed the Steward's change."],
  risk_explained: ["risk", "Risk explained its decision."],
};
// Risk's one-sentence explanation (a Workers AI model): letters and plain punctuation only, never numbers or markup.
const riskSummary = /^[A-Za-z ,.;:'()-]{12,220}$/;
const allowedMarkets = new Set(["Morpho", "Aave v3"]);
const allowedKeys = new Set(["chainId", "market", "kind", "ts", "opportunity", "transaction", "capture", "summary"]);
const safeHash = /^0x[0-9a-f]{64}$/i;
const opportunityId = /^[0-9a-f]{32}$/;
const quote = /^-?\d{1,40}$/;
const healthFactor = /^\d{1,12}$/;
const symbol = /^[A-Za-z0-9.\-_ ]{1,16}$/;
const scanKinds = new Set(["scan", "eligible", "no_opportunity"]);
const captureKeys = ["healthFactorBps", "token", "baselineQuote", "combinedQuote", "route", "inference", "winner"];
const inferenceKeys = ["considered", "proposal", "reason"];

const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const hasKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function validSniperDetails({ considered, proposal, reason }) {
  return Array.isArray(considered) && considered.length >= 1 && considered.length <= 2
    && considered.every((entry) => hasKeys(entry, ["route", "quote", "selected"])
      && ["liquidation_only", "combined"].includes(entry.route) && matches(entry.quote, quote)
      && typeof entry.selected === "boolean")
    && new Set(considered.map((entry) => entry.route)).size === considered.length
    && considered.filter((entry) => entry.selected).length === 1
    && (proposal === null || (hasKeys(proposal, ["agent", "routeId", "sizeBps"]) && proposal.agent === "sniper"
      && ["sale-first", "alternative-first"].includes(proposal.routeId)
      && [5000, 20000, 40000].includes(proposal.sizeBps)))
    && typeof reason === "string" && reason.length >= 1 && reason.length <= 160
    && !/[^A-Za-z0-9 .,:+\-·()_%]/.test(reason);
}

function validCapture(value) {
  const legacy = hasKeys(value, captureKeys);
  if (!legacy && !hasKeys(value, [...captureKeys, ...inferenceKeys])) return false;
  const { healthFactorBps, token, baselineQuote, combinedQuote, route, inference, winner } = value;
  return matches(healthFactorBps, healthFactor)
    && matches(baselineQuote, quote) && (combinedQuote === null || matches(combinedQuote, quote))
    && hasKeys(token, ["symbol", "decimals"]) && matches(token.symbol, symbol)
    && Number.isInteger(token.decimals) && token.decimals >= 0 && token.decimals <= 36
    && hasKeys(route, ["mode", "routeId"])
    && ["LIQUIDATION_PLUS_ARB", "LIQUIDATION_ALONE"].includes(route.mode)
    && ["direct", "sale-first", "alternative-first"].includes(route.routeId)
    && hasKeys(inference, ["ran", "changedRoute", "source"])
    && typeof inference.ran === "boolean" && typeof inference.changedRoute === "boolean"
    && ["sniper", "scout", "rules"].includes(inference.source)
    && ["baseline", "scout", "sniper"].includes(winner)
    && (legacy || validSniperDetails(value));
}

function keepNewest(records, key, record) {
  const previous = records.get(key);
  if (!previous || record.ts > previous.ts) records.set(key, record);
}

const empty = () => ({ activity: [], last_scan: null, updated_at: null, captures: {} });

// The feed accepts explicitly exported telemetry. Worker stdout and signer material are outside this format.
export async function readTelemetry(path, now = Date.now()) {
  if (!path) return empty();
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const offset = Math.max(0, size - limit);
    const bytes = Buffer.alloc(size - offset);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
    if (offset) lines.shift();
    return parseTelemetry(lines, now);
  } finally {
    await file.close();
  }
}

const feedBytes = 1024 * 1024;
const feedLines = 6000;
// The cloud workers' feed (script/worker-feed.mjs): { version: 1, lines: [...] }, oldest first. Every line goes through
// the same strict rules as the local file; the request has a timeout and a size cap.
export async function fetchTelemetry(url, now = Date.now(), { fetchImpl = fetch, timeoutMs = 5_000 } = {}) {
  if (!url) return empty();
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" }, redirect: "error" });
  if (!response.ok) throw new Error(`Worker feed answered ${response.status}`);
  const text = await response.text();
  if (Buffer.byteLength(text) > feedBytes) throw new Error("Worker feed is too large");
  const body = JSON.parse(text);
  if (body?.version !== 1 || !Array.isArray(body.lines) || body.lines.length > feedLines
    || !body.lines.every((line) => typeof line === "string")) throw new Error("Worker feed has an unknown format");
  return parseTelemetry(body.lines, now);
}

// lines: oldest first, as in the file.
export function parseTelemetry(lines, now = Date.now()) {
  {
    const events = new Map();
    const capturesByOpportunity = new Map();
    let updatedAt = null;
    for (const line of lines.reverse()) {
      if (Buffer.byteLength(line) > lineLimit) continue;
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      if (item?.chainId !== 84532 || !allowedMarkets.has(item.market) || typeof item.kind !== "string"
        || !Object.keys(item).every((key) => allowedKeys.has(key))) continue;
      if (Object.hasOwn(item, "opportunity") && !matches(item.opportunity, opportunityId)) continue;
      if (Object.hasOwn(item, "transaction") && !matches(item.transaction, safeHash)) continue;
      const transaction = matches(item.transaction, safeHash) ? item.transaction.toLowerCase() : null;
      const isCapture = item.kind === "capture";
      if (isCapture) {
        if (!validCapture(item.capture) || (Object.hasOwn(item, "transaction") && !transaction)) continue;
      } else if (!Object.hasOwn(messages, item.kind) || Object.hasOwn(item, "capture")) continue;
      if (item.kind === "risk_explained" ? !item.opportunity || !matches(item.summary, riskSummary) : Object.hasOwn(item, "summary")) continue;
      const time = typeof item.ts === "string" && Date.parse(item.ts);
      // A capture describes a settlement that stays on the desk, so it keeps its detail at any age; activity is 24 h.
      if (!time || time > now + 5_000 || (!isCapture && time < now - 86_400_000)) continue;
      const ts = new Date(time).toISOString();
      if (!updatedAt || ts > updatedAt) updatedAt = ts;
      if (isCapture) {
        if (transaction) keepNewest(capturesByOpportunity, item.opportunity ?? transaction, { ...item, transaction, ts });
        continue;
      }
      const id = item.opportunity ? `${item.opportunity}/${item.kind}` : `${item.market}/${item.kind}/${ts}`;
      const [agent, message] = messages[item.kind];
      keepNewest(events, id, {
        ts, agent, kind: item.kind,
        message: item.kind === "risk_explained" ? `${item.market} · Risk (AI): ${item.summary}` : `${item.market} · ${message}`,
        transaction,
      });
    }
    const sorted = [...events.values()].sort((a, b) => b.ts.localeCompare(a.ts));
    const lastScan = sorted.find(({ kind }) => scanKinds.has(kind)) ?? null;
    // Scans arrive every few seconds: cap them, so found, approved and Steward events are not pushed out within minutes.
    const activity = [...sorted.filter(({ kind }) => scanKinds.has(kind)).slice(0, 10),
      ...sorted.filter(({ kind }) => !scanKinds.has(kind)).slice(0, 30)].sort((a, b) => b.ts.localeCompare(a.ts));
    const captures = new Map();
    for (const record of capturesByOpportunity.values()) keepNewest(captures, record.transaction, record);
    return { activity, last_scan: lastScan,
      updated_at: updatedAt, captures: Object.fromEntries(captures) };
  }
}
