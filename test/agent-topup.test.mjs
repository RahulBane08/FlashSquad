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
  // A treasury that is also the Executor address would spend the outbox's nonce.
  client.readContract = async ({ functionName }) => functionName === "strategy"
    ? { version: 1n, loan: `0x${"9".repeat(40)}` } : [scout, risk, executor, executor];
  await assert.rejects(runAgentTopup({ ...rule, recipientRole: "scout", chainId: 31337, loopback: true }), /Donor shares the Executor address/);
});

test("on Base Sepolia a top-up needs a fee cap and is skipped above it", async () => {
  const { custom, keccak256, parseTransaction } = await import("viem");
  const key = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
  const treasury = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  const executor = `0x${"3".repeat(40)}`;
  const balances = { [executor]: 5n, [treasury]: 10n ** 18n };
  let maxFeePerGas = 0n;
  let confirmedNonce = 256;
  const client = {
    getBlock: async () => ({ number: 7n }),
    getBalance: async ({ address }) => balances[address] ?? 0n,
    readContract: async ({ functionName, args }) => functionName === "strategy"
      ? { version: 1n, loan: `0x${"9".repeat(40)}` }
      : functionName === "getL1FeeUpperBound" ? (assert.equal(args[0], 38n), 1_000n)
      : functionName === "getOperatorFee" ? (assert.equal(args[0], 21_000n), 500n)
      : [`0x${"1".repeat(40)}`, `0x${"2".repeat(40)}`, executor, treasury],
    estimateFeesPerGas: async () => ({ maxFeePerGas, maxPriorityFeePerGas: 1n }),
    estimateGas: async () => 21_000n,
    // Nonce 256 encodes in 3 bytes instead of 1, so a quote built with nonce 0 would be 2 bytes short (36 vs 38).
    getTransactionCount: async ({ blockTag }) => blockTag === "pending" ? 256 : confirmedNonce,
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
  // An earlier top-up is still pending (pending nonce 256, confirmed 255): nothing new is sent.
  confirmedNonce = 255;
  const pending = await runAgentTopup({ ...rule, feeCap: 100n });
  assert.deepEqual([pending.status, sent.length], ["DONOR_PENDING", 0]);
  confirmedNonce = 256;
  // Exactly execution gas 2,100,000 + floor 30 + amount 12 + Base posting 1,000 + operator 500 = 2,101,542 wei; one wei less is refused.
  balances[treasury] = 2_101_541n;
  await assert.rejects(runAgentTopup({ ...rule, feeCap: 100n }), /Donor would breach its gas reserve/);
  assert.equal(sent.length, 0);
  balances[treasury] = 2_101_542n;
  const funded = await runAgentTopup({ ...rule, feeCap: 100n });
  assert.deepEqual([funded.status, funded.amount, funded.recipientBalanceAfter, sent.length], ["TOPUP_SENT", 12n, 17n, 1]);
  assert.deepEqual([parseTransaction(sent[0]).chainId, parseTransaction(sent[0]).maxFeePerGas, parseTransaction(sent[0]).nonce], [84532, 100n, 256]);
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

test("a payout-token top-up must debit the donor by exactly the amount", async () => {
  const { custom, encodeAbiParameters, encodeEventTopics, erc20Abi, keccak256 } = await import("viem");
  const key = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
  const treasury = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  const executor = `0x${"3".repeat(40)}`;
  const token = `0x${"9".repeat(40)}`;
  const tokens = { [executor]: 5n, [treasury]: 100n };
  let surcharge = 1n;
  const client = {
    getBlock: async () => ({ number: 7n }),
    getBalance: async () => 10n ** 18n,
    readContract: async ({ functionName, args }) => functionName === "strategy" ? { version: 1n, loan: token }
      : functionName === "balanceOf" ? tokens[args[0]] ?? 0n
      : functionName === "getL1FeeUpperBound" || functionName === "getOperatorFee" ? 1n
      : [`0x${"1".repeat(40)}`, `0x${"2".repeat(40)}`, executor, treasury],
    getTransactionCount: async () => 0,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 100n, maxPriorityFeePerGas: 1n }),
    estimateContractGas: async () => 50_000n,
    waitForTransactionReceipt: async ({ hash }) => ({ status: "success", blockNumber: 8n, hash, logs: [{ address: token,
      topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: treasury, to: executor } }),
      data: encodeAbiParameters([{ type: "uint256" }], [12n]) }] }),
  };
  const transport = custom({ request: async ({ method, params }) => {
    if (method === "eth_chainId") return "0x14a34";
    if (method === "eth_sendRawTransaction") {
      tokens[executor] += 12n;
      tokens[treasury] -= 12n + surcharge;
      return keccak256(params[0]);
    }
    throw new Error(`unexpected ${method}`);
  } });
  const rule = { client, transport, chainId: 84532, loopback: false, executor: `0x${"8".repeat(40)}`, strategyId: `0x${"a".repeat(64)}`,
    donorRole: "treasury", recipientRole: "executor", asset: "payout", limits, keys: { treasury: key }, feeCap: 100n };
  await assert.rejects(runAgentTopup(rule), (error) => error.code === "ERR_ASSERTION" && /87n/.test(error.message) && /88n/.test(error.message));
  Object.assign(tokens, { [executor]: 5n, [treasury]: 100n });
  surcharge = 0n;
  const funded = await runAgentTopup(rule);
  assert.deepEqual([funded.status, funded.amount, tokens[treasury]], ["TOPUP_SENT", 12n, 88n]);
});
