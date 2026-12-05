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

test("on Base Sepolia a top-up needs a fee cap and is skipped above it", async () => {
  const { custom, keccak256, parseTransaction } = await import("viem");
  const key = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
  const treasury = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  const executor = `0x${"3".repeat(40)}`;
  const balances = { [executor]: 5n, [treasury]: 10n ** 18n };
  let maxFeePerGas = 0n;
  const client = {
    getBlock: async () => ({ number: 7n }),
    getBalance: async ({ address }) => balances[address] ?? 0n,
    readContract: async ({ functionName, args }) => functionName === "strategy"
      ? { version: 1n, loan: `0x${"9".repeat(40)}` }
      : functionName === "getL1FeeUpperBound" ? (assert.equal(args[0], 36n), 1_000n)
      : functionName === "getOperatorFee" ? (assert.equal(args[0], 21_000n), 500n)
      : [`0x${"1".repeat(40)}`, `0x${"2".repeat(40)}`, executor, treasury],
    estimateFeesPerGas: async () => ({ maxFeePerGas, maxPriorityFeePerGas: 1n }),
    estimateGas: async () => 21_000n,
    waitForTransactionReceipt: async ({ hash }) => ({ status: "success", blockNumber: 8n, hash }),
  };
  const sent = [];
  const transport = custom({ request: async ({ method, params }) => {
    if (method === "eth_chainId") return "0x14a34";
    if (method === "eth_getTransactionCount") return "0x0";
    if (method === "eth_sendRawTransaction") {
      sent.push(params[0]);
      balances[executor] += 12n;
      return keccak256(params[0]);
    }
    throw new Error(`unexpected ${method}`);
  } });
  const rule = { client, transport, chainId: 84532, loopback: false, executor: `0x${"8".repeat(40)}`, strategyId: `0x${"a".repeat(64)}`,
    donorRole: "treasury", recipientRole: "executor", asset: "native", limits, keys: { treasury: key } };
  await assert.rejects(runAgentTopup(rule), /Base Sepolia with a fee cap/);
  maxFeePerGas = 101n;
  const capped = await runAgentTopup({ ...rule, feeCap: 100n });
  assert.deepEqual([capped.status, capped.maxFeePerGas, sent.length], ["FEE_CAP", 101n, 0]);
  maxFeePerGas = 100n;
  // Enough for execution gas + floor + amount (2,100,042 wei), short of the 1,500 wei Base posting and operator fees.
  balances[treasury] = 2_100_042n + 1_000n;
  await assert.rejects(runAgentTopup({ ...rule, feeCap: 100n }), /Donor would breach its gas reserve/);
  assert.equal(sent.length, 0);
  balances[treasury] = 10n ** 18n;
  const funded = await runAgentTopup({ ...rule, feeCap: 100n });
  assert.deepEqual([funded.status, funded.amount, funded.recipientBalanceAfter, sent.length], ["TOPUP_SENT", 12n, 17n, 1]);
  assert.deepEqual([parseTransaction(sent[0]).chainId, parseTransaction(sent[0]).maxFeePerGas], [84532, 100n]);
});

test("a failing funding rule is reported and later rules and the scan still run", async () => {
  const { runFundingRules } = await import("../script/agent-topup.mjs");
  const reports = [];
  const ran = [];
  const rules = [{ donorRole: "treasury", recipientRole: "executor" }, { donorRole: "scout", recipientRole: "risk" }];
  await runFundingRules(rules, async (rule) => {
    ran.push(rule.donorRole);
    if (rule.donorRole === "treasury") throw new Error("Donor would breach its gas reserve");
    return { status: "FUNDED", amount: 0n };
  }, (value) => reports.push(value));
  assert.deepEqual(ran, ["treasury", "scout"]);
  assert.deepEqual(reports, [{ status: "AGENT_FUNDING_FAILED", rule: "treasury->executor", error: "Donor would breach its gas reserve" }]);
});

test("a funding failure with no Error object or with an RPC URL is reported without the URL", async () => {
  const { runFundingRules } = await import("../script/agent-topup.mjs");
  const reports = [];
  const ran = [];
  const rules = [{ donorRole: "treasury", recipientRole: "executor" }, { donorRole: "owner", recipientRole: "treasury" },
    { donorRole: "scout", recipientRole: "risk" }];
  await runFundingRules(rules, async (rule) => {
    ran.push(rule.donorRole);
    if (rule.donorRole === "treasury") return Promise.reject(undefined);
    if (rule.donorRole === "owner") throw new Error("HTTP request failed. URL: https://base-sepolia.example/v2/key123?api_key=abc");
    return { status: "FUNDED", amount: 0n };
  }, (value) => reports.push(value));
  assert.deepEqual(ran, ["treasury", "owner", "scout"]);
  assert.deepEqual(reports, [
    { status: "AGENT_FUNDING_FAILED", rule: "treasury->executor", error: "undefined" },
    { status: "AGENT_FUNDING_FAILED", rule: "owner->treasury", error: "HTTP request failed. URL: <rpc-url>" },
  ]);
});
