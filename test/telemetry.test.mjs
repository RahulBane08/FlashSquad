import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createTelemetry, opportunityId, parseOutboxId, recoveredEvent, safeOpportunityId, strategyMarkets, telemetryEvent } from "../script/telemetry.mjs";

const now = new Date("2026-12-01T02:03:04.567Z");
const fields = { chainId: 84532, market: "Morpho", kind: "scan", now };
const executor = `0x${"12".repeat(20)}`;
const strategyId = `0x${"AB".repeat(32)}`;
const borrower = `0x${"CD".repeat(20)}`;
const anchor = `0x${"9a".repeat(32)}:3`;
const position = { chainId: fields.chainId, market: fields.market, strategyId, borrower, anchor };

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

test("a recovered settlement is labelled with its own strategy's market, or not emitted", () => {
  const morpho = `0x${"11".repeat(32)}`;
  const aave = `0x${"22".repeat(32)}`;
  const txAnchor = `0x${"ef".repeat(32)}:7`;
  const hash = `0x${"77".repeat(32)}`;
  const idFor = (strategy) => `84532:${executor}:${strategy}:${borrower}:${txAnchor}`;
  // The Aave worker recovers a Morpho settlement.
  const marketOf = strategyMarkets({ strategyId: aave, market: "Aave v3", configured: { [morpho]: "Morpho" } });
  const event = recoveredEvent({ id: idFor(morpho), outcome: { status: "SETTLED", hash }, marketOf });
  assert.deepEqual(event, { chainId: 84532, market: "Morpho", kind: "approved", transaction: hash,
    opportunity: opportunityId({ chainId: 84532, market: "Morpho", strategyId: morpho, borrower, anchor: txAnchor }) });
  assert.equal(recoveredEvent({ id: idFor(aave), outcome: { status: "REJECTED", hash }, marketOf }).kind, "rejected");
  assert.equal(recoveredEvent({ id: idFor(aave), outcome: { status: "REJECTED", hash }, marketOf }).market, "Aave v3");
  // Unknown strategy, unparseable id, or a non-final outcome: no event.
  assert.equal(recoveredEvent({ id: idFor(`0x${"33".repeat(32)}`), outcome: { status: "SETTLED", hash }, marketOf }), null);
  assert.equal(recoveredEvent({ id: "garbage", outcome: { status: "SETTLED", hash }, marketOf }), null);
  assert.equal(recoveredEvent({ id: idFor(morpho), outcome: { status: "CONFIRMING", hash }, marketOf }), null);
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
