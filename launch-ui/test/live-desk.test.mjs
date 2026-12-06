import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeskCache } from "../server/index-cache.mjs";
import { buildDeskSnapshot } from "../server/desk-data.mjs";
import { parseTelemetry, readTelemetry } from "../server/telemetry.mjs";

const hex = (value) => "0x" + Number(value).toString(16).padStart(64, "0");
const first = 100n;
const rawLog = (block, index = 0) => ({ transactionHash: hex(Number(block)), logIndex: index, blockNumber: block });
const empty = { activity: [], last_scan: null, updated_at: null };
const timestamp = "2026-12-05T20:00:00.000Z";
const later = "2026-12-05T20:00:01.000Z";
const opportunity = "a".repeat(32);
const scan = { chainId: 84532, market: "Morpho", kind: "no_opportunity", ts: timestamp };
const captureEvent = {
  ...scan, kind: "capture", opportunity, transaction: hex(first),
  capture: {
    healthFactorBps: "10020", token: { symbol: "USDC", decimals: 6 },
    baselineQuote: "170100000", combinedQuote: "273600000",
    route: { mode: "LIQUIDATION_PLUS_ARB", routeId: "sale-first" },
    inference: { ran: true, changedRoute: true, source: "sniper" }, winner: "sniper",
  },
};
const sniperCapture = {
  ...captureEvent.capture,
  considered: [
    { route: "liquidation_only", quote: "170100000", selected: false },
    { route: "combined", quote: "273600000", selected: true },
  ],
  proposal: { agent: "sniper", routeId: "alternative-first", sizeBps: 20000 },
  reason: "Liquidation + arbitrage 273.60 beat liquidation alone 170.10 by 103.50 USDC",
};

async function telemetryFile(t, records) {
  const folder = await mkdtemp(join(tmpdir(), "flashsquad-worker-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "events.ndjson");
  await writeFile(path, records.map((record) => typeof record === "string" ? record : JSON.stringify(record)).join("\n") + "\n");
  return path;
}

function capture(log, { winner = "scout", tokenAddress = "0x0000000000000000000000000000000000000011", swaps = 1 } = {}) {
  return {
    id: `84532-${log.transactionHash}-${log.logIndex}`, hash: log.transactionHash,
    block: String(log.blockNumber), borrower: "0x0000000000000000000000000000000000000001", timestamp,
    protocol: "Morpho", loan: { address: tokenAddress, decimals: 6, symbol: "USDC" },
    collateral: { symbol: "WETH" }, executionGasWei: "100", winner, swaps,
    amounts: { debt: "10000000", donation: "800000", eachAgent: "50000", treasuryPayout: "50000",
      netSurplus: "1000000", costReserve: "100000" },
  };
}

function fixture() {
  let ms = Date.parse(timestamp);
  const state = { safe: first, balances: 0, scans: 0, headers: 0, down: false, balanceDown: false, suffix: 0, logs: [rawLog(first)] };
  const hash = (number) => hex(Number(number) + state.suffix);
  const source = {
    async safeBlock() {
      state.headers++;
      if (state.down) throw new Error("RPC outage");
      return { number: state.safe, hash: hash(state.safe) };
    },
    async blockHash(block) { return hash(block); },
    async settlements(from, to) {
      state.scans++;
      return state.logs.filter((log) => from <= log.blockNumber && log.blockNumber <= to);
    },
    async capture(log) { return capture(log); },
    async balances() {
      state.balances++;
      if (state.balanceDown) throw new Error("Balance unavailable");
      return { scout: { gas_balance_eth: "0.01" } };
    },
  };
  return { state, source, now: () => ms, advance: (delta) => { ms += delta; } };
}

function cacheFor(f, extra = {}) {
  return createDeskCache({ source: f.source, firstBlock: first, now: f.now, report: () => {}, ...extra });
}

test("coalesces refreshes and indexes new settlements without reader-driven RPC", async () => {
  const f = fixture();
  const cache = cacheFor(f);
  await Promise.all(Array.from({ length: 25 }, () => cache.refresh()));
  assert.equal(f.state.headers, 1);
  assert.equal(f.state.scans, 1);
  assert.equal(f.state.balances, 1);
  for (let i = 0; i < 25; i++) assert.equal(cache.snapshot().captures.length, 1);
  assert.equal(f.state.scans, 1);

  const next = rawLog(first + 1n, 2);
  f.state.logs.push(next, next); // Provider replay must not double-count one log.
  f.state.safe += 1n;
  f.advance(15_000);
  await cache.refresh();
  const view = cache.snapshot();
  assert.equal(view.captures[0].executor.tx_hash, next.transactionHash);
  assert.equal(view.captures.length, 2);
  assert.equal(view.ledger.lp.rebates.USDC, "1.6");
  assert.equal(f.state.scans, 2);
  assert.equal(f.state.balances, 1);

  f.advance(90_000);
  await cache.refresh();
  assert.equal(f.state.scans, 2);
  assert.equal(f.state.balances, 2);
});

test("bounds historical backfill and resumes from its persisted cursor", async () => {
  const f = fixture();
  f.state.safe = first + 7_501n;
  const folder = await mkdtemp(join(tmpdir(), "flashsquad-index-"));
  const options = { indexId: "test", statePath: join(folder, "ledger.json") };
  const cache = cacheFor(f, options);
  await cache.refresh();
  assert.equal(f.state.scans, 4);
  assert.equal(cache.snapshot().sources.chain, "catching_up");
  const rebuilt = cacheFor(f, options);
  await rebuilt.refresh();
  assert.equal(f.state.scans, 6);
  assert.equal(rebuilt.snapshot().sources.chain, "current");
  assert.equal(rebuilt.snapshot().captures.length, 1);
});

test("retains confirmed captures on outage and tracks balance freshness separately", async () => {
  const f = fixture();
  const cache = cacheFor(f);
  await cache.refresh();
  const good = cache.snapshot();
  f.advance(92_000);
  f.state.balanceDown = true;
  await cache.refresh();
  assert.equal(cache.snapshot().sources.chain, "current");
  assert.equal(cache.snapshot().sources.balances, "stale");
  assert.equal(cache.snapshot().ledger.agents[0].gas_balance_eth, "0.01");
  f.state.down = true;
  await cache.refresh();
  assert.equal(cache.snapshot().sources.chain, "stale");
  assert.deepEqual(cache.snapshot().captures, good.captures);
});

test("rebuilds when the safe block changes at the same height", async () => {
  const f = fixture();
  const cache = cacheFor(f);
  await cache.refresh();
  f.state.suffix++;
  f.state.logs = [rawLog(first, 3)];
  await cache.refresh();
  assert.equal(cache.snapshot().captures.length, 1);
  assert.match(cache.snapshot().captures[0].id, /-3$/);
});

test("keeps similarly named tokens separate and credits only the paid agent", () => {
  const old = capture(rawLog(first));
  const win = capture(rawLog(first + 1n), {
    winner: "sniper", tokenAddress: "0x000000000000000000000000000000000000000f", swaps: 3,
  });
  const view = buildDeskSnapshot([old, win], {}, empty, {});
  assert.equal(view.captures[0].selected_route, "combined");
  assert.equal(view.captures[0].split.find((item) => item.recipient === "sniper").amount, "0.05");
  assert.ok(!view.captures[0].split.some((item) => item.recipient === "scout"));
  assert.equal(view.captures[0].executor.cost_reserve.amount, "0.1");
  assert.deepEqual(Object.values(view.ledger.lp.rebates), ["0.8", "0.8"]);
  assert.equal(Object.keys(view.ledger.lp.rebates).length, 2);
  assert.equal(view.captures[0].borrower.health_factor, undefined);
});

test("accepts only typed, scrubbed telemetry and marks it stale independently", async (t) => {
  const f = fixture();
  const path = await telemetryFile(t, [scan, scan, { ...scan, ts: later, secret: "must-not-leak" },
    { ...scan, chainId: 1 }, { ...scan, kind: "toString" }, { ...scan, market: "bad" }, "{truncated"]);
  const cache = cacheFor(f, { telemetryReader: () => readTelemetry(path, f.now()) });
  await cache.refresh();
  const view = cache.snapshot();
  assert.equal(view.sources.worker, "current");
  assert.equal(view.activity.filter(({ kind }) => kind === "no_opportunity").length, 1);
  assert.ok(!JSON.stringify(view).includes("must-not-leak"));
  f.advance(300_000);
  await cache.refresh();
  assert.equal(cache.snapshot().sources.worker, "current");
  f.advance(1);
  await cache.refresh();
  assert.equal(cache.snapshot().sources.worker, "stale");
  assert.equal(cache.snapshot().sources.chain, "current");
});

test("reads a 4096-byte capture without adding it to activity", async (t) => {
  const transaction = "0x" + "AB".repeat(32);
  const event = { ...captureEvent, transaction };
  const line = JSON.stringify(event);
  const exactLimit = line.padEnd(4096);
  const path = await telemetryFile(t, [exactLimit]);
  const telemetry = await readTelemetry(path, Date.parse(later));
  assert.deepEqual(telemetry.captures, {
    [transaction.toLowerCase()]: { ...event, transaction: transaction.toLowerCase() },
  });
  assert.deepEqual(telemetry.activity, []);
  assert.equal(telemetry.last_scan, null);
  assert.equal(telemetry.updated_at, timestamp);
});

test("threads a settled capture's Sniper details into the desk snapshot", () => {
  const event = { ...captureEvent, capture: sniperCapture };
  const telemetry = parseTelemetry([JSON.stringify(event)], Date.parse(later));
  assert.deepEqual(telemetry.captures, { [event.transaction]: event });
  const [view] = buildDeskSnapshot([capture(rawLog(first))], {}, telemetry, {}).captures;
  assert.deepEqual(view.sniper.considered, [
    { route: "liquidation_only", amount: "170.1", selected: false },
    { route: "combined", amount: "273.6", selected: true },
  ]);
  assert.deepEqual(view.sniper.proposal, sniperCapture.proposal);
  assert.equal(view.sniper.reason, sniperCapture.reason);
});

test("reads a single considered quote with no Sniper proposal", () => {
  const event = { ...captureEvent, capture: { ...sniperCapture, combinedQuote: null,
    route: { mode: "LIQUIDATION_ALONE", routeId: "direct" },
    considered: [{ ...sniperCapture.considered[0], selected: true }],
    proposal: null, reason: "Liquidation alone was the only quote at 170.10 USDC" } };
  const telemetry = parseTelemetry([JSON.stringify(event)], Date.parse(later));
  assert.deepEqual(telemetry.captures, { [event.transaction]: event });
  const [view] = buildDeskSnapshot([capture(rawLog(first))], {}, telemetry, {}).captures;
  assert.equal(view.sniper.proposal, null);
  assert.equal(view.sniper.considered.length, 1);
});

for (const [reason, invalid] of [
  ["unknown top-level key", { ...scan, secret: "must-not-leak" }],
  ["line over 4096 bytes", JSON.stringify(captureEvent).padEnd(4097)],
  ["multibyte line over 4096 bytes",
    JSON.stringify({ ...captureEvent, ts: "Dec\u00a05\u00a02026 20:00:00 GMT" }).padEnd(4096)],
  ["invalid opportunity", { ...captureEvent, opportunity: opportunity.toUpperCase() }],
  ["capture payload on a non-capture event", { ...captureEvent, kind: "eligible" }],
  ["missing capture payload", { ...captureEvent, capture: undefined }],
  ["extra capture key", { ...captureEvent, capture: { ...captureEvent.capture, extra: true } }],
  ["invalid route mode", { ...captureEvent, capture: { ...captureEvent.capture, route: { ...captureEvent.capture.route, mode: "bad" } } }],
  ["invalid token decimals", { ...captureEvent, capture: { ...captureEvent.capture, token: { symbol: "USDC", decimals: 37 } } }],
  ["an overlong selection reason", { ...captureEvent, capture: { ...sniperCapture, reason: "a".repeat(161) } }],
  ["an invalid selection reason", { ...captureEvent, capture: { ...sniperCapture, reason: "Quote\n" } }],
  ["a string selected flag", { ...captureEvent, capture: { ...sniperCapture,
    considered: [sniperCapture.considered[0], { ...sniperCapture.considered[1], selected: "true" }] } }],
  ["a partial Sniper capture", { ...captureEvent, capture: { ...sniperCapture, proposal: undefined } }],
  ["a wrong-typed Sniper size", { ...captureEvent, capture: { ...sniperCapture,
    proposal: { ...sniperCapture.proposal, sizeBps: "20000" } } }],
]) {
  test(`rejects telemetry with ${reason}`, async (t) => {
    const path = await telemetryFile(t, [invalid]);
    assert.deepEqual(await readTelemetry(path, Date.parse(later)), { ...empty, captures: {} });
  });
}

test("dedupes activity by opportunity and kind using the newest timestamp", async (t) => {
  const old = { ...scan, kind: "eligible", opportunity };
  const newer = { ...old, market: "Aave v3", ts: later };
  const path = await telemetryFile(t, [newer, old, { ...old, kind: "approved" },
    { ...newer, opportunity: "b".repeat(32) }]);
  const { activity, last_scan } = await readTelemetry(path, Date.parse(later));
  assert.deepEqual(activity.map(({ ts, kind, message }) => [ts, kind, message.split(" · ")[0]]), [
    [later, "eligible", "Aave v3"], [later, "eligible", "Aave v3"], [timestamp, "approved", "Morpho"],
  ]);
  assert.deepEqual(last_scan, activity[0]);
});

test("indexes the newest settled capture per opportunity, then per transaction", async (t) => {
  const newest = { ...captureEvent, ts: later, transaction: hex(102) };
  const path = await telemetryFile(t, [
    newest, { ...captureEvent, transaction: hex(102), opportunity: "b".repeat(32) },
    captureEvent, { ...newest, ts: "2026-12-05T20:00:02.000Z", transaction: undefined },
    { ...captureEvent, transaction: undefined, opportunity: "c".repeat(32) },
  ]);
  const { captures } = await readTelemetry(path, Date.parse(later));
  assert.deepEqual(captures, { [hex(102)]: newest });
});

test("enriches only the matching receipt and retains its token label", async (t) => {
  const matched = capture(rawLog(first), { tokenAddress: "0x4ad57a5253b95c38a3f1f37d1224f6faa3bfc58f" });
  const unmatched = capture(rawLog(first + 1n));
  const records = [matched, unmatched];
  const plain = buildDeskSnapshot(records, {}, empty, {}).captures;
  const path = await telemetryFile(t, [captureEvent]);
  const telemetry = await readTelemetry(path, Date.parse(later));
  const [other, enriched] = buildDeskSnapshot(records, {}, telemetry, {}).captures;
  assert.deepEqual(other, plain[0]);
  assert.equal(JSON.stringify(other), JSON.stringify(plain[0]));
  assert.equal(enriched.debt.token, "mUSDC");
  assert.equal(enriched.borrower.health_factor, 1.002);
  assert.deepEqual(enriched.routes, {
    liquidation_only: { surplus: 170.1, legs: null, gas_eth: null },
    combined: { surplus: 273.6, legs: null, gas_eth: null },
  });
  assert.equal(enriched.selected_route, "combined");
  assert.equal(enriched.sniper.outcome, "proposed_better");
  assert.deepEqual(enriched.sniper.inference, {
    ran: true, changed_route: true, model: "Llama 3.3 70B · Workers AI",
    suggestion: "Sniper inference changed the selected route.",
  });
  for (const key of ["considered", "proposal", "reason"]) assert.equal(Object.hasOwn(enriched.sniper, key), false);

  const differentDecimals = { ...matched, loan: { ...matched.loan, decimals: 18 } };
  assert.deepEqual(buildDeskSnapshot([differentDecimals], {}, telemetry, {}).captures,
    buildDeskSnapshot([differentDecimals], {}, empty, {}).captures);
});

test("skips enrichment when decimals differ even if the symbol matches", async (t) => {
  // Receipt token displays as USDC with 18 decimals; telemetry says USDC with 6. Formatting with either would be wrong.
  const sameSymbol = capture(rawLog(first));
  sameSymbol.loan = { ...sameSymbol.loan, decimals: 18 };
  const path = await telemetryFile(t, [captureEvent]);
  const telemetry = await readTelemetry(path, Date.parse(later));
  const plain = buildDeskSnapshot([sameSymbol], {}, empty, {}).captures;
  assert.equal(plain[0].debt.token, "USDC");
  assert.deepEqual(buildDeskSnapshot([sameSymbol], {}, telemetry, {}).captures, plain);
});

test("enriches liquidation-only captures with a signed quote and no inference", async (t) => {
  const event = { ...captureEvent, capture: { ...captureEvent.capture, baselineQuote: "-500000", combinedQuote: null,
    route: { mode: "LIQUIDATION_ALONE", routeId: "direct" },
    inference: { ran: false, changedRoute: false, source: "rules" }, winner: "baseline" } };
  const path = await telemetryFile(t, [event]);
  const telemetry = await readTelemetry(path, Date.parse(later));
  const [enriched] = buildDeskSnapshot([capture(rawLog(first), { swaps: 2 })], {}, telemetry, {}).captures;
  assert.equal(enriched.routes.liquidation_only.surplus, -0.5);
  assert.equal(enriched.routes.combined, undefined);
  assert.equal(enriched.selected_route, "liquidation_only");
  assert.equal(enriched.sniper.outcome, null);
  assert.equal(enriched.sniper.inference, undefined);
});

test("shows signed minimum and complete fee alongside the cost reserve", () => {
  const record = capture(rawLog(first), { winner: "sniper", swaps: 1 });
  record.plan = { steps: 3, minimum: "100000", sniperWon: true };
  record.networkFeeWei = "150";
  record.pool = hex(9);
  const view = buildDeskSnapshot([record], {}, empty, {});
  const [settlement] = view.captures;
  assert.equal(settlement.selected_route, "combined");
  assert.equal(settlement.min_surplus.amount, "0.1");
  assert.equal(settlement.rebate_pool, hex(9));
  assert.equal(settlement.executor.network_fee_eth, "0.00000000000000015");
  assert.equal(view.ledger.network_fee_eth, settlement.executor.network_fee_eth);
  assert.equal(settlement.executor.cost_reserve.amount, "0.1");
});

test("gives Morpho fixture assets distinct, concise display labels", () => {
  const record = capture(rawLog(first), { tokenAddress: "0x4ad57a5253b95c38a3f1f37d1224f6faa3bfc58f" });
  record.collateral = { address: "0x3903f9044376358fb5a7f67681a21e95ba894032", symbol: "DEMO_CBTC", decimals: 18 };
  const regular = capture(rawLog(first + 1n));
  const view = buildDeskSnapshot([record, regular], {}, empty, {});
  assert.equal(view.captures[1].market, "mcbBTC/mUSDC");
  assert.equal(view.captures[1].surplus.token, "mUSDC");
  assert.deepEqual(Object.keys(view.ledger.lp.rebates).sort(), ["USDC", "mUSDC"]);
});

test("rejects an event whose transaction is present but malformed", async (t) => {
  const approved = { ...scan, kind: "approved", opportunity, ts: later };
  const path = await telemetryFile(t, [{ ...approved, transaction: 42 }, { ...approved, transaction: "0x12" }]);
  const telemetry = await readTelemetry(path, Date.parse(later));
  assert.deepEqual(telemetry.activity, []);
  assert.equal(telemetry.updated_at, null);
});

test("keeps the last scan even when forty newer events fill the activity list", async (t) => {
  const base = Date.parse(timestamp);
  const newer = Array.from({ length: 41 }, (_, index) => ({ ...scan, kind: "approved", opportunity: index.toString(16).padStart(32, "0"),
    ts: new Date(base + 1_000 + index).toISOString() }));
  const path = await telemetryFile(t, [scan, ...newer]);
  const telemetry = await readTelemetry(path, base + 60_000);
  // Scans and other events are capped separately (10 and 30), so newer approvals no longer push the scan out.
  assert.equal(telemetry.activity.filter(({ kind }) => kind === "approved").length, 30);
  assert.equal(telemetry.activity.filter(({ kind }) => kind === "no_opportunity").length, 1);
  assert.equal(telemetry.last_scan?.kind, "no_opportunity");
  assert.equal(telemetry.last_scan?.ts, timestamp);
});

test("states the worker's route order in the selection reason", async (t) => {
  const alternative = { ...captureEvent, capture: { ...captureEvent.capture, route: { mode: "LIQUIDATION_PLUS_ARB", routeId: "alternative-first" } } };
  for (const [event, phrase] of [[captureEvent, /buys in the sale pool/], [alternative, /buys in the alternative pool/]]) {
    const path = await telemetryFile(t, [event]);
    const telemetry = await readTelemetry(path, Date.parse(later));
    const [view] = buildDeskSnapshot([capture(rawLog(first), { tokenAddress: "0x4ad57a5253b95c38a3f1f37d1224f6faa3bfc58f" })], {}, telemetry, {}).captures;
    assert.match(view.selection_reason, phrase);
  }
});

test("the snapshot pins an Aave settlement that has left the 40 recent captures", () => {
  const aave = { ...capture(rawLog(first)), protocol: "Aave v3", swaps: 2 };
  const morpho = Array.from({ length: 45 }, (_, i) => capture(rawLog(first + 1n + BigInt(i))));
  const view = buildDeskSnapshot([aave, ...morpho], {}, empty, {});
  assert.equal(view.captures.length, 40);
  assert.ok(!view.captures.some((item) => item.executor.tx_hash === aave.hash));
  assert.equal(view.notable[0].tx_hash, aave.hash);
  assert.equal(view.notable[0].kind, "real_market");
});
