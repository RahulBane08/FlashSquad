import assert from "node:assert/strict";
import test from "node:test";
import { createPublicClient, createWalletClient, custom, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "../script/fee-cap.mjs";

const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const to = `0x${"22".repeat(20)}`;
const cap = 16n;

// A fake Base Sepolia RPC. `fill` makes it answer eth_fillTransaction with both fee fields set,
// the path where viem skips its own fee estimate. It records what was broadcast.
function setup({ baseFee = 10n, tip = 4n, fill } = {}) {
  const sent = [];
  const transport = custom({
    async request({ method, params }) {
      switch (method) {
        case "eth_chainId": return toHex(baseSepolia.id);
        case "eth_getBlockByNumber": return { number: "0x1", hash: `0x${"33".repeat(32)}`, baseFeePerGas: toHex(baseFee),
          timestamp: "0x1", transactions: [], gasLimit: "0x1c9c380", gasUsed: "0x0" };
        case "eth_maxPriorityFeePerGas": return toHex(tip);
        case "eth_getTransactionCount": return "0x0";
        case "eth_estimateGas": return "0x5208";
        case "eth_fillTransaction":
          if (!fill) throw Object.assign(new Error("method not supported"), { code: -32601 });
          return { raw: "0x", tx: { ...params[0], type: "0x2", chainId: toHex(baseSepolia.id), nonce: "0x0", gas: "0x5208",
            maxFeePerGas: toHex(fill), maxPriorityFeePerGas: "0x1" } };
        case "eth_sendRawTransaction":
        case "eth_sendTransaction": sent.push({ method, params }); return `0x${"44".repeat(32)}`;
        default: throw new Error(`unexpected ${method}`);
      }
    },
  });
  const wallet = (signer) => createWalletClient({ account: signer, chain: baseSepolia, transport: cappedTransport(transport, cap) });
  return { sent, wallet };
}

test("a transaction at the cap is broadcast", async () => {
  const { sent, wallet } = setup(); // 10 x 1.2 + 4 = 16
  await wallet(account).sendTransaction({ to, value: 1n });
  assert.equal(sent.length, 1);
});

test("one wei above the cap never reaches the RPC", async () => {
  const { sent, wallet } = setup({ tip: 5n });
  await assert.rejects(wallet(account).sendTransaction({ to, value: 1n }), /Gas price 17 wei is above the 16 cap/);
  assert.equal(sent.length, 0);
});

test("explicit fee fields cannot bypass the cap", async () => {
  const { sent, wallet } = setup();
  await assert.rejects(wallet(account).sendTransaction({ to, value: 1n, maxFeePerGas: 17n, maxPriorityFeePerGas: 1n }), /17 wei is above/);
  await assert.rejects(wallet(account).sendTransaction({ to, value: 1n, gasPrice: 17n }), /17 wei is above/);
  assert.equal(sent.length, 0);
});

test("a node that fills in the fee cannot bypass the cap", async () => {
  const { sent, wallet } = setup({ fill: 60n });
  // viem scales the node's 60 by its 1.2 base-fee multiplier. Its own estimate here would be 16, which passes,
  // so a refusal at 72 shows the node-filled fee is what got checked.
  await assert.rejects(wallet(account).sendTransaction({ to, value: 1n }), /Gas price 72 wei is above the 16 cap/);
  assert.equal(sent.length, 0);
});

test("a node-signed transaction is checked too, and refused with no fee set", async () => {
  const { sent, wallet } = setup();
  const remote = account.address; // a bare address: viem sends eth_sendTransaction and lets the node sign
  await assert.rejects(wallet(remote).sendTransaction({ to, value: 1n, maxFeePerGas: 17n, maxPriorityFeePerGas: 1n }), /17 wei is above/);
  await wallet(remote).sendTransaction({ to, value: 1n, maxFeePerGas: 16n, maxPriorityFeePerGas: 1n });
  // With no fee fields, viem lets the node pick the fee (the SDK ERC20 helper does this): refused, not unchecked.
  await assert.rejects(wallet(remote).sendTransaction({ to, value: 1n }), /no fee set/);
  assert.equal(sent.length, 1);
});

test("every send method is checked or refused, including the transport's own request", async () => {
  const { sent, wallet } = setup({ tip: 5n }); // 17 > 16
  const client = wallet(account);
  const raw = await client.signTransaction(await client.prepareTransactionRequest({ to, value: 1n, maxFeePerGas: 17n, maxPriorityFeePerGas: 1n }));
  await assert.rejects(client.request({ method: "eth_sendRawTransactionSync", params: [raw] }), /17 wei is above/);
  await assert.rejects(client.transport.request({ method: "eth_sendRawTransaction", params: [raw] }), /17 wei is above/);
  await assert.rejects(client.request({ method: "wallet_sendTransaction", params: [{ to, maxFeePerGas: "0x11" }] }), /17 wei is above/);
  await assert.rejects(client.request({ method: "wallet_sendCalls", params: [{ calls: [] }] }), /not checked against the fee cap/);
  assert.equal(sent.length, 0);
});

test("a signed zero fee (a zero-fee fork) is under the cap, not missing", async () => {
  const { sent, wallet } = setup({ baseFee: 0n, tip: 0n });
  await wallet(account).sendTransaction({ to, value: 1n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n });
  assert.equal(sent.length, 1);
});
