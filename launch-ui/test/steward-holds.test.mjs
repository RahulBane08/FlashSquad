import test from "node:test";
import assert from "node:assert/strict";
import { applyHoldLogs, emptyHolds, holdActivity, stewardAddress, createHoldReader } from "../server/steward-holds.mjs";
import { createDeskCache } from "../server/index-cache.mjs";
import { buildDeskSnapshot } from "../server/desk-data.mjs";

const other = "0x1111111111111111111111111111111111111111";
const hash = (n) => `0x${String(n).padStart(64, "0")}`;
let index = 0;
const log = (txId, status, requester, timestamp, functionHash = "0xbd8fdac4") => ({ args: { txId: BigInt(txId), status, requester, functionHash }, transactionHash: hash(++index), logIndex: 0, blockNumber: BigInt(index), timestamp });
const rows = (logs) => holdActivity(applyHoldLogs(emptyHolds(), logs)).map(({ kind, message }) => [kind, message]);

test("a pending Steward request is a held row", () => {
  assert.deepEqual(rows([log(62, 1, stewardAddress, 1_700_000_000)]), [["steward_held", "Steward change held on chain for review (#62)"]]);
});
test("pending then cancelled adds the operator's cancel", () => {
  const out = holdActivity(applyHoldLogs(emptyHolds(), [log(62, 1, stewardAddress, 100), log(62, 4, stewardAddress, 200)]));
  assert.deepEqual(out.map((r) => [r.kind, r.message]), [["steward_held", "Operator cancelled held change #62"], ["steward_held", "Steward change held on chain for review (#62)"]]);
  assert.match(out[0].tx_hash, /^0x0+\d{1,2}$/);
  assert.equal(out[0].ts, "1970-01-01T00:03:20.000Z");
});
test("pending then completed adds the operator's approval", () => {
  assert.deepEqual(rows([log(63, 1, stewardAddress, 100), log(63, 5, stewardAddress, 200)])[0], ["steward_allowed", "Operator approved held change #63"]);
});
test("another requester's request and its outcome are ignored", () => {
  assert.deepEqual(rows([log(64, 1, other, 100), log(64, 5, other, 200), log(65, 4, other, 300)]), []);
});
test("an outcome carries across chunks via saved state", () => {
  const first = applyHoldLogs(emptyHolds(), [log(66, 1, stewardAddress, 100)]);
  const second = applyHoldLogs(first, [log(66, 5, other, 200)]);
  assert.equal(second.rows.length, 2);
});
test("rows join the desk activity under the Steward agent", () => {
  const state = applyHoldLogs(emptyHolds(), [log(62, 1, stewardAddress, Math.floor(Date.now() / 1000))]);
  const { activity } = buildDeskSnapshot([], {}, { activity: [], last_scan: null, updated_at: null }, {}, {}, holdActivity(state));
  assert.equal(activity[0].agent, "steward");
  assert.equal(activity[0].kind, "steward_held");
});
test("a failing read shows nothing and does not break the refresh", async () => {
  const cache = createDeskCache({ source: { safeBlock: async () => ({ number: 5n, hash: hash(1) }), blockHash: async () => hash(1), settlements: async () => [], balances: async () => ({}) },
    firstBlock: 1n, indexId: "t", holdReader: async () => { throw new Error("rpc down"); }, report: () => {} });
  await cache.refresh();
  assert.equal(cache.snapshot().activity.filter((row) => row.agent === "steward").length, 0);
  assert.equal(cache.snapshot().sources.chain, "current");
});
test("the reader scans from the first block in chunks of at most 10,000 blocks", async () => {
  const ranges = [];
  const client = { getBlock: async ({ blockTag, blockNumber }) => ({ number: blockTag ? 125n : blockNumber, timestamp: 100n }),
    getLogs: async ({ fromBlock, toBlock }) => { ranges.push([fromBlock, toBlock]); return []; } };
  const state = await createHoldReader("x", { firstBlock: 0n, client })(emptyHolds());
  assert.deepEqual(ranges, [[0n, 125n]]);
  assert.equal(state.cursor, "126");
  ranges.length = 0;
  const big = { ...client, getBlock: async () => ({ number: 25_000n }) };
  await createHoldReader("x", { firstBlock: 0n, client: big })(emptyHolds());
  assert.deepEqual(ranges, [[0n, 9999n], [10000n, 19999n], [20000n, 25000n]]);
});
test("the reader pairs a request with its outcome inside one chunk", async () => {
  const logs = [log(62, 1, stewardAddress), log(62, 4, other), log(70, 5, other)].map((entry, i) => ({ ...entry, blockNumber: BigInt(10 + i) }));
  const client = { getBlock: async ({ blockTag }) => (blockTag ? { number: 100n } : { timestamp: 100n }), getLogs: async () => logs };
  const state = await createHoldReader("x", { firstBlock: 0n, client })(emptyHolds());
  assert.deepEqual(state.rows.map((row) => row.message).sort(), ["Operator cancelled held change #62", "Steward change held on chain for review (#62)"]);
});

test("a Steward request for any other function is not shown as a hold", () => {
  assert.deepEqual(rows([log(80, 1, stewardAddress, 100, "0xdeadbeef"), log(80, 5, stewardAddress, 200, "0xdeadbeef")]), []);
  assert.equal(rows([log(81, 1, stewardAddress, 100, "0x04868df0")]).length, 1); // setStrategyEnabled
});
test("a hung hold read never blocks the refresh", async () => {
  let started = 0;
  const cache = createDeskCache({ source: { safeBlock: async () => ({ number: 5n, hash: hash(1) }), blockHash: async () => hash(1), settlements: async () => [], balances: async () => ({}) },
    firstBlock: 1n, indexId: "t2", holdReader: () => { started++; return new Promise(() => {}); }, report: () => {} });
  const outcome = await Promise.race([cache.refresh().then(() => "done"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 2_000))]);
  assert.equal(outcome, "done");
  assert.equal(started, 1);
  await cache.refresh(); // a second refresh does not start another read while one is in flight
  assert.equal(started, 1);
});
