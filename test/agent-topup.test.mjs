import assert from "node:assert/strict";
import test from "node:test";
import { checkTopupRoles, planAgentTopup } from "../script/agent-topup.mjs";

const limits = { lowBalance: 10n, targetBalance: 20n, donorFloor: 30n, maxTransfer: 12n };

test("top-ups require a low recipient balance and preserve the donor reserve and transfer cap", () => {
  const plan = (recipientBalance, donorBalance) => planAgentTopup({ ...limits, recipientBalance, donorBalance });
  assert.deepEqual(plan(10n, 100n), { status: "FUNDED", amount: 0n });
  assert.deepEqual(plan(7n, 30n), { status: "DONOR_RESERVE", amount: 0n });
  assert.deepEqual(plan(7n, 35n), { status: "TOPUP", amount: 5n });
  assert.deepEqual(plan(7n, 100n), { status: "TOPUP", amount: 12n });
  assert.deepEqual(plan(9n, 100n), { status: "TOPUP", amount: 11n });
});

test("the treasury can fund an agent but never receives a top-up", () => {
  checkTopupRoles("treasury", "executor");
  checkTopupRoles("scout", "risk");
  assert.throws(() => checkTopupRoles("executor", "treasury"), /recipient must be a different agent/);
  assert.throws(() => checkTopupRoles("risk", "risk"), /recipient must be a different agent/);
  assert.throws(() => checkTopupRoles("lp", "risk"), /Donor must be/);
});
