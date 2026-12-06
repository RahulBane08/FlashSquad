import test from "node:test";
import assert from "node:assert/strict";
import { buildDeskSnapshot } from "../server/desk-data.mjs";
import { decodePreference, preferenceView } from "../server/payment-preference.mjs";
import { encodePreference } from "../../script/ens-payment-preference.mjs";

const demo = "0x4aD57a5253B95C38A3f1f37D1224F6faA3BfC58f";
const usdc = "0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f";
const other = "0x1111111111111111111111111111111111111111";
const empty = { activity: [], last_scan: null, updated_at: null };

test("the on-chain record decodes and maps to roster groups", () => {
  const entries = decodePreference(encodePreference([{ chainId: 84532, token: demo }, { chainId: 84532, token: usdc }, { chainId: 84532, token: other }, { chainId: 1 }]));
  assert.equal(entries.length, 4);
  assert.deepEqual(preferenceView(entries), [
    { chain: "Base Sepolia", tokens: [{ text: "DEMO_USDC" }, { text: "USDC" }, { text: "0x1111…1111", address: true }] },
    { chain: "chain 1", tokens: [{ text: "native" }] },
  ]);
});

test("an empty or missing record shows nothing", () => {
  assert.equal(preferenceView([]), null);
  assert.equal(preferenceView(undefined), null);
});

test("the desk snapshot puts the preference on the agent that has one", () => {
  const preferences = { scout: decodePreference(encodePreference([{ chainId: 84532, token: demo }, { chainId: 84532, token: usdc }])) };
  const { config } = buildDeskSnapshot([], {}, empty, {}, preferences);
  const byId = Object.fromEntries(config.agents.map((agent) => [agent.id, agent]));
  assert.deepEqual(byId.scout.payment_preference, [{ chain: "Base Sepolia", tokens: [{ text: "DEMO_USDC" }, { text: "USDC" }] }]);
  assert.equal(byId.risk.payment_preference, null);
});
