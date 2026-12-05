import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics, erc20Abi } from "viem";
import { redeemInferencePayment, verifyInferencePayment } from "../script/agent-inference-payment.mjs";

const addr = (digit) => `0x${digit.repeat(40)}`;
const payment = { hash: `0x${"1".repeat(64)}`, token: addr("1"), payer: addr("2"), payee: addr("3"), amount: 7n, earliestBlock: 9n };
const receipt = { transactionHash: payment.hash, status: "success", blockNumber: 9n, from: payment.payer, to: payment.token,
  logs: [{ address: payment.token, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer",
    args: { from: payment.payer, to: payment.payee } }), data: encodeAbiParameters([{ type: "uint256" }], [7n]) }] };

test("inference payments require the actual payer, asset, amount and invoice window", () => {
  verifyInferencePayment(receipt, payment);
  assert.throws(() => verifyInferencePayment({ ...receipt, from: addr("4") }, payment), /wrong agent/);
  assert.throws(() => verifyInferencePayment({ ...receipt, to: addr("8") }, payment), /another token/);
  assert.throws(() => verifyInferencePayment(receipt, { ...payment, amount: 8n }), /does not match/);
  assert.throws(() => verifyInferencePayment({ ...receipt, blockNumber: 8n }, payment), /predates/);
  assert.throws(() => verifyInferencePayment({ ...receipt, status: "reverted" }, payment), /reverted/);
});

test("one payment can start at most one model request, including simultaneous claims", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "flashsquad-invoice-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let invocations = 0;
  const redeem = () => redeemInferencePayment({ directory, payment, explain: async () => {
    invocations++;
    return { source: "local-ai", summary: "The collateral sale had a positive margin." };
  } });
  const outcomes = await Promise.allSettled([redeem(), redeem()]);
  const [success] = outcomes.filter((outcome) => outcome.status === "fulfilled");
  const [rejected] = outcomes.filter((outcome) => outcome.status === "rejected");
  assert.equal(success.value.status, "DELIVERED");
  assert.match(rejected.reason.message, /already claimed/);
  await assert.rejects(redeem(), /already claimed/);
  assert.equal(invocations, 1);
});
