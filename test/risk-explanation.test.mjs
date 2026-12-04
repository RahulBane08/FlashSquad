import assert from "node:assert/strict";
import test from "node:test";
import { createRiskExplainer } from "../script/risk-explanation.mjs";

const valid = { decision: "liquidation", summary: "The collateral sale alone cleared the surplus floor." };

test("only supported cases can request inference and concurrent callers share a request", async () => {
  let calls = 0;
  const explain = createRiskExplainer({ FLASHSQUAD_LOCAL_AI: "1", FLASHSQUAD_LOCAL_AI_TOKEN: "local-token" }, async (url, request) => {
    calls++;
    assert.equal(url, "http://127.0.0.1:18081/v1/chat/completions");
    assert.equal(request.headers.Authorization, "Bearer local-token");
    const { messages, max_tokens, response_format } = JSON.parse(request.body);
    assert.deepEqual(response_format.json_schema.schema.required, ["decision", "summary"]);
    assert.deepEqual(Object.keys(JSON.parse(messages[1].content)), ["decision", "reason"]);
    assert.equal(max_tokens, 100);
    return Response.json({
      choices: [{ message: { content: JSON.stringify(valid) } }],
      usage: { prompt_tokens: 99, completion_tokens: 27 },
    });
  });
  assert.equal(explain("unlisted"), null);
  const results = await Promise.all([explain("alone"), explain("alone")]);
  assert.deepEqual(results, Array(2).fill({
    source: "local-ai", summary: valid.summary, usage: { inputTokens: 99, outputTokens: 27 },
  }));
  assert.equal(calls, 1);
});

test("Workers AI uses the dedicated credentials and returns a labeled explanation", async () => {
  const explain = createRiskExplainer({
    CLOUDFLARE_ACCOUNT_ID: "e".repeat(32),
    CLOUDFLARE_API_TOKEN: "test-token",
  }, async (url, request) => {
    assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${"e".repeat(32)}/ai/run/@cf/meta/llama-3.3-70b-instruct-fp8-fast`);
    assert.equal(request.headers.Authorization, "Bearer test-token");
    assert.equal(request.redirect, "error");
    assert.ok(!request.body.includes("test-token"));
    assert.deepEqual(JSON.parse(request.body).response_format.json_schema.required, ["decision", "summary"]);
    return Response.json({ success: true, result: { response: valid } });
  });
  assert.deepEqual(await explain("alone"), { source: "workers-ai", summary: valid.summary });
});

test("wrong decisions, invalid output, missing configuration and provider errors fall back", async () => {
  const local = { FLASHSQUAD_LOCAL_AI: "1" };
  const fallback = await createRiskExplainer({}, () => assert.fail("unexpected request"))("alone");
  assert.equal(fallback.source, "rules");
  for (const content of [
    "invalid JSON",
    JSON.stringify({ ...valid, decision: "combined" }),
    JSON.stringify({ ...valid, summary: "This earns $100 on any pool." }),
  ]) {
    const explain = createRiskExplainer(local, async () =>
      Response.json({ choices: [{ message: { content } }] }));
    assert.deepEqual(await explain("alone"), fallback);
  }
  const offline = createRiskExplainer(local, async () => { throw new Error("unavailable"); });
  assert.deepEqual(await offline("alone"), fallback);
});
