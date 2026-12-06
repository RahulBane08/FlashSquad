import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { agentList, createBaseSource, createEnsReader, executor, firstBlock } from "./base-source.mjs";
import { createPreferenceReader } from "./payment-preference.mjs";
import { createDeskCache } from "./index-cache.mjs";
import { readTelemetry } from "./telemetry.mjs";

const port = Number(process.env.FLASHSQUAD_UI_PORT ?? 4319);
const host = process.env.FLASHSQUAD_UI_HOST ?? "127.0.0.1";
const startBlock = BigInt(process.env.FLASHSQUAD_UI_FIRST_BLOCK ?? firstBlock);
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const index = createDeskCache({
  source: createBaseSource(process.env.FLASHSQUAD_UI_RPC ?? "https://base-sepolia-rpc.publicnode.com"),
  firstBlock: startBlock, ensReader: createEnsReader(process.env.FLASHSQUAD_UI_ENS_RPC),
  preferenceReader: createPreferenceReader(process.env.FLASHSQUAD_UI_ENS_RPC), agentNames: Object.fromEntries(agentList.map((agent) => [agent.id, agent.ens])),
  indexId: `v3:84532:${executor}:${startBlock}`,
  statePath: process.env.FLASHSQUAD_UI_INDEX ?? fileURLToPath(new URL("../state/base-sepolia-v3.json", import.meta.url)),
  telemetryReader: () => readTelemetry(process.env.FLASHSQUAD_UI_TELEMETRY),
});

const json = (value) => {
  const body = JSON.stringify(value);
  return { body, etag: '"' + createHash("sha256").update(body).digest("base64url") + '"' };
};
let snapshot;
let byCapture;
let consecutiveFailures = 0;
function publish() {
  const view = index.snapshot();
  const { chain } = view.sources;
  consecutiveFailures = ["stale", "unavailable"].includes(chain) ? Math.min(2, consecutiveFailures + 1) : 0;
  snapshot = json(view);
  byCapture = new Map(view.captures.map((capture) => [capture.id, json(capture)]));
}
publish();

let timer;
let stopping = false;
async function tick() {
  try {
    await index.refresh();
    publish();
  } catch {
    console.warn("Could not publish the desk snapshot. Serving the previous response.");
  } finally {
    if (!stopping) timer = setTimeout(tick, 15_000 * 2 ** consecutiveFailures);
  }
}

const staticDirs = ["/img/"];
const rootFiles = new Set(["/index.html", "/app.css", "/app.js", "/favicon.svg"]);
const types = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg", ".svg": "image/svg+xml",
};
const security = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};
const server = createServer(async (request, response) => {
  const send = (status, headers, body) => {
    response.writeHead(status, { ...security, ...headers });
    response.end(request.method === "HEAD" ? undefined : body);
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    send(405, { Allow: "GET, HEAD" }, "Method not allowed");
    return;
  }
  let pathname;
  try {
    ({ pathname } = new URL(request.url, "http://localhost"));
  } catch {
    send(400, {}, "Invalid URL");
    return;
  }
  const item = pathname === "/api/desk" ? snapshot
    : pathname.startsWith("/api/captures/") ? byCapture.get(pathname.slice("/api/captures/".length)) : null;
  if (item) {
    const headers = { ETag: item.etag, "Cache-Control": "private, no-cache", "Content-Type": types[".json"] };
    if (request.headers["if-none-match"] === item.etag) send(304, headers);
    else send(200, headers, item.body);
    return;
  }
  const route = pathname === "/" ? "/index.html" : pathname;
  const target = resolve(dist, "." + route);
  if ((!rootFiles.has(route) && !staticDirs.some((prefix) => route.startsWith(prefix))) ||
      !target.startsWith(resolve(dist) + sep) || !types[extname(target)]) {
    send(404, {}, "Not found");
    return;
  }
  try {
    const data = await readFile(target);
    send(200, { "Content-Type": types[extname(target)], "Cache-Control": route.startsWith("/img/") ? "public, max-age=3600" : "no-cache" }, data);
  } catch {
    send(404, {}, "Not found");
  }
});
server.listen(port, host, () => {
  console.log(`FlashSquad live desk at http://${host}:${port}`);
  void tick();
});
function stop() {
  stopping = true;
  clearTimeout(timer);
  server.close();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
