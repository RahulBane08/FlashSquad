import assert from "node:assert/strict";
import test from "node:test";
import { checkTopupRoles, planAgentTopup, runAgentTopup } from "../script/agent-topup.mjs";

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

test("the worker's top-up step reads on-chain roles and refuses to send off Anvil", async () => {
  const [scout, risk, executor, treasury] = ["1", "2", "3", "4"].map((digit) => `0x${digit.repeat(40)}`);
  const balances = { [executor]: 5n, [treasury]: 100n };
  const client = {
    getBlock: async () => ({ number: 7n }),
    getBalance: async ({ address }) => balances[address] ?? 0n,
    readContract: async ({ functionName }) => functionName === "strategy"
      ? { version: 1n, loan: `0x${"9".repeat(40)}` } : [scout, risk, executor, treasury],
  };
  const rule = { client, executor: `0x${"8".repeat(40)}`, strategyId: `0x${"a".repeat(64)}`, donorRole: "treasury",
    recipientRole: "executor", asset: "native", limits: { ...limits, donorFloor: 30n } };
  const preview = await runAgentTopup({ ...rule, chainId: 31337, loopback: true });
  assert.deepEqual([preview.donor, preview.recipient, preview.status, preview.amount], [treasury, executor, "TOPUP", 12n]);
  await assert.rejects(runAgentTopup({ ...rule, chainId: 84532, loopback: false, keys: {} }), /requires loopback Anvil/);
});
