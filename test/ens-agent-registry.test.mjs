import assert from "node:assert/strict";
import test from "node:test";
import { registrationKey, registry } from "../script/ens-agent-registry.mjs";

test("builds the ENSIP-25 key byte for byte from the spec example (ERC-8004 registry, chain 1, agent 167)", () => {
  assert.equal(registrationKey({ chainId: 1, address: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" }, 167),
    "agent-registration[0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432][167]");
});

test("our registry on Ethereum Sepolia encodes chain 11155111 as three bytes", () => {
  assert.equal(registrationKey(registry, "7"), "agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][7]");
  assert.throws(() => registrationKey(registry, "7]"), /decimal integer/);
});

test("the on-chain registration file names the agent's ENS name and its registry entry", async () => {
  const { registrationURI } = await import("../script/ens-agent-registry.mjs");
  const uri = registrationURI("scout", "12020");
  assert.ok(uri.startsWith("data:application/json;base64,"));
  const file = JSON.parse(Buffer.from(uri.split(",")[1], "base64").toString("utf8"));
  assert.equal(file.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.deepEqual(file.services.find((s) => s.name === "ENS"), { name: "ENS", endpoint: "scout.flashsquad.eth", version: "v1" });
  assert.deepEqual(file.registrations, [{ agentId: 12020, agentRegistry: "eip155:11155111:0x8004A818BFB912233c491871b3d84c89A494BD9e" }]);
  assert.match(file.description, /Compares liquidation routes/);
});
