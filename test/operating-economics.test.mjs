import assert from "node:assert/strict";
import test from "node:test";
import { operatingEconomics } from "../script/operating-economics.mjs";

const success = { hash: `0x${"1".repeat(64)}`, status: "SETTLED", network: "7", capture: "3",
  settlement: { gross: "100", lp: "72", agents: "18", treasury: "5", reserve: "5" } };
const failed = { hash: `0x${"2".repeat(64)}`, status: "REVERTED", network: "8", capture: "0" };
const window = { evidence: "replay", unit: "USDC micros", window: "sample", inference: "4", rpc: "3" };

test("funding can fail even when the desk retains a positive margin after LP payouts", () => {
  const winnerOnly = operatingEconomics({ ...window, attempts: [success] });
  assert.equal(winnerOnly.fundingBalance, 6n);
  assert.equal(winnerOnly.coversCosts, true);

  const includingRevert = operatingEconomics({ ...window, attempts: [success, failed] });
  assert.equal(includingRevert.failedNetwork, 8n);
  assert.equal(includingRevert.fundingBalance, -2n);
  assert.equal(includingRevert.retainedAfterLpAndCosts, 3n);
  assert.equal(includingRevert.coversCosts, false);
});

test("economics rejects duplicate receipts, reverted payouts and unbalanced settlements", () => {
  assert.throws(() => operatingEconomics({ ...window, attempts: [success, success] }), /Duplicate attempt/);
  assert.throws(() => operatingEconomics({ ...window, attempts: [{ ...failed, settlement: success.settlement }] }), /cannot pay/);
  const unbalanced = { ...success, settlement: { ...success.settlement, reserve: "6" } };
  assert.throws(() => operatingEconomics({ ...window, attempts: [unbalanced] }), /do not reconcile/);
});
