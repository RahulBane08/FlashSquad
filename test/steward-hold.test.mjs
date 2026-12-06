import assert from "node:assert/strict";
import { TxStatus } from "@bloxchain/sdk";
import test from "node:test";
import { GUARD_CONTROLLER_FUNCTION_SELECTORS as g, TxAction as A } from "@bloxchain/sdk";
import {
  approvePath, unionActions, heldOnchainEntry, heldSchemaActions, holdGrants, holdRelayRole, holdRequesterRole, holdReviewerRole, onchainHoldEnabled, pendingHolds,
} from "../script/steward-hold.mjs";
import { sentTooRecently } from "../script/steward-policy.mjs";

const pool = "0xbd8fdac4";
const strategy = "0x04868df0";
const heldSelectors = [pool, strategy];
const executor = "0x53Cd1E3Cf7c3Bb613a7a31eBA84F602De596C2D2";

test("the Steward may only request, and only the held selectors plus the time-lock handler", () => {
  const steward = holdGrants({ heldSelectors, timeLockSec: 86_400n }).filter(({ role }) => role === holdRequesterRole);
  assert.deepEqual(steward.map(({ selector }) => selector), [g.EXECUTE_WITH_TIMELOCK_SELECTOR, pool, strategy]);
  assert.ok(steward.every(({ actions }) => actions.length === 1 && actions[0] === A.EXECUTE_TIME_DELAY_REQUEST));
});

test("the operator approves and cancels but never requests; no role holds both sides of a meta-tx", () => {
  const grants = holdGrants({ heldSelectors, timeLockSec: 86_400n });
  const reviewer = grants.filter(({ role }) => role === holdReviewerRole);
  assert.ok(reviewer.every(({ actions }) => !actions.includes(A.EXECUTE_TIME_DELAY_REQUEST)));
  assert.deepEqual(reviewer.find(({ selector }) => selector === pool).actions, [A.EXECUTE_TIME_DELAY_APPROVE, A.EXECUTE_TIME_DELAY_CANCEL, A.SIGN_META_APPROVE]);
  for (const { actions } of grants) assert.ok(!(actions.includes(A.SIGN_META_APPROVE) && actions.includes(A.EXECUTE_META_APPROVE)));
  assert.ok(grants.filter(({ role }) => role === holdRelayRole).every(({ actions }) => actions.length === 1 && actions[0] === A.EXECUTE_META_APPROVE));
});

test("a short time-lock gets no early approval: no meta grants, no relay role", () => {
  const grants = holdGrants({ heldSelectors, timeLockSec: 900n });
  assert.equal(grants.filter(({ role }) => role === holdRelayRole).length, 0);
  assert.ok(grants.every(({ actions }) => !actions.includes(A.SIGN_META_APPROVE)));
  assert.ok(!heldSchemaActions(900n).includes(A.SIGN_META_APPROVE));
  assert.ok(heldSchemaActions(901n).includes(A.SIGN_META_APPROVE));
  // the re-registered schema keeps today's signed path
  assert.ok([A.SIGN_META_REQUEST_AND_APPROVE, A.EXECUTE_META_REQUEST_AND_APPROVE].every((a) => heldSchemaActions(900n).includes(a)));
});

test("approve directly from the release time on, early only with a long time-lock", () => {
  assert.equal(approvePath({ releaseTime: 1000n, now: 1000n, timeLockSec: 86_400n }), "direct");
  assert.equal(approvePath({ releaseTime: 1000n, now: 999n, timeLockSec: 86_400n }), "meta");
  assert.equal(approvePath({ releaseTime: 1000n, now: 999n, timeLockSec: 600n }), null);
});

test("only PENDING requests for a held selector on this executor count as Steward holds", () => {
  const record = (status, target, executionSelector) => ({ status, params: { target, executionSelector } });
  const records = [record(1, executor, pool), record(4, executor, pool), record(1, "0x27ed5cA81808249E3061cD739B0e0a6095C0F905", pool),
    record(1, executor, "0x763bc725"), record(1, executor.toLowerCase(), strategy.toUpperCase().replace("0X", "0x"))];
  assert.deepEqual(pendingHolds(records, { executor, heldSelectors }), [records[0], records[4]]);
});

test("a filed hold counts as a send for the change window", () => {
  const entry = { ts: new Date(10_000).toISOString(), ...heldOnchainEntry({ txId: 61n, requestTx: "0xabc" }) };
  assert.equal(entry.txId, "61");
  assert.match(sentTooRecently([entry], { now: 20_000, windowMs: 60_000 }), /wait/);
});

test("the on-chain hold is off unless FLASHSQUAD_STEWARD_ONCHAIN_HOLD=1", () => {
  assert.equal(onchainHoldEnabled({}), false);
  assert.equal(onchainHoldEnabled({ FLASHSQUAD_STEWARD_ONCHAIN_HOLD: "0" }), false);
  assert.equal(onchainHoldEnabled({ FLASHSQUAD_STEWARD_ONCHAIN_HOLD: "1" }), true);
});

test("schema actions are only ever widened: live actions kept, hold actions added", () => {
  assert.deepEqual(unionActions(0b100101n, [1, 2]), [0, 1, 2, 5]);
  assert.deepEqual(unionActions(0n, [3]), [3]);
});

test("a pending record from another requester is not a Steward hold", () => {
  const executor = "0x" + "e".repeat(40), selector = "0x12345678", steward = "0x" + "5".repeat(40);
  const rec = (requester) => ({ status: TxStatus.PENDING, params: { target: executor, executionSelector: selector, requester } });
  assert.equal(pendingHolds([rec(steward), rec("0x" + "6".repeat(40))], { executor, heldSelectors: [selector], requester: steward }).length, 1);
});
