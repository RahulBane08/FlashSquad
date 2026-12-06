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
