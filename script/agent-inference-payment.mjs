import assert from "node:assert/strict";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createPublicClient, erc20Abi, getAddress, http, parseAbi, parseEventLogs, zeroAddress } from "viem";
import { foundry } from "viem/chains";
import { modularAbi } from "./modular-scout.mjs";
import { createRiskExplainer } from "./risk-explanation.mjs";

const executorAbi = parseAbi(["function recipients() view returns (address scout,address risk,address executor,address treasury)"]);
const hashPattern = /^0x[0-9a-f]{64}$/i;
const json = (value) => JSON.stringify(value, (_, item) => typeof item === "bigint" ? String(item) : item, 2);

export function verifyInferencePayment(receipt, { hash, payer, payee, token, amount, earliestBlock }) {
  assert.equal(receipt.transactionHash, hash, "Receipt hash differs from the payment");
  assert.equal(receipt.status, "success", "Payment reverted");
  assert.ok(receipt.blockNumber >= earliestBlock, "Payment predates the invoice");
  assert.equal(getAddress(receipt.from), payer, "Payment came from the wrong agent");
  assert.equal(getAddress(receipt.to), token, "Payment used another token");
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer",
    logs: receipt.logs.filter((log) => getAddress(log.address) === token), strict: true });
  assert.equal(transfers.length, 1, "Expected one transfer for the invoice");
  assert.deepEqual(transfers[0].args, { from: payer, to: payee, value: amount }, "Payment does not match the invoice");
}

export async function redeemInferencePayment({ directory, payment, explain }) {
  const info = await lstat(directory);
  assert.ok(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0, "Invoice records must use an owner-only directory");
  assert.match(payment.hash, hashPattern, "Invalid payment hash");
  const file = join(directory, `${payment.hash.toLowerCase()}.json`);
  await writeFile(file, json({ ...payment, status: "REDEEMING" }), { flag: "wx", mode: 0o600 }).catch((error) => {
    if (error.code === "EEXIST") throw new Error("Payment already claimed");
    throw error;
  });
  const result = await explain();
  const state = result?.source === "workers-ai" || result?.source === "local-ai"
    ? { status: "DELIVERED", result } : { status: "MODEL_UNAVAILABLE" };
  const record = { ...payment, ...state };
  const temporary = `${file}.pending`;
  await writeFile(temporary, json(record), { flag: "wx", mode: 0o600 });
  await rename(temporary, file);
  return record;
}

async function main() {
  const [filename, mode] = process.argv.slice(2);
  assert.ok(filename && (process.argv.length === 3 || (process.argv.length === 4 && mode === "--redeem")),
    "Pass an inference invoice JSON file with optional --redeem");
  const { executor: target, strategyId, hash, amount: amountText, earliestBlock: from, payerRole, scenario } =
    JSON.parse(await readFile(filename, "utf8"));
  assert.match(strategyId, hashPattern, "Invalid strategy ID");
  assert.match(hash, hashPattern, "Invalid payment hash");
  assert.ok(typeof amountText === "string" && /^\d{1,36}$/.test(amountText) && BigInt(amountText) > 0n, "Invalid invoice amount");
  assert.ok(typeof from === "string" && /^\d{1,12}$/.test(from), "Specify the invoice's first valid block");
  assert.ok(payerRole === "scout" || payerRole === "executor", "Payment must come from Scout or Executor");
  assert.ok(scenario === "alone" || scenario === "combined", "Unknown inference scenario");
  const url = new URL(process.env.FLASHSQUAD_AGENT_RPC_URL ?? "http://127.0.0.1:8545");
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "Inference payment demo requires loopback Anvil");
  const client = createPublicClient({ transport: http(url.toString()) });
  assert.equal(await client.getChainId(), foundry.id, "Inference payment demo requires loopback Anvil");
  const executor = getAddress(target);
  const receipt = await client.getTransactionReceipt({ hash });
  const blockNumber = receipt.blockNumber;
  const [policy, [scout, risk, submitter]] = await Promise.all([
    client.readContract({ address: executor, abi: modularAbi, functionName: "strategy", args: [strategyId], blockNumber }),
    client.readContract({ address: executor, abi: executorAbi, functionName: "recipients", blockNumber }),
  ]);
  const token = getAddress(policy.loan);
  const payer = getAddress(payerRole === "scout" ? scout : submitter);
  const payee = getAddress(risk);
  assert.ok(policy.version > 0n && token !== zeroAddress && payer !== payee && payee !== zeroAddress, "Invalid on-chain invoice parties");
  const payment = { hash: hash.toLowerCase(), strategyId, blockNumber, earliestBlock: BigInt(from),
    payer, payee, token, amount: BigInt(amountText), scenario };
  verifyInferencePayment(receipt, payment);
  if (mode !== "--redeem") return console.log(json({ ...payment, status: "PAYMENT_VERIFIED" }));
  const directory = process.env.FLASHSQUAD_INFERENCE_RECORDS;
  assert.ok(directory, "Set FLASHSQUAD_INFERENCE_RECORDS to an owner-only directory");
  const explain = createRiskExplainer();
  console.log(json(await redeemInferencePayment({ directory, payment, explain: () => explain(scenario) })));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
