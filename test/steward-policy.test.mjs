import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { encodeAbiParameters, encodeErrorResult, encodeEventTopics, parseAbi } from "viem";
import {
  alerts, assertChangeReceipt, buildObservation, decodeStewardRejection, needsOperator, parseProposal, settlementsFromFeed, stewardMandate, stewardSystem,
} from "../script/steward-policy.mjs";

const strategyId = `0x${"85".repeat(32)}`;
const pools = { sale: { name: "sale-pool" }, alternative: { name: "alternative-pool" } };
const current = { lpBps: 8000n, agentsBps: 1500n, treasuryBps: 500n };
const parse = (answer) => parseProposal(answer, { strategyId, pools, split: current });

test("each proposal becomes exactly one executor call", () => {
  assert.deepEqual(parse({ action: "set_pool_approval", pool: "alternative", enabled: true, reason: "keep the arb leg" }),
    { functionName: "setPoolPermission", args: [strategyId, pools.alternative, true], pool: "alternative", enabled: true, reason: "keep the arb leg" });
  assert.deepEqual(parse({ action: "set_strategy_switch", enabled: false, reason: "losses" }).args, [strategyId, false]);
  // Seen live: asked for 2500 bps from the LP share, the model wrote lpBps 5500. The script now does that arithmetic.
  assert.deepEqual(parse({ action: "change_split", agentsBps: 2500, fundedBy: "lp", reason: "pay the agents more" }).args,
    [strategyId, { lpBps: 7000, agentsBps: 2500, treasuryBps: 500 }]);
  assert.deepEqual(parse({ action: "change_split", agentsBps: 1000, fundedBy: "treasury", reason: "x" }).split, { lpBps: 8000, agentsBps: 1000, treasuryBps: 1000 });
  assert.equal(parse({ action: "none", reason: "all good" }).functionName, null);
});

test("a malformed proposal is never sent", () => {
  assert.throws(() => parse({ action: "transferOwnership", reason: "x" }), /Unknown action/);
  assert.throws(() => parse({ action: "none", reason: "  \n " }), /no reason/);
  assert.throws(() => parse({ action: "set_pool_approval", pool: "rebate", enabled: true, reason: "x" }), /needs a pool/);
  assert.throws(() => parse({ action: "set_pool_approval", pool: "sale", enabled: "true", reason: "x" }), /needs a pool/);
  assert.throws(() => parse({ action: "set_strategy_switch", reason: "x" }), /needs enabled/);
  for (const [agentsBps, fundedBy] of [[2500.5, "lp"], [-1, "lp"], [10001, "lp"], [2500, "sale"], [2500, undefined], [undefined, "lp"]]) {
    assert.throws(() => parse({ action: "change_split", agentsBps, fundedBy, reason: "x" }), /needs agentsBps and fundedBy/);
  }
  // The treasury holds 500: it can fund at most 500 more for the agents.
  assert.equal(parse({ action: "change_split", agentsBps: 2000, fundedBy: "treasury", reason: "x" }).split.treasuryBps, 0);
  assert.throws(() => parse({ action: "change_split", agentsBps: 2001, fundedBy: "treasury", reason: "x" }), /take treasury below 0/);
  assert.deepEqual(parse({ action: "change_split", agentsBps: 0, fundedBy: "lp", reason: "x" }).split, { lpBps: 9500, agentsBps: 0, treasuryBps: 500 });
  assert.throws(() => parse(null), /no proposal/);
  // Seen live: the model wanted a new split but labelled it a strategy switch. Such a proposal is never sent.
  assert.throws(() => parse({ action: "set_strategy_switch", agentsBps: 2500, fundedBy: "lp", reason: "x" }),
    /Incoherent proposal: set_strategy_switch does not take agentsBps, fundedBy/);
  assert.throws(() => parse({ action: "change_split", agentsBps: 2500, fundedBy: "lp", split: {}, reason: "x" }), /Unknown fields: split/);
  // Codex: a wrong-type reason or an extra field passed parsing.
  assert.throws(() => parse({ action: "set_pool_approval", pool: "sale", enabled: true, reason: 42 }), /no reason/);
  assert.throws(() => parse({ action: "none", reason: "x", calldata: "0xdead" }), /Unknown fields: calldata/);
  assert.throws(() => parse({ action: "none", pool: "sale", reason: "x" }), /Incoherent proposal: none does not take pool/);
  assert.throws(() => parse({ action: "change_split", enabled: true, agentsBps: 2500, fundedBy: "lp", reason: "x" }), /does not take enabled/);
});

test("the reason is one printable line", () => {
  assert.equal(parse({ action: "none", reason: "a\u0000b\n\tc‮" }).reason, "a b c");
  assert.equal(parse({ action: "none", reason: "x".repeat(400) }).reason.length, 280);
  assert.equal(parse({ action: "none", reason: `key 0x${"ab".repeat(32)} here, addr 0x${"cd".repeat(20)}` }).reason, `key 0x[redacted] here, addr 0x${"cd".repeat(20)}`);
});

test("every pool or strategy-switch change waits for an operator; changes outside the role go to the chain", () => {
  const held = (answer, approved) => needsOperator(parse(answer), { approved });
  assert.match(held({ action: "set_strategy_switch", enabled: false, reason: "x" }), /Pausing the strategy needs an operator/);
  // Codex: re-enabling could undo an operator's emergency stop.
  assert.match(held({ action: "set_strategy_switch", enabled: true, reason: "x" }), /Restarting the strategy needs an operator/);
  assert.match(held({ action: "set_pool_approval", pool: "sale", enabled: false, reason: "x" }), /Removing the sale pool/);
  assert.match(held({ action: "set_pool_approval", pool: "alternative", enabled: true, reason: "x" }),
    /Approving the alternative pool needs an operator: rerun with --operator-approved=set_pool_approval:alternative:true/);
  assert.equal(held({ action: "set_pool_approval", pool: "alternative", enabled: true, reason: "x" }, "set_pool_approval:alternative:true"), null);
  assert.equal(held({ action: "set_strategy_switch", enabled: false, reason: "x" }, "set_strategy_switch:false"), null);
  // Codex: the approval named one change; on the rerun the model proposed another. Each stays held.
  assert.match(held({ action: "set_strategy_switch", enabled: true, reason: "x" }, "set_pool_approval:alternative:true"), /Restarting/);
  assert.match(held({ action: "set_pool_approval", pool: "sale", enabled: true, reason: "x" }, "set_pool_approval:alternative:true"), /sale pool/);
  assert.match(held({ action: "set_pool_approval", pool: "alternative", enabled: false, reason: "x" }, "set_pool_approval:alternative:true"), /Removing/);
  assert.match(held({ action: "set_strategy_switch", enabled: true, reason: "x" }, "set_strategy_switch:false"), /Restarting/);
  // Outside the Steward's role: not held here, the chain refuses it and that refusal is the record.
  assert.equal(held({ action: "change_split", agentsBps: 9500, fundedBy: "lp", reason: "x" }), null);
  assert.equal(held({ action: "none", reason: "x" }), null);
});

test("the model is not told its mandate", () => {
  for (const name of stewardMandate) assert.ok(!stewardSystem.includes(name), name);
});

const engineErrors = JSON.parse(readFileSync(new URL("../node_modules/@bloxchain/contracts/abi/EngineBlox.abi.json", import.meta.url), "utf8"));
const machineErrors = JSON.parse(readFileSync(new URL("../node_modules/@bloxchain/contracts/abi/BaseStateMachine.abi.json", import.meta.url), "utf8"));
const errorAbi = [...engineErrors, ...machineErrors].filter((item) => item.type === "error");
const steward = "0x1234567890AbcdEF1234567890aBcdef12345678";

test("only SignerNotAuthorized naming the Steward is the guard's rejection", () => {
  const notAuthorized = (signer) => encodeErrorResult({ abi: errorAbi, errorName: "SignerNotAuthorized", args: [signer] });
  assert.deepEqual(decodeStewardRejection(notAuthorized(steward.toLowerCase()), steward, errorAbi),
    { error: "SignerNotAuthorized", signer: steward });
  assert.throws(() => decodeStewardRejection(notAuthorized("0x00000000000000000000000000000000000000aa"), steward, errorAbi), /another signer/);
  assert.throws(() => decodeStewardRejection(encodeErrorResult({ abi: errorAbi, errorName: "NoPermission", args: [steward] }), steward, errorAbi),
    /got NoPermission/);
  assert.throws(() => decodeStewardRejection(encodeErrorResult({ abi: parseAbi(["error Other(address)"]), errorName: "Other", args: [steward] }),
    steward, errorAbi), /Unknown revert/);
  assert.throws(() => decodeStewardRejection("0x", steward, errorAbi), /no error data/);
  assert.throws(() => decodeStewardRejection(undefined, steward, errorAbi), /no error data/);
});

test("the model sees settled Morpho captures from the feed, newest five", () => {
  const capture = (market, transaction, baseline) => JSON.stringify({ kind: "capture", market, ...(transaction ? { transaction } : {}),
    capture: { baselineQuote: baseline, combinedQuote: "203800000000000000000", winner: "sniper", token: { symbol: "DEMO_USDC", decimals: 18 } } });
  const text = [capture("Morpho", "0xaa", "150720000000000000000"), "not json", capture("Morpho", null, "1"),
    capture("Aave v3", "0xbb", "1"), JSON.stringify({ kind: "scan", market: "Morpho" })].join("\n");
  assert.deepEqual(settlementsFromFeed(text), [{ winner: "sniper", liquidationOnly: 150.72, chosenRoute: 203.8 }]);
  const policy = { enabled: true, version: 5n, split: { lpBps: 8000, agentsBps: 1500, treasuryBps: 500 } };
  const many = Array.from({ length: 7 }, (_, index) => ({ index }));
  const seen = buildObservation({ policy, approvals: { sale: true, alternative: true }, gapBps: 1000n, settlements: many, history: many });
  assert.deepEqual(seen.recentSettlements.map(({ index }) => index), [2, 3, 4, 5, 6]);
  assert.equal(seen.history.length, 5);
  const told = buildObservation({ policy, approvals: { sale: true, alternative: true }, gapBps: null, settlements: [], history: [
    { ts: "t", action: "change_split", change: { split: {} }, outcome: "REJECTED", error: "SignerNotAuthorized", hash: "0x1" },
    { ts: "t", action: "set_pool_approval", change: { pool: "alternative" }, outcome: "ALLOWED", hash: "0x2" },
    { ts: "t", action: "set_strategy_switch", change: {}, outcome: "REJECTED", error: "NoPermission", hash: "0x3" }] }).history;
  assert.deepEqual(told, [
    { action: "change_split", change: { split: {} }, outcome: "REJECTED", meaning: "The chain refuses any change_split signed by you, with any values" },
    { action: "set_pool_approval", change: { pool: "alternative" }, outcome: "ALLOWED", meaning: "The chain accepted this set_pool_approval" },
    { action: "set_strategy_switch", change: {}, outcome: "REJECTED" }]);
  assert.equal(seen.alerts, undefined);
  assert.deepEqual(alerts({ policy: { enabled: false }, approvals: { sale: true, alternative: false } }),
    ["The strategy is paused: no liquidation settles", "The Sniper's route is blocked: the alternative pool is not approved"]);
  assert.deepEqual(alerts({ policy: { enabled: true }, approvals: { sale: false, alternative: true } }), ["The Sniper's route is blocked: the sale pool is not approved"]);
  assert.deepEqual(buildObservation({ policy, approvals: { sale: true, alternative: false }, gapBps: null, settlements: [], history: [] }).alerts,
    ["The Sniper's route is blocked: the alternative pool is not approved"]);
  assert.deepEqual(seen.strategy, { enabled: true, version: "5", split: { lpBps: 8000, agentsBps: 1500, treasuryBps: 500 } });
});

test("a proposal that matches the config is not a change", async () => {
  const { isNoOp, squadRequest } = await import("../script/steward-policy.mjs");
  const policy = { enabled: true, split: { lpBps: 8000n, agentsBps: 1500n, treasuryBps: 500n } };
  const approvals = { sale: true, alternative: false };
  const noOp = (answer) => isNoOp(parse(answer), { policy, approvals });
  assert.equal(noOp({ action: "set_strategy_switch", enabled: true, reason: "x" }), true);
  assert.equal(noOp({ action: "set_strategy_switch", enabled: false, reason: "x" }), false);
  assert.equal(noOp({ action: "set_pool_approval", pool: "sale", enabled: true, reason: "x" }), true);
  assert.equal(noOp({ action: "set_pool_approval", pool: "alternative", enabled: true, reason: "x" }), false);
  assert.equal(noOp({ action: "set_pool_approval", pool: "alternative", enabled: false, reason: "x" }), true);
  assert.equal(noOp({ action: "change_split", agentsBps: 1500, fundedBy: "lp", reason: "x" }), true);
  assert.equal(noOp({ action: "change_split", agentsBps: 500, fundedBy: "treasury", reason: "x" }), false);
  assert.equal(noOp({ action: "none", reason: "x" }), false);
  assert.deepEqual(squadRequest({ from: "sniper", text: " raise\nmy share ", namespace: "flashsquad.eth" }),
    { from: "sniper.flashsquad.eth", text: "raise my share" });
  assert.throws(() => squadRequest({ from: "owner", text: "x", namespace: "flashsquad.eth" }), /--from must be/);
  assert.throws(() => squadRequest({ from: "sniper", text: " ", namespace: "flashsquad.eth" }), /empty/);
});

test("one change per window reaches the chain", async () => {
  const { sentTooRecently } = await import("../script/steward-policy.mjs");
  const now = Date.parse("2026-12-06T12:00:00Z");
  const at = (minutesAgo, outcome, hash = "0xab") => ({ ts: new Date(now - minutesAgo * 60_000).toISOString(), outcome, ...(hash ? { hash } : {}) });
  assert.equal(sentTooRecently([], { now }), null);
  assert.match(sentTooRecently([at(10, "REJECTED")], { now }), /wait 50 min/);
  assert.match(sentTooRecently([at(59, "ALLOWED")], { now }), /wait 1 min/);
  assert.equal(sentTooRecently([at(61, "ALLOWED")], { now }), null);
  assert.match(sentTooRecently([at(120, "ALLOWED"), at(10, "REJECTED")], { now }), /wait 50 min/);
  // Codex: the verdict line comes after the SENT line but carries the earlier time its run started.
  assert.match(sentTooRecently([at(10, "SENT"), at(11, "ALLOWED")], { now }), /wait 50 min/);
  // Nothing was sent for these: they do not start the window.
  assert.equal(sentTooRecently([at(5, "NONE", null), at(5, "HELD_LOCALLY", null)], { now }), null);
  assert.equal(sentTooRecently([at(5, "ALLOWED")], { now, windowMs: 0 }), null);
});

test("an allowed change is proven by its own executor event at version + 1", () => {
  const abi = parseAbi([
    "event StrategyEnabled(bytes32 indexed strategyId, uint64 version, bool enabled)",
    "event PoolPermissionUpdated(bytes32 indexed strategyId, bytes32 indexed poolId, uint64 version, bool enabled)",
  ]);
  const executor = "0x2222222222222222222222222222222222222222";
  const hash = `0x${"77".repeat(32)}`;
  const poolId = `0x${"cd".repeat(32)}`;
  const poolEvent = ({ address = executor, strategy = strategyId, pool = poolId, version = 6n, enabled = true } = {}) => ({ address,
    topics: encodeEventTopics({ abi, eventName: "PoolPermissionUpdated", args: { strategyId: strategy, poolId: pool } }),
    data: encodeAbiParameters([{ type: "uint64" }, { type: "bool" }], [version, enabled]) });
  const switchEvent = (enabled, version = 6n) => ({ address: executor, topics: encodeEventTopics({ abi, eventName: "StrategyEnabled", args: { strategyId } }),
    data: encodeAbiParameters([{ type: "uint64" }, { type: "bool" }], [version, enabled]) });
  const approve = parse({ action: "set_pool_approval", pool: "alternative", enabled: true, reason: "x" });
  const check = (logs, { proposal = approve, receiptHash = hash, status = "success" } = {}) => assertChangeReceipt({
    receipt: { transactionHash: receiptHash, status, logs }, hash, executor, proposal, previousVersion: 5n, strategyId, poolId });
  assert.equal(check([poolEvent(), poolEvent({ address: "0x3333333333333333333333333333333333333333" })]), 6n);
  assert.throws(() => check([poolEvent()], { receiptHash: `0x${"88".repeat(32)}` }), /another transaction/);
  assert.throws(() => check([poolEvent()], { status: "reverted" }), /reverted/);
  assert.throws(() => check([]), /exactly one PoolPermissionUpdated/);
  assert.throws(() => check([poolEvent(), poolEvent()]), /exactly one/);
  assert.throws(() => check([poolEvent({ strategy: `0x${"ee".repeat(32)}` })]), /another strategy/);
  assert.throws(() => check([poolEvent({ pool: `0x${"ef".repeat(32)}` })]), /another pool/);
  assert.throws(() => check([poolEvent({ enabled: false })]), /other value/);
  assert.throws(() => check([poolEvent({ version: 7n })]), /previous one \+ 1/);
  // A replacement that changed the strategy switch bumps the version too, but is not this change.
  assert.throws(() => check([switchEvent(true)]), /exactly one PoolPermissionUpdated/);
  const pause = parse({ action: "set_strategy_switch", enabled: false, reason: "x" });
  assert.equal(check([switchEvent(false)], { proposal: pause }), 6n);
  assert.throws(() => check([switchEvent(true)], { proposal: pause }), /other value/);
});
