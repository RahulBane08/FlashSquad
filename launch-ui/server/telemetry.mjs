import { open } from "node:fs/promises";

const limit = 128 * 1024;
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
const safeHash = /^0x[0-9a-f]{64}$/i;

// The feed accepts explicitly exported telemetry. Worker stdout and signer material are outside this format.
export async function readTelemetry(path, now = Date.now()) {
  if (!path) return { activity: [], last_scan: null, updated_at: null };
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const offset = Math.max(0, size - limit);
    const bytes = Buffer.alloc(size - offset);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
    if (offset) lines.shift();
    const activity = [];
    const seen = new Set();
    let lastScan = null;
    for (const line of lines.reverse()) {
      if (activity.length === 40) break;
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      if (!item || item.chainId !== 84532 || !allowedMarkets.has(item.market) || !Object.hasOwn(messages, item.kind)) continue;
      const time = typeof item.ts === "string" && Date.parse(item.ts);
      if (!time || time > now + 5_000 || time < now - 86_400_000) continue;
      const ts = new Date(time).toISOString();
      const id = `${item.market}/${item.kind}/${ts}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const [agent, message] = messages[item.kind];
      const event = {
        ts, agent, kind: item.kind,
        message: `${item.market} · ${message}`,
        transaction: typeof item.transaction === "string" && safeHash.test(item.transaction) ? item.transaction.toLowerCase() : null,
      };
      activity.push(event);
      if (["scan", "eligible", "no_opportunity"].includes(item.kind) && (!lastScan || ts > lastScan.ts)) lastScan = event;
    }
    activity.sort((a, b) => b.ts.localeCompare(a.ts));
    return { activity, last_scan: lastScan, updated_at: activity[0]?.ts ?? null };
  } finally {
    await file.close();
  }
}
