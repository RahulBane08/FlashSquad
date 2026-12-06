import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeskCache } from "../server/index-cache.mjs";
import { createServerlessDesk, sendItem } from "../server/serverless-desk.mjs";

const hex = (v) => "0x" + Number(v).toString(16).padStart(64, "0");
const first = 100n;
const log = (block) => ({ transactionHash: hex(Number(block)), logIndex: 0, blockNumber: block });
const ts = "2026-12-05T20:00:00.000Z";
function source(state) {
  return {
    async safeBlock() { state.headers++; return { number: state.safe, hash: hex(Number(state.safe)) }; },
    async blockHash(b) { return hex(Number(b)); },
    async settlements(from, to) { state.scans++; return state.logs.filter((l) => from <= l.blockNumber && l.blockNumber <= to); },
    async capture(l) {
      return { id: `84532-${l.transactionHash}-${l.logIndex}`, hash: l.transactionHash, block: String(l.blockNumber),
        borrower: "0x0000000000000000000000000000000000000001", timestamp: ts, protocol: "Morpho",
        loan: { address: "0x0000000000000000000000000000000000000011", decimals: 6, symbol: "USDC" }, collateral: { symbol: "WETH" },
        executionGasWei: "100", winner: "scout", swaps: 1,
        amounts: { debt: "10000000", donation: "800000", eachAgent: "50000", treasuryPayout: "50000", netSurplus: "1000000", costReserve: "100000" } };
    },
    async balances() { return {}; },
  };
}
async function folder(t) { const d = await mkdtemp(join(tmpdir(), "fs-desk-")); t.after(() => rm(d, { recursive: true, force: true })); return d; }

test("a fresh instance starts from the bundled index and scans only newer blocks", async (t) => {
  const d = await folder(t);
  const state = { safe: first + 10n, headers: 0, scans: 0, logs: [log(first + 2n)] };
  const seed = join(d, "seed.json");
  const builder = createDeskCache({ source: source(state), firstBlock: first, statePath: seed, indexId: "id", report: () => {} });
  await builder.refresh();
  assert.equal(builder.snapshot().captures.length, 1);

  // The seeded settlement is gone from the "chain" now: only an instance that really read the seed can still show it.
  state.logs = [log(first + 20n)]; state.safe = first + 30n; state.scans = 0;
  const cache = createDeskCache({ source: source(state), firstBlock: first, seedPath: seed, statePath: join(d, "tmp", "live.json"), indexId: "id", report: () => {} });
  await cache.refresh();
  const view = cache.snapshot();
  assert.equal(view.captures.length, 2);
  assert.equal(view.sources.indexed_to, String(first + 30n));
  assert.equal(state.scans, 1); // one range: first+11 .. first+30, not a rescan from first
  assert.equal(JSON.parse(await readFile(seed, "utf8")).cursor, String(first + 11n)); // the bundle is never written
});

test("a seed for another index is ignored", async (t) => {
  const d = await folder(t);
  const state = { safe: first + 5n, headers: 0, scans: 0, logs: [] };
  const seed = join(d, "seed.json");
  await writeFile(seed, JSON.stringify({ index: "other", cursor: "999", anchor: hex(1), records: [{ id: "fake" }] }));
  const cache = createDeskCache({ source: source(state), firstBlock: first, seedPath: seed, statePath: join(d, "live.json"), indexId: "id", report: () => {} });
  await cache.refresh();
  assert.equal(cache.snapshot().captures.length, 0);
  assert.equal(cache.snapshot().sources.indexed_to, String(first + 5n));
});

test("chunkBudget bounds the ranges scanned per refresh", async () => {
  const run = async (chunkBudget) => {
    const state = { safe: first + 1_500n * 10n, headers: 0, scans: 0, logs: [] };
    const cache = createDeskCache({ source: source(state), firstBlock: first, indexId: "id", report: () => {}, ...(chunkBudget ? { chunkBudget } : {}) });
    await cache.refresh();
    return [state.scans, cache.snapshot().sources.chain];
  };
  assert.deepEqual(await run(), [4, "catching_up"]);
  assert.deepEqual(await run(12), [11, "current"]);
});

test("the serverless desk refreshes at most once per window and never waits past waitMs", async () => {
  let ms = 0, refreshes = 0, release;
  const cache = { refresh: () => { refreshes++; return new Promise((r) => { release = r; }); }, snapshot: () => ({ captures: [{ id: "a" }], n: refreshes }) };
  const waits = [];
  const desk = createServerlessDesk({ cache, now: () => ms, refreshMs: 15_000, waitMs: 8_000, wait: (w) => { waits.push(w); return Promise.resolve(); } });
  await desk.desk();
  await desk.desk();
  assert.equal(refreshes, 1); // second request joins the running refresh
  assert.deepEqual(waits, [8_000, 8_000]);
  release(); await new Promise((r) => setImmediate(r));
  ms = 14_999; await desk.desk(); assert.equal(refreshes, 1);
  ms = 15_000; const p = desk.desk(); release(); await p; assert.equal(refreshes, 2);
  assert.ok(await desk.capture("a"));
  assert.equal(await desk.capture("missing"), null);
});

test("a failed refresh still serves the last snapshot", async () => {
  const cache = { refresh: () => Promise.reject(new Error("rpc")), snapshot: () => ({ captures: [], ok: true }) };
  const desk = createServerlessDesk({ cache, now: () => 0 });
  assert.equal(JSON.parse((await desk.desk()).body).ok, true);
});

function res() {
  const r = { status: 0, headers: null, body: undefined };
  r.writeHead = (s, h) => { r.status = s; r.headers = h; return r; };
  r.end = (b) => { r.body = b; return r; };
  return r;
}
test("sendItem: shared 15 s CDN cache, ETag 304, 404 and method guard", () => {
  const item = { body: "{}", etag: '"e"' };
  let r = sendItem({ method: "GET", headers: {} }, res(), item) ?? null;
  const ok = res(); sendItem({ method: "GET", headers: {} }, ok, item);
  assert.equal(ok.status, 200); assert.equal(ok.body, "{}");
  assert.match(ok.headers["Cache-Control"], /s-maxage=15/);
  assert.doesNotMatch(ok.headers["Cache-Control"], /private/);
  const nm = res(); sendItem({ method: "GET", headers: { "if-none-match": '"e"' } }, nm, item); assert.equal(nm.status, 304);
  const nf = res(); sendItem({ method: "GET", headers: {} }, nf, null); assert.equal(nf.status, 404);
  const post = res(); sendItem({ method: "POST", headers: {} }, post, item); assert.equal(post.status, 405);
  void r;
});
