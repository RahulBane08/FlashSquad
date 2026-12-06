import assert from "node:assert/strict";
import test from "node:test";
import { cycleDecision, liquidateTopic, newLiquidations, repegCap, repegPlan } from "../script/demo-cycle-policy.mjs";

const minEth = 500_000_000_000_000n; // 0.0005 ETH
const funded = { owner: 10n ** 16n, executor: 10n ** 16n };

test("a position still waiting for the worker is left alone, whatever the balances", () => {
  assert.deepEqual(cycleDecision({ phase: "waiting", balances: funded, minEth }), { action: "wait" });
  assert.deepEqual(cycleDecision({ phase: "waiting", balances: { owner: 0n, executor: 0n }, minEth }), { action: "wait" });
  for (const phase of ["open", "borrow", "drop"]) assert.deepEqual(cycleDecision({ phase, balances: funded, minEth }), { action: "round" });
});

test("below 0.0005 ETH on the owner or the executor pauses; exactly 0.0005 does not", () => {
  assert.deepEqual(cycleDecision({ phase: "open", balances: { owner: minEth - 1n, executor: minEth }, minEth }), { action: "pause", low: ["owner"] });
  assert.deepEqual(cycleDecision({ phase: "open", balances: { owner: minEth, executor: minEth - 1n }, minEth }).low, ["executor"]);
  assert.equal(cycleDecision({ phase: "open", balances: { owner: minEth, executor: minEth }, minEth }).action, "round");
});

test("liquidations are counted once per transaction, only for this market and borrower", () => {
  const marketId = `0x${"d4".repeat(32)}`;
  const borrower = "0x80f78D0582769f2053DeFE1700962305E0Bea028";
  const borrowerTopic = `0x${"0".repeat(24)}80f78d0582769f2053defe1700962305e0bea028`;
  const caller = `0x${"0".repeat(24)}${"36".repeat(20)}`;
  const log = (hash, { topic = liquidateTopic, market = marketId, who = borrowerTopic } = {}) =>
    ({ transactionHash: hash, topics: [topic, market, caller, who] });
  const a = `0x${"aa".repeat(32)}`, b = `0x${"bb".repeat(32)}`;
  const logs = [log(a), log(a), log(b.toUpperCase().replace("0X", "0x")),
    log(`0x${"c1".repeat(32)}`, { topic: `0x${"ee".repeat(32)}` }),
    log(`0x${"c2".repeat(32)}`, { market: `0x${"d5".repeat(32)}` }),
    log(`0x${"c3".repeat(32)}`, { who: `0x${"0".repeat(24)}${"11".repeat(20)}` })];
  assert.deepEqual(newLiquidations({ logs, marketId, borrower, seen: new Set() }), [a, b]);
  assert.deepEqual(newLiquidations({ logs, marketId, borrower, seen: new Set([a]) }), [b]);
  assert.deepEqual(newLiquidations({ logs, marketId, borrower, seen: new Set([a, b]) }), []);
  // The configured market id may be checksummed or upper-case; logs carry lower-case topics.
  assert.deepEqual(newLiquidations({ logs, marketId: `0x${"D4".repeat(32)}`, borrower, seen: new Set() }), [a, b]);
});

test("an unfinished re-peg keeps re-pegging down to the target, not just under the cap", () => {
  assert.equal(repegCap({ capBps: 3_000n, targetGapBps: 1_000n, unfinished: false }), 3_000n);
  // A partial re-peg left 1523 bps: under the 3000 cap, but the next call still re-pegs because 1523 > 1001.
  assert.equal(repegCap({ capBps: 3_000n, targetGapBps: 1_000n, unfinished: true }), 1_001n);
});

test("every 3rd round, the first included, lifts the sale pool 200 bps above the alternative; the others keep cap and target", () => {
  const base = { every: 3n, liquidationOnlyBps: 200n, capBps: 3_000n, targetGapBps: 1_000n, unfinished: false };
  const plans = [0n, 1n, 2n, 3n, 4n, 5n, 6n].map((round) => repegPlan({ ...base, round }));
  assert.deepEqual(plans.map((plan) => plan.liquidationOnly), [true, false, false, true, false, false, true]);
  // Liquidation-only: re-peg from any gap above -199 bps up to -200 bps (sale pool above the alternative).
  assert.deepEqual(plans[0], { liquidationOnly: true, capBps: -199n, targetGapBps: -200n });
  assert.deepEqual(plans[1], { liquidationOnly: false, capBps: 3_000n, targetGapBps: 1_000n });
  // An unfinished usual re-peg still finishes down to its target; a liquidation-only round ignores that flag.
  assert.deepEqual(repegPlan({ ...base, round: 1n, unfinished: true }), { liquidationOnly: false, capBps: 1_001n, targetGapBps: 1_000n });
  assert.deepEqual(repegPlan({ ...base, round: 3n, unfinished: true }), plans[0]);
  // every = 0 turns liquidation-only rounds off.
  assert.equal(repegPlan({ ...base, every: 0n, round: 0n }).liquidationOnly, false);
});
