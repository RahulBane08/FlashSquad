import assert from "node:assert/strict";
import test from "node:test";
import { notableSettlements } from "../server/notable.mjs";

const usdc = { address: "0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f", symbol: "USDC", decimals: 6 };
const record = (block, protocol, steps, surplus = 290_000n) => ({
  id: `84532-0x${String(block).padStart(64, "0")}-1`, hash: `0x${String(block).padStart(64, "0")}`, block: String(block), logIndex: 1,
  timestamp: new Date(Date.UTC(2026, 11, 6, 0, 0, block)).toISOString(), protocol, plan: { steps }, loan: usdc,
  amounts: { netSurplus: String(surplus) },
});

test("an Aave settlement older than the 40-capture window stays notable, ahead of any Morpho round", () => {
  const aave = record(1, "Aave v3", 2);
  const morpho = Array.from({ length: 60 }, (_, i) => record(100 + i, "Morpho", i % 3 === 0 ? 1 : 2));
  const rows = notableSettlements([...morpho, aave]);
  assert.equal(rows[0].tx_hash, aave.hash);
  assert.equal(rows[0].kind, "real_market");
  assert.equal(rows[0].title, "Real ETH price move: liquidated with an arbitrage leg");
  assert.equal(rows[0].surplus, "0.29 USDC");
});

test("Morpho keeps only the latest settlement of each route; every Aave one is kept, newest first", () => {
  const rows = notableSettlements([record(10, "Morpho", 1), record(11, "Morpho", 2), record(12, "Morpho", 1),
    record(13, "Morpho", 2), record(5, "Aave v3", 1), record(6, "Aave v3", 2)]);
  assert.deepEqual(rows.map((row) => [row.kind, Number(row.ts.slice(17, 19))]),
    [["real_market", 6], ["real_market", 5], ["route_combined", 13], ["route_alone", 12]]);
  assert.equal(rows[1].title, "Real ETH price move: liquidated");
});

test("the latest cancelled and approved Steward holds are pinned with their tx", () => {
  const holds = [
    { id: "h1", ts: "2026-12-06T10:00:00Z", message: "Operator cancelled held change #62", tx_hash: "0xaa" },
    { id: "h2", ts: "2026-12-06T10:05:00Z", message: "Operator approved held change #63", tx_hash: "0xbb" },
    { id: "h3", ts: "2026-12-06T10:10:00Z", message: "Steward change held on chain for review (#66)", tx_hash: "0xcc" },
    { id: "h4", ts: "2026-12-06T10:20:00Z", message: "Operator approved held change #66", tx_hash: "0xdd" },
  ];
  const rows = notableSettlements([], holds);
  assert.deepEqual(rows.map((row) => [row.kind, row.tx_hash]), [["hold_cancelled", "0xaa"], ["hold_approved", "0xdd"]]);
});

test("real-market rows are capped so route and hold rows still show", () => {
  const aave = Array.from({ length: 10 }, (_, i) => record(50 + i, "Aave v3", 2));
  const holds = [{ id: "h", ts: "2026-12-06T10:00:00Z", message: "Operator cancelled held change #1", tx_hash: "0xaa" }];
  const kinds = notableSettlements([...aave, record(10, "Morpho", 1), record(11, "Morpho", 2)], holds).map((row) => row.kind);
  assert.deepEqual(kinds, ["real_market", "real_market", "real_market", "real_market", "route_combined", "route_alone", "hold_cancelled"]);
});

test("a record without a surplus still lists, and a non-Morpho record never takes a Morpho route row", () => {
  const broken = { ...record(20, "Aave v3", 2), amounts: undefined };
  const other = record(30, "Liquidation strategy", 1);
  const rows = notableSettlements([broken, other, record(10, "Morpho", 1)], [{ id: "x", message: "Operator approved held change #2" }]);
  assert.equal(rows[0].surplus, null);
  assert.equal(rows.find((row) => row.kind === "route_alone").ts, record(10, "Morpho", 1).timestamp);
  assert.equal(rows.find((row) => row.kind === "hold_approved").id, "x");
});
