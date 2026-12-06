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
};
const allowedMarkets = new Set(["Morpho", "Aave v3"]);
const allowedKeys = new Set(["chainId", "market", "kind", "ts", "opportunity", "transaction", "capture"]);
const safeHash = /^0x[0-9a-f]{64}$/i;
const opportunityId = /^[0-9a-f]{32}$/;
const quote = /^-?\d{1,40}$/;
const healthFactor = /^\d{1,12}$/;
const symbol = /^[A-Za-z0-9.\-_ ]{1,16}$/;
const scanKinds = new Set(["scan", "eligible", "no_opportunity"]);

const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const hasKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function validCapture(value) {
  if (!hasKeys(value, ["healthFactorBps", "token", "baselineQuote", "combinedQuote", "route", "inference", "winner"])) return false;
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
    && ["baseline", "scout", "sniper"].includes(winner);
}

function keepNewest(records, key, record) {
  const previous = records.get(key);
  if (!previous || record.ts > previous.ts) records.set(key, record);
}

// The feed accepts explicitly exported telemetry. Worker stdout and signer material are outside this format.
export async function readTelemetry(path, now = Date.now()) {
  if (!path) return { activity: [], last_scan: null, updated_at: null, captures: {} };
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const offset = Math.max(0, size - limit);
    const bytes = Buffer.alloc(size - offset);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
    if (offset) lines.shift();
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
      const time = typeof item.ts === "string" && Date.parse(item.ts);
      if (!time || time > now + 5_000 || time < now - 86_400_000) continue;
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
        message: `${item.market} · ${message}`,
        transaction,
      });
    }
    const sorted = [...events.values()].sort((a, b) => b.ts.localeCompare(a.ts));
    const lastScan = sorted.find(({ kind }) => scanKinds.has(kind)) ?? null;
    const activity = sorted.slice(0, 40);
    const captures = new Map();
    for (const record of capturesByOpportunity.values()) keepNewest(captures, record.transaction, record);
    return { activity, last_scan: lastScan,
      updated_at: updatedAt, captures: Object.fromEntries(captures) };
  } finally {
    await file.close();
  }
}
