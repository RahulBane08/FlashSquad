import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeskCache } from "../server/index-cache.mjs";
import { buildDeskSnapshot } from "../server/desk-data.mjs";
import { readTelemetry } from "../server/telemetry.mjs";

const hex = (value) => "0x" + Number(value).toString(16).padStart(64, "0");
const first = 100n;
const rawLog = (block, index = 0) => ({ transactionHash: hex(Number(block)), logIndex: index, blockNumber: block });
const empty = { activity: [], last_scan: null, updated_at: null };
const timestamp = "2026-12-05T20:00:00.000Z";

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

test("accepts only typed, scrubbed telemetry and marks it stale independently", async () => {
  const f = fixture();
  const folder = await mkdtemp(join(tmpdir(), "flashsquad-worker-"));
  const path = join(folder, "events.ndjson");
  const good = { chainId: 84532, market: "Morpho", kind: "no_opportunity", ts: timestamp, secret: "must-not-leak" };
  await writeFile(path, [good, good, { ...good, chainId: 1 }, { ...good, kind: "toString" }, { ...good, market: "bad" }]
    .map((record) => JSON.stringify(record)).join("\n") + "\n{truncated");
  const cache = cacheFor(f, { telemetryReader: () => readTelemetry(path, f.now()) });
  await cache.refresh();
  const view = cache.snapshot();
  assert.equal(view.sources.worker, "current");
  assert.equal(view.activity.filter(({ kind }) => kind === "no_opportunity").length, 1);
  assert.ok(!JSON.stringify(view).includes("must-not-leak"));
  f.advance(46_000);
  await cache.refresh();
  assert.equal(cache.snapshot().sources.worker, "stale");
  assert.equal(cache.snapshot().sources.chain, "current");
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
