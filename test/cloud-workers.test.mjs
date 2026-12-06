import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildFeed, createCaptureStore, stewardLine } from "../script/worker-feed.mjs";
import { checkCloudKeys, children, nextDelay, redact } from "../script/cloud-supervisor.mjs";
import { fetchTelemetry } from "../launch-ui/server/telemetry.mjs";

const tx = (n) => `0x${String(n).repeat(64).slice(0, 64)}`;
const capture = (n, ts) => JSON.stringify({ chainId: 84532, market: "Morpho", kind: "capture", ts, opportunity: `${n}`.repeat(32).slice(0, 32),
  transaction: tx(n), capture: { healthFactorBps: "9595", token: { symbol: "DEMO_USDC", decimals: 18 }, baselineQuote: "1", combinedQuote: "2",
    route: { mode: "LIQUIDATION_PLUS_ARB", routeId: "sale-first" }, inference: { ran: true, changedRoute: true, source: "sniper" }, winner: "sniper" } });
const scan = (ts) => JSON.stringify({ chainId: 84532, market: "Morpho", kind: "scan", ts });

test("the capture store keeps a settlement after the telemetry file rotates away", async () => {
  const dir = await mkdtemp(join(tmpdir(), "feed-"));
  const telemetry = join(dir, "telemetry.ndjson");
  const now = new Date().toISOString();
  await writeFile(telemetry, `${scan(now)}\n${capture(1, now)}\n`);
  const store = createCaptureStore({ path: join(dir, "captures.ndjson"), seed: null });
  await store.load();
  await buildFeed(store, { telemetry });
  await writeFile(telemetry, `${scan(now)}\n`); // rotated: the capture is gone from the file
  const reloaded = createCaptureStore({ path: join(dir, "captures.ndjson"), seed: null });
  await reloaded.load();
  const feed = await buildFeed(reloaded, { telemetry });
  assert.equal(feed.lines.filter((line) => line.includes(tx(1))).length, 1);
  assert.equal((await readFile(join(dir, "captures.ndjson"), "utf8")).trim().split("\n").length, 1);
});

const serve = (body, status = 200) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

test("the desk keeps an old capture's detail but drops old activity", async () => {
  const now = Date.now();
  const old = new Date(now - 3 * 86_400_000).toISOString();
  const result = await fetchTelemetry("https://feed.example/api/worker", now,
    { fetchImpl: serve({ version: 1, lines: [capture(2, old), scan(old), scan(new Date(now).toISOString())] }) });
  assert.equal(result.captures[tx(2)].capture.healthFactorBps, "9595");
  assert.equal(result.activity.length, 1);
});

test("the desk applies its strict rules to feed lines", async () => {
  const now = Date.now();
  const ts = new Date(now).toISOString();
  const extra = JSON.stringify({ ...JSON.parse(capture(3, ts)), note: "x" });
  const result = await fetchTelemetry("u", now, { fetchImpl: serve({ version: 1, lines: [extra] }) });
  assert.deepEqual(result.captures, {});
});

test("the desk refuses a feed it does not understand", async () => {
  await assert.rejects(fetchTelemetry("u", Date.now(), { fetchImpl: serve({ version: 2, lines: [] }) }), /unknown format/);
  await assert.rejects(fetchTelemetry("u", Date.now(), { fetchImpl: serve({ lines: [1] }) }), /unknown format/);
  await assert.rejects(fetchTelemetry("u", Date.now(), { fetchImpl: serve("x", 503) }), /answered 503/);
  await assert.rejects(fetchTelemetry("u", Date.now(), { fetchImpl: serve({ version: 1, lines: ["a".repeat(1_100_000)] }) }), /too large/);
});

test("nothing sends without FLASHSQUAD_CLOUD_SUBMIT=1, and the Steward never gets operator approval", () => {
  const dry = children({ submit: false });
  assert.ok(dry.every(({ args }) => !args.includes("--submit") && !args.includes("--send")));
  assert.ok(!dry.some(({ name }) => name === "cycle"));
  const live = children({ submit: true, aaveBorrowers: false });
  assert.deepEqual(live.map(({ name }) => name), ["feed", "aave", "morpho", "cycle", "steward", "billing", "refuel"]);
  assert.ok(live.find(({ name }) => name === "aave").args.includes("--submit"));
  assert.ok(live.every(({ args }) => !args.some((arg) => arg.startsWith("--operator-approved"))));
});

test("Aave demo rounds run only when sending AND borrower A's key was provided", () => {
  const names = (options) => children(options).map(({ name }) => name);
  assert.ok(!names({ submit: true, aaveBorrowers: false }).includes("aave-round"));
  assert.ok(!names({ submit: false, aaveBorrowers: true }).includes("aave-round"));
  const round = children({ submit: true, aaveBorrowers: true }).find(({ name }) => name === "aave-round");
  assert.deepEqual(round.args, ["script/aave-round-once.mjs"]);
  assert.equal(round.every, 10 * 60_000);
});

test("restart backoff doubles to 5 min and resets after a long run", () => {
  assert.equal(nextDelay(0, 1_000), 5_000);
  assert.equal(nextDelay(5_000, 1_000), 10_000);
  assert.equal(nextDelay(300_000, 1_000), 300_000);
  assert.equal(nextDelay(300_000, 11 * 60_000), 5_000);
});

test("logs keep tx hashes and redact longer hex", () => {
  assert.equal(redact(`hash ${tx(4)}`), `hash ${tx(4)}`);
  assert.equal(redact(`data 0x${"ab".repeat(40)}`), "data 0x[redacted]");
});

test("the cloud key file must not hold the recovery key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "keys-"));
  const key = `0x${"1".repeat(64)}`;
  const roles = Object.fromEntries(["owner", "setup", "risk", "executor", "scout", "treasury", "steward"].map((role) => [role, key]));
  await writeFile(join(dir, "ok.json"), JSON.stringify(roles));
  await writeFile(join(dir, "bad.json"), JSON.stringify({ ...roles, recovery: key }));
  assert.doesNotThrow(() => checkCloudKeys(join(dir, "ok.json")));
  assert.throws(() => checkCloudKeys(join(dir, "bad.json")), /recovery/);
});

test("Steward outcomes become fixed feed lines without the model's text", () => {
  const ts = new Date().toISOString();
  const rejected = JSON.parse(stewardLine(JSON.stringify({ ts, mode: "sent", outcome: "REJECTED", hash: tx(5), reason: "raise agents", error: "SignerNotAuthorized" })));
  assert.deepEqual(rejected, { chainId: 84532, market: "Morpho", kind: "steward_rejected", ts, transaction: tx(5) });
  assert.equal(JSON.parse(stewardLine(JSON.stringify({ ts, outcome: "ALLOWED", hash: tx(6) }))).kind, "steward_allowed");
  const held = JSON.parse(stewardLine(JSON.stringify({ ts, outcome: "HELD_LOCALLY", error: "needs an operator" })));
  assert.deepEqual(held, { chainId: 84532, market: "Morpho", kind: "steward_held", ts });
  // A hold filed on chain links its time-lock request; a local hold never carries a hash.
  const onchain = JSON.parse(stewardLine(JSON.stringify({ ts, outcome: "HELD_ONCHAIN", txId: "62", requestTx: tx(7), hash: tx(7) })));
  assert.deepEqual(onchain, { chainId: 84532, market: "Morpho", kind: "steward_held", ts, transaction: tx(7) });
  assert.equal(Object.hasOwn(JSON.parse(stewardLine(JSON.stringify({ ts, outcome: "HELD_LOCALLY", hash: tx(8) }))), "transaction"), false);
  assert.equal(JSON.parse(stewardLine(JSON.stringify({ ts, mode: "dry-run", simulated: "REJECTED" }))).kind, "steward_proposed");
  for (const outcome of ["SENT", "NONE", "INVALID"]) assert.equal(stewardLine(JSON.stringify({ ts, mode: "sent", outcome, hash: tx(7) })), null);
});

test("the desk shows a Steward rejection with its transaction", async () => {
  const now = Date.now();
  const line = stewardLine(JSON.stringify({ ts: new Date(now).toISOString(), outcome: "REJECTED", hash: tx(8) }));
  const result = await fetchTelemetry("u", now, { fetchImpl: serve({ version: 1, lines: [line] }) });
  assert.equal(result.activity.length, 1);
  assert.equal(result.activity[0].agent, "steward");
  assert.equal(result.activity[0].transaction, tx(8));
  assert.equal(result.activity[0].message, "Morpho · The chain rejected the Steward's change.");
});

test("a Steward event stays on the desk after many newer scans", async () => {
  const now = Date.now();
  const steward = stewardLine(JSON.stringify({ ts: new Date(now - 3_600_000).toISOString(), outcome: "REJECTED", hash: tx(9) }));
  const scans = Array.from({ length: 200 }, (_, i) => scan(new Date(now - 3_000_000 + i * 10_000).toISOString()));
  const result = await fetchTelemetry("u", now, { fetchImpl: serve({ version: 1, lines: [steward, ...scans] }) });
  assert.ok(result.activity.some(({ agent }) => agent === "steward"));
  assert.ok(result.activity.filter(({ kind }) => kind === "scan").length <= 10);
  assert.equal(result.last_scan.ts, new Date(now - 3_000_000 + 199 * 10_000).toISOString());
});
