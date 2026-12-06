import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { buildCapture, createTelemetry, findLatestCapture, opportunityId, parseOutboxId, recoveredEvent,
  safeOpportunityId, strategyMarkets, telemetryEvent } from "../script/telemetry.mjs";

const now = new Date("2026-12-01T02:03:04.567Z");
const fields = { chainId: 84532, market: "Morpho", kind: "scan", now };
const executor = `0x${"12".repeat(20)}`;
const strategyId = `0x${"AB".repeat(32)}`;
const borrower = `0x${"CD".repeat(20)}`;
const anchor = `0x${"9a".repeat(32)}:3`;
const position = { chainId: fields.chainId, market: fields.market, strategyId, borrower, anchor };
const opportunity = "ab".repeat(16);
const transaction = `0x${"ef".repeat(32)}`;
const capture = {
  healthFactorBps: "9750", token: { symbol: "USDC.e", decimals: 6 }, baselineQuote: "-18", combinedQuote: "20",
  route: { mode: "LIQUIDATION_PLUS_ARB", routeId: "sale-first" },
  inference: { ran: true, changedRoute: true, source: "sniper" }, winner: "sniper",
};
const captureFields = { ...fields, kind: "capture", opportunity, capture };
const withSniperDetails = {
  ...capture, token: { symbol: "DEMO_USDC", decimals: 6 },
  baselineQuote: "128970000", combinedQuote: "181340000",
  considered: [
    { route: "liquidation_only", quote: "128970000", selected: false },
    { route: "combined", quote: "181340000", selected: true },
  ],
  proposal: { agent: "sniper", routeId: "alternative-first", sizeBps: 20000 },
  reason: "Liquidation + arbitrage 181.34 beat liquidation alone 128.97 by 52.37 DEMO_USDC",
};

async function sinkPath(t) {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "nested", "feed.ndjson");
}

test("opportunity IDs are stable, normalized, and specific to the anchor", () => {
  const id = opportunityId(position);
  const vector = `84532|Morpho|0x${"ab".repeat(32)}|0x${"cd".repeat(20)}|0x${"9a".repeat(32)}:3`;
  const expected = createHash("sha256").update(vector).digest().subarray(0, 16).toString("hex");
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(id, expected);
  assert.equal(opportunityId({ ...position }), id);
  assert.equal(opportunityId({ ...position, strategyId: strategyId.toLowerCase(), borrower: borrower.toLowerCase() }), id);
  assert.notEqual(opportunityId({ ...position, anchor: `0x${"9a".repeat(32)}:4` }), id);
  for (const key of Object.keys(position)) {
    assert.throws(() => opportunityId({ ...position, [key]: undefined }), { message: "Missing opportunity input" }, key);
  }
});

test("outbox IDs parse with their txHash:logIndex anchor", () => {
  const prefix = `84532:${executor}:${strategyId}:${borrower}`;
  const txAnchor = `0x${"ef".repeat(32)}:7`;
  assert.deepEqual(parseOutboxId(`${prefix}:${txAnchor}`), { chainId: 84532, executor, strategyId, borrower, anchor: txAnchor });
  // The worker's own ID string and the parsed anchor give the same opportunity ID as the scan path.
  const parsed = parseOutboxId(`${prefix}:${txAnchor}`);
  assert.equal(opportunityId({ ...parsed, market: "Morpho" }), opportunityId({ ...position, anchor: txAnchor }));
  for (const id of [prefix, `${prefix}:12345`, `${prefix}:${txAnchor}:1`, `${prefix}:0x12:7`, `${prefix}:0x${"ef".repeat(32)}:x`,
    `84532:garbage:${strategyId}:${borrower}:${txAnchor}`, `bad:${executor}:${strategyId}:${borrower}:${txAnchor}`,
    `84532:${executor}:0x12:${borrower}:${txAnchor}`, `84532:${executor}:${strategyId}:0x12:${txAnchor}`, "garbage", 7]) {
    assert.equal(parseOutboxId(id), null, String(id));
  }
});

test("safeOpportunityId never throws and leaves the field out", () => {
  assert.equal(safeOpportunityId({ ...position, anchor: undefined }), undefined);
  assert.equal(safeOpportunityId(undefined), undefined);
  assert.equal(safeOpportunityId(position), opportunityId(position));
});

test("events contain only the allowed fields", () => {
  const opportunity = "ab".repeat(16);
  const transaction = `0x${"aB".repeat(32)}`;
  assert.deepEqual(telemetryEvent({ ...fields, market: "Aave v3", kind: "approved", opportunity, transaction,
    borrower, ts: "ignored" }), { chainId: 84532, market: "Aave v3", kind: "approved", ts: "2026-12-01T02:03:04.567Z",
    opportunity, transaction });
  assert.deepEqual(telemetryEvent(fields), { chainId: 84532, market: "Morpho", kind: "scan", ts: "2026-12-01T02:03:04.567Z" });
});

test("invalid event fields throw", () => {
  for (const chainId of [0, -1, 1.5, "84532"]) {
    assert.throws(() => telemetryEvent({ ...fields, chainId }), { message: "Invalid chain ID" });
  }
  assert.throws(() => telemetryEvent({ ...fields, kind: "unknown" }), { message: "Invalid event kind" });
  assert.throws(() => telemetryEvent({ ...fields, market: "Aave" }), { message: "Invalid market" });
  assert.throws(() => telemetryEvent({ ...fields, opportunity: "AB".repeat(16) }), { message: "Invalid opportunity ID" });
  assert.throws(() => telemetryEvent({ ...fields, transaction: "0x12" }), { message: "Invalid transaction hash" });
});

test("capture events preserve the full record and allow a null combined quote", () => {
  const baseline = telemetryEvent(fields);
  assert.deepEqual(telemetryEvent({ ...captureFields, transaction }), {
    ...baseline, kind: "capture", opportunity, transaction, capture,
  });
  const unquoted = { ...capture, combinedQuote: null };
  assert.deepEqual(telemetryEvent({ ...captureFields, capture: unquoted }), {
    ...baseline, kind: "capture", opportunity, capture: unquoted,
  });
});

const invalidCaptures = [
  ["missing opportunity", { opportunity: undefined }, /Capture requires an opportunity ID/],
  ["unknown event key", { borrower }, /Invalid capture event fields/],
  ["missing capture", { capture: undefined }, /Invalid capture fields/],
  ["unknown capture key", { capture: { ...capture, extra: true } }, /Invalid capture fields/],
  ["missing combined quote", { capture: Object.fromEntries(Object.entries(capture).filter(([key]) => key !== "combinedQuote")) }, /Invalid capture fields/],
  ["numeric health factor", { capture: { ...capture, healthFactorBps: 9750 } }, /Invalid capture health factor/],
  ["negative health factor", { capture: { ...capture, healthFactorBps: "-1" } }, /Invalid capture health factor/],
  ["malformed baseline quote", { capture: { ...capture, baselineQuote: "1.2" } }, /Invalid capture baseline quote/],
  ["overlong combined quote", { capture: { ...capture, combinedQuote: "1".repeat(41) } }, /Invalid capture combined quote/],
  ["invalid token symbol", { capture: { ...capture, token: { ...capture.token, symbol: "USDC/" } } }, /Invalid capture token/],
  ["overlong token symbol", { capture: { ...capture, token: { ...capture.token, symbol: "A".repeat(17) } } }, /Invalid capture token/],
  ["missing token symbol", { capture: { ...capture, token: { decimals: 6 } } }, /Invalid capture token/],
  ["unknown token key", { capture: { ...capture, token: { ...capture.token, address: borrower } } }, /Invalid capture token/],
  ["out-of-range decimals", { capture: { ...capture, token: { ...capture.token, decimals: 37 } } }, /Invalid capture token/],
  ["negative decimals", { capture: { ...capture, token: { ...capture.token, decimals: -1 } } }, /Invalid capture token/],
  ["fractional decimals", { capture: { ...capture, token: { ...capture.token, decimals: 6.5 } } }, /Invalid capture token/],
  ["invalid route mode", { capture: { ...capture, route: { ...capture.route, mode: "SKIP" } } }, /Invalid capture route/],
  ["invalid route ID", { capture: { ...capture, route: { ...capture.route, routeId: "other" } } }, /Invalid capture route/],
  ["unknown route key", { capture: { ...capture, route: { ...capture.route, pool: borrower } } }, /Invalid capture route/],
  ["non-boolean ran", { capture: { ...capture, inference: { ...capture.inference, ran: "true" } } }, /Invalid capture inference/],
  ["non-boolean changedRoute", { capture: { ...capture, inference: { ...capture.inference, changedRoute: 1 } } }, /Invalid capture inference/],
  ["invalid inference source", { capture: { ...capture, inference: { ...capture.inference, source: "baseline" } } }, /Invalid capture inference/],
  ["unknown inference key", { capture: { ...capture, inference: { ...capture.inference, extra: true } } }, /Invalid capture inference/],
  ["invalid winner", { capture: { ...capture, winner: "rules" } }, /Invalid capture winner/],
  ["capture on scan", { kind: "scan" }, /Capture data requires the capture kind/],
  ["an overlong selection reason", { capture: { ...withSniperDetails, reason: "a".repeat(161) } }, /Invalid selection reason/],
  ["an invalid selection reason", { capture: { ...withSniperDetails, reason: "Quote\n" } }, /Invalid selection reason/],
  ["a numeric considered quote", { capture: { ...withSniperDetails,
    considered: [{ ...withSniperDetails.considered[0], quote: 128970000 }, withSniperDetails.considered[1]] } }, /Invalid considered quotes/],
];
for (const [name, overrides, error] of invalidCaptures) {
  test(`rejects ${name}`, () => {
    assert.throws(() => telemetryEvent({ ...captureFields, ...overrides }), error);
  });
}

test("builds capture quotes and inference metadata for sniper and baseline winners", () => {
  const best = { mode: capture.route.mode, expectedNet: 181340000n, addedNet: 52370000n, alternativeNet: 999n,
    trade: { routeId: "sale-first" }, agent: "sniper" };
  const proposal = { routeId: "alternative-first", sizeBps: 20000, observedBlock: 42n };
  const inputs = { healthFactorBps: 9750n, token: withSniperDetails.token, best, hints: [{}], candidates: [{ agent: "baseline" }] };
  assert.deepEqual(buildCapture({ ...inputs, proposal }), withSniperDetails);

  const route = { mode: "LIQUIDATION_ALONE", routeId: "direct" };
  const baseline = { ...best, mode: route.mode, expectedNet: 161260000n, addedNet: 0n, alternativeNet: 160410000n,
    trade: { routeId: "direct" }, agent: "baseline" };
  const expected = { ...withSniperDetails, baselineQuote: "161260000", combinedQuote: "160410000", route,
    inference: { ran: true, changedRoute: false, source: "rules" }, winner: "baseline",
    considered: [
      { route: "liquidation_only", quote: "161260000", selected: true },
      { route: "combined", quote: "160410000", selected: false },
    ],
    proposal: null, reason: "The arbitrage leg added nothing: liquidation alone 161.26 vs 160.41 combined",
  };
  assert.deepEqual(buildCapture({ ...inputs, best: baseline, hints: [], candidates: [{ agent: "scout" }] }), expected);
  assert.deepEqual(buildCapture({ ...inputs, best: { ...baseline, alternativeNet: null }, hints: [] }), {
    ...expected, combinedQuote: null, inference: { ...expected.inference, ran: false },
    considered: [expected.considered[0]], reason: "Liquidation alone was the only quote at 161.26 DEMO_USDC",
  });
});

test("writes and settles the full Sniper details within the line limit", async (t) => {
  const path = await sinkPath(t);
  const telemetry = createTelemetry({ path });
  telemetry.emit({ ...captureFields, capture: withSniperDetails });
  telemetry.emit({ ...captureFields, capture: { ...withSniperDetails, healthFactorBps: "1".repeat(4096) } });
  telemetry.settleCapture({ opportunity, transaction });
  await telemetry.flush();
  const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.ok(Buffer.byteLength(line + "\n") < 4096);
    assert.deepEqual(JSON.parse(line).capture, withSniperDetails);
  }
  assert.equal(JSON.parse(lines[1]).transaction, transaction);
});

test("finds the latest matching capture amid malformed and unrelated lines", () => {
  const first = telemetryEvent(captureFields);
  const last = { ...first, ts: "2026-12-01T02:04:00.000Z", transaction };
  const unrelated = { ...first, opportunity: "cd".repeat(16) };
  const scan = telemetryEvent({ ...fields, opportunity });
  const text = [JSON.stringify(first), "{bad", JSON.stringify(last), JSON.stringify(unrelated), JSON.stringify(scan), "null", "{"].join("\n");
  assert.deepEqual(findLatestCapture(text, opportunity), last);
  assert.equal(findLatestCapture(text, "00".repeat(16)), null);
});

test("settlement queues behind emit and appends one dated copy with the transaction", async (t) => {
  const path = await sinkPath(t);
  const telemetry = createTelemetry({ path });
  const requests = [];
  const readTail = (file, limit) => {
    requests.push([file, limit]);
    return readFile(file, "utf8");
  };
  telemetry.emit(captureFields);
  assert.equal(telemetry.settleCapture({ opportunity, transaction, readTail }), undefined);
  telemetry.settleCapture({ opportunity, transaction: `0x${"cd".repeat(32)}`, readTail });
  await telemetry.flush();
  const lines = (await readFile(path, "utf8")).trimEnd().split("\n").map(JSON.parse);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], telemetryEvent(captureFields));
  const { ts, ...settled } = lines[1];
  const { ts: openedAt, ...original } = lines[0];
  assert.deepEqual(settled, { ...original, transaction });
  assert.ok(Date.parse(ts) > Date.parse(openedAt));
  assert.deepEqual(requests, [[path, 512 * 1024], [path, 512 * 1024]]);
});

test("settlement leaves an absent opportunity alone and survives a throwing tail reader", async (t) => {
  const path = await sinkPath(t);
  const telemetry = createTelemetry({ path });
  const requests = [];
  assert.equal(telemetry.settleCapture({ opportunity, transaction, readTail: (file) => {
    requests.push(file);
    return "";
  } }), undefined);
  assert.equal(telemetry.settleCapture({ opportunity, transaction, readTail: () => { throw new Error("tail unavailable"); } }), undefined);
  await telemetry.flush();
  assert.deepEqual(requests, [path, `${path}.1`]);
  await assert.rejects(readFile(path), { code: "ENOENT" });
  telemetry.emit(fields);
  await telemetry.flush();
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), telemetryEvent(fields));
});

test("default tail reader skips old bytes and searches the rotated feed", async (t) => {
  const path = await sinkPath(t);
  const telemetry = createTelemetry({ path });
  telemetry.emit(captureFields);
  await telemetry.flush();
  await rename(path, `${path}.1`);
  await appendFile(path, `${JSON.stringify(telemetryEvent({ ...captureFields, capture: { ...capture, baselineQuote: "99" } }))}\n`);
  await appendFile(path, `${"x".repeat(512 * 1024)}\n`);
  telemetry.settleCapture({ opportunity, transaction });
  await telemetry.flush();
  const latest = findLatestCapture(await readFile(path, "utf8"), opportunity);
  assert.deepEqual(latest.capture, capture);
  assert.equal(latest.transaction, transaction);
});

test("default tail reader finds the archive when the active feed is missing", async (t) => {
  const path = await sinkPath(t);
  const telemetry = createTelemetry({ path });
  telemetry.emit(captureFields);
  await telemetry.flush();
  await rename(path, `${path}.1`);
  telemetry.settleCapture({ opportunity, transaction });
  await telemetry.flush();
  assert.equal(findLatestCapture(await readFile(path, "utf8"), opportunity).transaction, transaction);
});

test("writes are serialized as NDJSON and invalid events are dropped", { timeout: 2_000 }, async (t) => {
  const path = await sinkPath(t);
  const lines = [];
  const started = Promise.withResolvers();
  const firstWrite = Promise.withResolvers();
  const telemetry = createTelemetry({ path, stat: () => { throw Object.assign(new Error(), { code: "ENOENT" }); },
    append: async (file, line, options) => {
      assert.equal(file, path);
      assert.deepEqual(options, { mode: 0o600 });
      if (JSON.parse(line).kind === "scan") {
        started.resolve();
        await firstWrite.promise;
      }
      lines.push(line);
    } });
  const warmup = { ...fields, kind: "eligible" };
  const warmupLine = `${JSON.stringify(telemetryEvent(warmup))}\n`;
  telemetry.emit(warmup);
  await telemetry.flush();
  telemetry.emit(fields);
  telemetry.emit({ ...fields, kind: "unknown" });
  telemetry.emit({ ...fields, kind: "no_opportunity" });
  await started.promise;
  try {
    await setImmediate();
    assert.deepEqual(lines, [warmupLine]);
  } finally {
    firstWrite.resolve();
    await telemetry.flush();
  }
  assert.deepEqual(lines, [warmup, fields, { ...fields, kind: "no_opportunity" }]
    .map((event) => `${JSON.stringify(telemetryEvent(event))}\n`));
  assert.ok((await stat(dirname(path))).isDirectory());
});

test("rotation runs before append only above the byte limit", async (t) => {
  const path = await sinkPath(t);
  const calls = [];
  const lineBytes = Buffer.byteLength(`${JSON.stringify(telemetryEvent(fields))}\n`);
  let size = 5;
  const telemetry = createTelemetry({ path, maxBytes: size + lineBytes, stat: () => ({ size }),
    rename: (from, to) => {
      calls.push(["rename", from, to]);
      throw new Error("another worker rotated first");
    },
    append: (file) => calls.push(["append", file]) });
  telemetry.emit(fields);
  await telemetry.flush();
  assert.deepEqual(calls, [["append", path]]);
  size++;
  telemetry.emit(fields);
  await telemetry.flush();
  assert.deepEqual(calls, [["append", path], ["rename", path, `${path}.1`], ["append", path]]);
});

test("throwing and rejecting sinks leave the queue usable", async (t) => {
  const path = await sinkPath(t);
  const lines = [];
  let stats = 0;
  let writes = 0;
  const telemetry = createTelemetry({ path,
    stat: () => {
      if (++stats === 1) throw new Error("stat failed");
      return { size: 0 };
    },
    append: (file, line) => {
      if (++writes === 1) throw new Error("append threw");
      if (writes === 2) return Promise.reject(new Error("append rejected"));
      lines.push(JSON.parse(line));
    } });
  for (const kind of ["scan", "eligible", "model_skipped"]) {
    assert.equal(telemetry.emit({ ...fields, kind }), undefined);
    await telemetry.flush();
    assert.deepEqual(lines, []);
  }
  const valid = { ...fields, kind: "no_opportunity" };
  assert.equal(telemetry.emit(valid), undefined);
  await telemetry.flush();
  assert.equal(stats, 4);
  assert.equal(writes, 3);
  assert.deepEqual(lines, [telemetryEvent(valid)]);
});

test("emit returns synchronously even when append never resolves", { timeout: 2_000 }, async (t) => {
  const path = await sinkPath(t);
  const started = Promise.withResolvers();
  const telemetry = createTelemetry({ path, stat: () => ({ size: 0 }), append: () => {
    started.resolve();
    return new Promise(() => {});
  } });
  assert.equal(telemetry.emit(fields), undefined);
  await started.promise;
});

test("a recovered settlement is written only by the process that finalized it, labelled with its market", () => {
  const morpho = `0x${"ab".repeat(32)}`;
  const aave = `0x${"22".repeat(32)}`;
  const txAnchor = `0x${"ef".repeat(32)}:7`;
  const hash = `0x${"77".repeat(32)}`;
  const idFor = (strategy) => `84532:${executor}:${strategy}:${borrower}:${txAnchor}`;
  // The Aave worker finalizes a Morpho settlement: it writes the event, labelled Morpho.
  const marketOf = strategyMarkets({ strategyId: aave, market: "Aave v3", configured: { [morpho]: "Morpho" } });
  const settled = { id: idFor(morpho), outcome: { status: "SETTLED", hash, finalized: true }, marketOf };
  assert.deepEqual(recoveredEvent(settled), { chainId: 84532, market: "Morpho", kind: "approved", transaction: hash,
    opportunity: opportunityId({ chainId: 84532, market: "Morpho", strategyId: morpho, borrower, anchor: txAnchor }) });
  // The process that lost the compare-and-set writes nothing, so the settlement appears once.
  assert.equal(recoveredEvent({ ...settled, outcome: { status: "SETTLED", hash, finalized: false } }), null);
  assert.equal(recoveredEvent({ ...settled, outcome: { status: "SETTLED", hash } }), null);
  const rejected = recoveredEvent({ id: idFor(aave), outcome: { status: "REJECTED", hash, finalized: true }, marketOf });
  assert.equal(rejected.kind, "rejected");
  assert.equal(rejected.market, "Aave v3");
  // Unknown strategy, unparseable id, or a non-final outcome: no event.
  assert.equal(recoveredEvent({ ...settled, id: idFor(`0x${"33".repeat(32)}`) }), null);
  assert.equal(recoveredEvent({ ...settled, id: "garbage" }), null);
  assert.equal(recoveredEvent({ ...settled, outcome: { status: "CONFIRMING", hash, finalized: true } }), null);
  assert.throws(() => strategyMarkets({ strategyId: aave, market: "Aave v3", configured: { [aave]: "Morpho" } }), /disagrees/);
  assert.throws(() => strategyMarkets({ strategyId: aave, market: "Aave v3", configured: { [morpho]: "Compound" } }), /Invalid telemetry market/);
});

test("a second writer does not rotate over a file the first writer already rotated", async (t) => {
  const path = await sinkPath(t);
  const renames = [];
  const appended = [];
  let calls = 0;
  // First stat sees the old full file; the re-check sees a different inode (already rotated by the other worker).
  const stat = async () => (calls++ === 0 ? { size: 100, ino: 1 } : { size: 0, ino: 2 });
  const telemetry = createTelemetry({ path, maxBytes: 100, stat, rename: async (a, b) => renames.push([a, b]),
    append: async (file) => appended.push(file) });
  telemetry.emit(fields);
  await telemetry.flush();
  assert.deepEqual(appended, [path]);
  assert.deepEqual(renames, []);
  // Control: the same inode on the re-check does rotate.
  calls = 0;
  const control = createTelemetry({ path, maxBytes: 100, stat: async () => ({ size: 100, ino: 1 }),
    rename: async (a, b) => renames.push([a, b]), append: async () => {} });
  control.emit(fields);
  await control.flush();
  assert.deepEqual(renames, [[path, `${path}.1`]]);
});
