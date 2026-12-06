import { createHash } from "node:crypto";

// The desk on a serverless platform: no background loop, so each request may start one refresh, at most every
// refreshMs, and waits for it at most waitMs before serving the newest snapshot it has. A slow refresh keeps running
// for the next request; the CDN shares each response for refreshMs.
export function createServerlessDesk({ cache, now = Date.now, refreshMs = 15_000, waitMs = 8_000, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  let lastStart = -Infinity;
  let running = null;
  const json = (value) => {
    const body = JSON.stringify(value);
    return { body, etag: '"' + createHash("sha256").update(body).digest("base64url") + '"' };
  };
  async function current() {
    if (!running && now() - lastStart >= refreshMs) {
      lastStart = now();
      running = cache.refresh().catch(() => {}).finally(() => { running = null; });
    }
    if (running) await Promise.race([running, wait(waitMs)]);
    return cache.snapshot();
  }
  return {
    async desk() { return json(await current()); },
    async capture(id) {
      const found = (await current()).captures.find((capture) => capture.id === id);
      return found ? json(found) : null;
    },
  };
}

export const security = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

// Sends one cached JSON item the way serve.mjs does, with a shared CDN cache of 15 s instead of a private one.
export function sendItem(request, response, item) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { ...security, Allow: "GET, HEAD" }).end("Method not allowed");
    return;
  }
  if (!item) {
    response.writeHead(404, { ...security, "Cache-Control": "public, s-maxage=15" }).end("Not found");
    return;
  }
  const headers = { ...security, ETag: item.etag, "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=0, s-maxage=15, stale-while-revalidate=60" };
  if (request.headers["if-none-match"] === item.etag) response.writeHead(304, headers).end();
  else response.writeHead(200, headers).end(request.method === "HEAD" ? undefined : item.body);
}
