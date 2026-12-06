import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { renameSync } from "node:fs";
import { accrue, billFor, callCostNumerator, emptyState, minimumPayment, readUsage, recoveryStep } from "../script/inference-billing.mjs";
import { meterAgent, usageRecorder } from "../script/inference-usage.mjs";
import { createWorkersAi } from "../script/scout-route-policy.mjs";

const llama = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

test("prices calls at Cloudflare's per-token list rates, exactly", () => {
  // 1M input tokens = $0.293, 1M output tokens = $2.253 (USDC base units x 1e6).
  assert.equal(callCostNumerator({ model: llama, inputTokens: 1_000_000, outputTokens: 0 }), 293_000n * 1_000_000n);
  assert.equal(callCostNumerator({ model: llama, inputTokens: 0, outputTokens: 1_000_000 }), 2_253_000n * 1_000_000n);
  assert.equal(callCostNumerator({ model: llama, inputTokens: 1200, outputTokens: 40 }), 441_720_000n);
  assert.equal(callCostNumerator({ model: "@cf/openai/gpt-oss-120b", inputTokens: 1000, outputTokens: 1000 }), 1_100_000_000n);
  assert.equal(callCostNumerator({ model: "@cf/unknown", inputTokens: 1, outputTokens: 1 }), null);
});

test("accrues only billed agents and known models; rounds once, up, at payment", () => {
  const entries = [
    { agent: "scout", model: llama, inputTokens: 1200, outputTokens: 40 },
    { agent: "scout", model: llama, inputTokens: 1200, outputTokens: 40 },
    { agent: "sniper", model: llama, inputTokens: 500, outputTokens: 10 },
    { agent: "steward", model: "@cf/openai/gpt-oss-120b", inputTokens: 9000, outputTokens: 900 },
    { agent: "scout", model: "@cf/unknown", inputTokens: 1, outputTokens: 1 },
  ];
  const state = accrue(emptyState(), entries);
  assert.deepEqual(state.owed, { scout: "883440000", sniper: "169030000" });
  assert.deepEqual(state.calls, { scout: 2, sniper: 1 });
  assert.equal(billFor(state.owed.scout, 10n ** 6n).due, 884n); // 883.44 base units rounds up to 884
});

test("pays the whole bill only when it reaches the minimum and the agent holds enough USDC", () => {
  const owed = String(minimumPayment * 1_000_000n);
  assert.deepEqual(billFor(owed, minimumPayment), { pay: minimumPayment, due: minimumPayment });
  assert.deepEqual(billFor(owed, minimumPayment - 1n), { pay: 0n, due: minimumPayment });
  assert.equal(billFor(String((minimumPayment - 1n) * 1_000_000n), 10n ** 9n).pay, 0n);
  assert.equal(billFor("-500000", 10n ** 9n).pay, 0n); // a sub-unit credit from rounding never pays out
});

test("reads only complete usage lines and resumes from the offset", () => {
  const file = join(mkdtempSync(join(tmpdir(), "usage-")), "u.ndjson");
  const line = (n) => JSON.stringify({ agent: "scout", model: llama, inputTokens: n, outputTokens: 1 });
  writeFileSync(file, `${line(1)}\nnot json\n${line(2)}\n{"agent":"scout","model":"${llama}","inputTokens":-1,"outputTokens":1}\n${line(3).slice(0, 10)}`);
  const first = readUsage(file, 0);
  assert.deepEqual(first.entries.map((e) => e.inputTokens), [1, 2]);
  assert.equal(first.skipped, 2);
  appendFileSync(file, `${line(3).slice(10)}\n`);
  const second = readUsage(file, first.nextOffset);
  assert.deepEqual(second.entries.map((e) => e.inputTokens), [3]);
  assert.deepEqual(readUsage(file, second.nextOffset).entries, []);
  assert.deepEqual(readUsage(join(file, "..", "missing"), 7), { entries: [], nextOffset: 0, ino: null, skipped: 0 });
  // A replacement file as long as the old one is still read from the start (its inode differs).
  const replacement = `${file}.new`;
  const fresh = [7, 8, 9, 10, 11, 12, 13, 14];
  writeFileSync(replacement, fresh.map((n) => `${line(n)}\n`).join(""));
  renameSync(replacement, file);
  assert.ok(fresh.length * line(7).length > second.nextOffset, "the replacement must be longer than the old offset");
  assert.deepEqual(readUsage(file, second.nextOffset, second.ino).entries.map((e) => e.inputTokens), fresh);
});

test("the model client reports usage per agent without changing its answer, even when recording throws", async () => {
  const body = { success: true, result: { response: { routeId: "direct" }, usage: { prompt_tokens: 120, completion_tokens: 9 } } };
  const fetchModel = async () => ({ ok: true, json: async () => body });
  const env = { FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "t" };
  const seen = [];
  const ai = createWorkersAi(env, fetchModel, Date.now, (usage) => seen.push(usage));
  const scout = meterAgent(ai, "scout");
  assert.deepEqual(await scout({ system: "S", user: {}, schema: {}, maxTokens: 9 }), { result: { routeId: "direct" }, outputTokens: 9 });
  assert.deepEqual(seen, [{ agent: "scout", model: llama, inputTokens: 120, outputTokens: 9 }]);
  await ai({ system: "S", user: {}, schema: {}, maxTokens: 9 }); // untagged calls are not billed to anyone
  assert.equal(seen.length, 1);
  const throwing = createWorkersAi(env, fetchModel, Date.now, () => { throw new Error("disk full"); });
  assert.deepEqual(await meterAgent(throwing, "sniper")({ system: "S", user: {}, schema: {}, maxTokens: 9 }), { result: { routeId: "direct" }, outputTokens: 9 });
  assert.equal(meterAgent(null, "scout"), null);
});

test("the usage recorder writes one line per call and swallows write failures", async () => {
  const lines = [];
  usageRecorder({ market: "Morpho", now: () => "T", append: async (_, text) => { lines.push(text); } })({ agent: "scout", model: llama, inputTokens: 5, outputTokens: 2 });
  assert.deepEqual(lines, [`${JSON.stringify({ ts: "T", agent: "scout", model: llama, market: "Morpho", inputTokens: 5, outputTokens: 2 })}\n`]);
  usageRecorder({ append: async () => { throw new Error("EACCES"); } })({ agent: "scout", model: llama, inputTokens: 1, outputTokens: 1 });
  await new Promise((resolve) => setImmediate(resolve)); // an unhandled rejection would fail the test run
});

test("an unconfirmed payment is never forgotten early, so the same calls are never billed twice", () => {
  assert.equal(recoveryStep({ receiptFound: true, nonceUsed: false, missedRuns: 9 }), "settle");
  // Nonce used but no receipt read: the payment may have mined, so it is never forgotten, however long it takes.
  for (const missedRuns of [0, 2, 5, 100]) assert.equal(recoveryStep({ receiptFound: false, nonceUsed: true, missedRuns }), "wait");
  // Nonce unused: rebroadcast the same bytes, forever (it could still mine, so it is never dropped).
  for (const missedRuns of [0, 5, 100]) assert.equal(recoveryStep({ receiptFound: false, nonceUsed: false, missedRuns }), "rebroadcast");
});

test("an async usage hook that rejects cannot crash the worker", async () => {
  const body = { success: true, result: { response: { routeId: "direct" }, usage: { prompt_tokens: 1, completion_tokens: 1 } } };
  const env = { FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "t" };
  const ai = createWorkersAi(env, async () => ({ ok: true, json: async () => body }), Date.now, async () => { throw new Error("EIO"); });
  assert.deepEqual(await meterAgent(ai, "risk")({ system: "S", user: {}, schema: {}, maxTokens: 9 }), { result: { routeId: "direct" }, outputTokens: 1 });
  await new Promise((resolve) => setImmediate(resolve)); // an unhandled rejection would fail the run
});

test("a call the model answered is billed even when its answer is unusable", async () => {
  const body = { success: true, result: { response: "not json {", usage: { prompt_tokens: 30, completion_tokens: 4 } } };
  const env = { FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "t" };
  const seen = [];
  const ai = createWorkersAi(env, async () => ({ ok: true, json: async () => body }), Date.now, (usage) => seen.push(usage));
  assert.equal(await meterAgent(ai, "scout")({ system: "S", user: {}, schema: {}, maxTokens: 9 }), null);
  assert.deepEqual(seen, [{ agent: "scout", model: llama, inputTokens: 30, outputTokens: 4 }]);
});
