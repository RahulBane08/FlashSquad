import assert from "node:assert/strict";
import test from "node:test";
import { acceptsPayment, decodePreference, demoPreference, encodeEntry, encodePreference } from "../script/ens-payment-preference.mjs";
import { toHex } from "viem";

// The ENSIP-31 spec's own example values (docs.ens.domains/ensip/31).
const ethUsdc = "0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const baseUsdc = "0x0001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const ethNative = "0x00010000010100";
const specRecord = "0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda0291300010000010100";

test("encodes the ENSIP-31 spec examples byte for byte", () => {
  assert.equal(toHex(encodeEntry({ chainId: 1, token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" })), ethUsdc);
  assert.equal(toHex(encodeEntry({ chainId: 8453, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" })), baseUsdc);
  assert.equal(toHex(encodeEntry({ chainId: 1 })), ethNative);
  assert.equal(encodePreference([{ chainId: 1, token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
    { chainId: 8453, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, { chainId: 1 }]), specRecord);
});

test("decodes the spec record in order, and round-trips the demo preference", () => {
  assert.deepEqual(decodePreference(specRecord), [
    { chainId: 1, token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
    { chainId: 8453, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
    { chainId: 1 }]);
  assert.deepEqual(decodePreference(encodePreference(demoPreference)), demoPreference);
  assert.deepEqual(decodePreference("0x"), []);
});

test("one malformed entry invalidates the whole record", () => {
  for (const bad of [specRecord.slice(0, -2), `${baseUsdc}00`, ethUsdc.replace("0x0001", "0x0002"),
    ethUsdc.replace("0x00010000", "0x00010001"), "0x0001000001011301",
    `0x00010000010113${"ab".repeat(19)}`, // a 19-byte address: complete, but not an EVM address
    "0x0001000002000100", // chain 1 zero-padded to two bytes: non-minimal
    "0x00010000072000000000000100"]) { // chain 2^53 + 1 would round to another chain
    assert.throws(() => decodePreference(bad), /Malformed payment-preference/, bad);
  }
});

test("accepts only a listed token on the listed chain; native entries never match a token", () => {
  const entries = decodePreference(specRecord);
  assert.equal(acceptsPayment(entries, { chainId: 8453, token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" }), true);
  assert.equal(acceptsPayment(entries, { chainId: 1, token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" }), false);
  assert.equal(acceptsPayment(entries, { chainId: 84532, token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" }), false);
  assert.equal(acceptsPayment([], { chainId: 1, token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" }), false);
  assert.equal(acceptsPayment([{ chainId: 1 }], { chainId: 1, token: "0x0000000000000000000000000000000000000000" }), false);
});
