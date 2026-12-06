import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { encodeAbiParameters, encodeErrorResult, encodeEventTopics, parseAbi, parseAbiParameters } from "viem";
import { assertAllowedReceipt, decodeGuardRejection } from "../script/governed-config-demo.mjs";

const errorAbi = JSON.parse(await readFile(new URL("../node_modules/@bloxchain/contracts/abi/BaseStateMachine.abi.json",
  import.meta.url), "utf8"));
const scout = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const executor = "0x2222222222222222222222222222222222222222";
const other = "0x3333333333333333333333333333333333333333";
const rejection = (account) => encodeErrorResult({ abi: errorAbi, errorName: "NoPermission", args: [account] });

test("decodes NoPermission for the scout", () => {
  assert.deepEqual(decodeGuardRejection(rejection(scout), scout), {
    error: "NoPermission", account: "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa",
  });
});

test("rejects empty revert data", () => {
  assert.throws(() => decodeGuardRejection("0x", scout), /empty revert data/);
});

test("rejects a different Bloxchain error", () => {
  const data = encodeErrorResult({ abi: errorAbi, errorName: "InvalidInitialization" });
  assert.throws(() => decodeGuardRejection(data, scout), /Expected NoPermission guard error/);
});

test("rejects NoPermission for a different address", () => {
  assert.throws(() => decodeGuardRejection(rejection(other), scout), /NoPermission account mismatch/);
});

test("rejects an unknown selector", () => {
  const data = encodeErrorResult({ abi: parseAbi(["error UnknownDemoError()"]), errorName: "UnknownDemoError" });
  assert.throws(() => decodeGuardRejection(data, scout), /Unknown guard error selector/);
});

const eventAbi = parseAbi([
  "event PoolPermissionUpdated(bytes32 indexed strategyId,bytes32 indexed poolId,uint64 version,bool enabled)",
]);
const strategyId = `0x${"ab".repeat(32)}`;
const poolId = `0x${"cd".repeat(32)}`;
const topicsFor = (strategy, pool) => encodeEventTopics({ abi: eventAbi, eventName: "PoolPermissionUpdated",
  args: { strategyId: strategy, poolId: pool } });
const topics = topicsFor(strategyId, poolId);
const previousVersion = 7n;
const update = (version, address = executor, { eventTopics = topics, enabled = true } = {}) => ({
  address, topics: eventTopics, data: encodeAbiParameters(parseAbiParameters("uint64, bool"), [version, enabled]),
});
const check = (status, logs) => assertAllowedReceipt({ receipt: { status, logs }, executor, previousVersion, strategyId, poolId });

test("accepts one executor event with the next version", () => {
  assert.equal(check("success", [update(8n), update(8n, other)]), 8n);
});

test("rejects a reverted setup receipt", () => {
  assert.throws(() => check("reverted", [update(8n)]), /Setup transaction must succeed/);
});

test("rejects a receipt with no events from the executor", () => {
  assert.throws(() => check("success", []), /Expected exactly one PoolPermissionUpdated event/);
  assert.throws(() => check("success", [update(8n, other)]), /Expected exactly one PoolPermissionUpdated event/);
});

test("rejects two events from the executor", () => {
  assert.throws(() => check("success", [update(8n), update(8n)]), /Expected exactly one PoolPermissionUpdated event/);
});

test("rejects an event whose version skipped an increment", () => {
  assert.throws(() => check("success", [update(9n)]), /version must increment by one/);
});

test("rejects an event for another strategy, another pool, or a disabled pool", () => {
  const otherId = `0x${"ef".repeat(32)}`;
  assert.throws(() => check("success", [update(8n, executor, { eventTopics: topicsFor(otherId, poolId) })]), /another strategy/);
  assert.throws(() => check("success", [update(8n, executor, { eventTopics: topicsFor(strategyId, otherId) })]), /another pool/);
  assert.throws(() => check("success", [update(8n, executor, { enabled: false })]), /keep the pool enabled/);
});
