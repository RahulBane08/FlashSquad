// Worker feed for the public desk: serves GET /api/worker with the workers' recent telemetry lines plus one capture
// line per settlement, kept in a capture store that outlives the telemetry file's 1 MB rotation. The desk re-validates
// every line with its own strict rules (launch-ui/server/telemetry.mjs), so this server only selects lines; it never
// widens what the desk accepts. Only the telemetry and Steward files are read: worker stdout and keys are never served.
// Usage: node script/worker-feed.mjs   (PORT, FLASHSQUAD_TELEMETRY, FLASHSQUAD_CAPTURES, FLASHSQUAD_STEWARD_LOG)
import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname } from "node:path";

const base = `${homedir()}/.flashsquad`;
const telemetryPath = process.env.FLASHSQUAD_TELEMETRY ?? `${base}/telemetry.ndjson`;
const capturePath = process.env.FLASHSQUAD_CAPTURES ?? `${base}/captures.ndjson`;
const seedPath = process.env.FLASHSQUAD_CAPTURE_SEED ?? null;
const port = Number(process.env.PORT ?? 10000);
const tailBytes = 128 * 1024;
const lineLimit = 4096;
const maxCaptures = 500;
const hash = /^0x[0-9a-fA-F]{64}$/;

export async function readTail(path, limit = tailBytes) {
  let file;
  try { file = await open(path, "r"); } catch (error) { if (error?.code === "ENOENT") return []; throw error; }
  try {
    const { size } = await file.stat();
    const length = Math.min(size, limit);
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await file.read(bytes, 0, length, size - length);
    const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
    if (size > length) lines.shift(); // the first line may be cut
    return lines.filter((line) => line && Buffer.byteLength(line) <= lineLimit);
  } finally {
    await file.close();
  }
}

// A capture line with a settlement transaction, keyed by that transaction; anything else returns null.
export function captureKey(line) {
  let item;
  try { item = JSON.parse(line); } catch { return null; }
  return item?.kind === "capture" && typeof item.transaction === "string" && hash.test(item.transaction)
    ? item.transaction.toLowerCase() : null;
}

export function createCaptureStore({ path = capturePath, seed = seedPath, limit = maxCaptures } = {}) {
  const lines = new Map();
  const add = (line) => {
    const key = captureKey(line);
    if (!key || lines.get(key) === line) return false;
    lines.delete(key);
    lines.set(key, line);
    while (lines.size > limit) lines.delete(lines.keys().next().value);
    return true;
  };
  return {
    async load() {
      for (const file of [seed, path]) {
        if (!file) continue;
        try { for (const line of (await readFile(file, "utf8")).split("\n")) if (line.length <= lineLimit) add(line); } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      }
    },
    // Takes the capture lines from recent telemetry and appends the new ones to the store file.
    async ingest(recent) {
      const fresh = recent.filter(add);
      if (fresh.length) {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await appendFile(path, fresh.map((line) => `${line}\n`).join(""), { mode: 0o600 });
      }
      return fresh.length;
    },
    lines: () => [...lines.values()],
  };
}

// The Steward's history (steward.ndjson) as strict feed lines: a fixed kind per final outcome and the tx hash, nothing
// else. The model's free text (reason, requests, errors) never reaches the desk.
// HELD_ONCHAIN is a Bloxchain time-lock request waiting for the operator: shown as held, with its request transaction.
const stewardKinds = { REJECTED: "steward_rejected", ALLOWED: "steward_allowed", HELD_LOCALLY: "steward_held", HELD_ONCHAIN: "steward_held" };
export function stewardLine(line) {
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  if (typeof entry?.ts !== "string" || Number.isNaN(Date.parse(entry.ts))) return null;
  const kind = stewardKinds[entry.outcome] ?? (entry.mode === "dry-run" && entry.simulated ? "steward_proposed" : null);
  if (!kind) return null;
  const transaction = typeof entry.hash === "string" && hash.test(entry.hash) ? entry.hash.toLowerCase() : undefined;
  return JSON.stringify({ chainId: 84532, market: "Morpho", kind, ts: new Date(Date.parse(entry.ts)).toISOString(),
    ...(transaction && (kind !== "steward_held" || entry.outcome === "HELD_ONCHAIN") ? { transaction } : {}) });
}

export async function buildFeed(store, { telemetry = telemetryPath,
  steward = process.env.FLASHSQUAD_STEWARD_LOG ?? `${base}/steward.ndjson` } = {}) {
  const recent = [...await readTail(`${telemetry}.1`, tailBytes / 2), ...await readTail(telemetry)];
  await store.ingest(recent);
  const stewardLines = steward ? (await readTail(steward, 32 * 1024)).map(stewardLine).filter(Boolean) : [];
  // Captures first (oldest to newest), then the recent stream; the desk keeps the newest record per key.
  return { version: 1, lines: [...store.lines(), ...stewardLines, ...recent.filter((line) => !captureKey(line))] };
}

async function main() {
  const store = createCaptureStore();
  await store.load();
  let cached = null;
  let cachedAt = 0;
  const feed = async () => {
    if (!cached || Date.now() - cachedAt > 10_000) {
      cached = JSON.stringify(await buildFeed(store));
      cachedAt = Date.now();
    }
    return cached;
  };
  // Keep the capture store current even when nobody reads the feed.
  setInterval(() => { feed().catch((error) => console.error(`feed refresh failed: ${error?.code ?? error?.name}`)); }, 15_000).unref();
  const headers = { "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" };
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://localhost").pathname;
    if (request.method !== "GET" && request.method !== "HEAD") return response.writeHead(405, { ...headers, Allow: "GET, HEAD" }).end();
    try {
      if (path === "/healthz") return response.writeHead(200, { ...headers, "Content-Type": "text/plain" }).end("ok");
      if (path === "/api/worker") {
        const body = await feed();
        return response.writeHead(200, { ...headers, "Content-Type": "application/json; charset=utf-8" })
          .end(request.method === "HEAD" ? undefined : body);
      }
      response.writeHead(404, headers).end("Not found");
    } catch (error) {
      console.error(`feed request failed: ${error?.code ?? error?.name}`);
      response.writeHead(503, headers).end("Unavailable");
    }
  });
  server.listen(port, "0.0.0.0", () => console.log(JSON.stringify({ event: "FEED_LISTENING", port })));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close(() => process.exit(0)));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
