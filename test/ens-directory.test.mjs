import assert from "node:assert/strict";
import test from "node:test";
import { verifyAgentIdentity } from "../script/ens-directory.mjs";

const [scout, risk, exec, treasury] = ["0x1", "0x2", "0xabc", "0x4"].map((n) => `0x${n.slice(2).padStart(40, "0")}`);
const ensClient = (records) => ({
  getBlockNumber: async () => 7n,
  getEnsAddress: async ({ name }) => records[name.split(".")[0]],
  getEnsText: async () => null,
});
const client = { readContract: async ({ functionName }) => {
  assert.equal(functionName, "recipients");
  return [scout, risk, exec, treasury];
} };
const check = (records) => verifyAgentIdentity({ ensClient: ensClient(records), client, executor: treasury, namespace: "flashsquad.eth" });

test("ENS names that match the executor's recipients pass", async () => {
  const directory = await check({ scout, risk, exec: exec.toUpperCase().replace("0X", "0x") });
  assert.equal(directory.exec.name, "exec.flashsquad.eth");
});

test("a swapped, missing or treasury address refuses to run", async () => {
  await assert.rejects(check({ scout: risk, risk: scout, exec }), /scout\.flashsquad\.eth resolves to 0x0+2, but the executor pays scout/);
  await assert.rejects(check({ scout, risk }), /exec\.flashsquad\.eth resolves to nothing/);
  await assert.rejects(check({ scout, risk, exec: treasury }), /executor pays exec at 0x0+abc/);
});
