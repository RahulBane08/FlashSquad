const cloudflareModel = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

const cases = new Map([
  ["alone", {
    decision: "liquidation",
    reason: "The sale alone cleared the surplus floor and the tested arbitrage leg did not improve the result.",
  }],
  ["combined", {
    decision: "combined",
    reason: "A deliberate pool skew let an additional swap raise surplus after its added cost reserve.",
  }],
]);

export function createRiskExplainer(env = process.env, fetchModel = fetch) {
  const local = env.FLASHSQUAD_LOCAL_AI === "1";
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = local ? env.FLASHSQUAD_LOCAL_AI_TOKEN : env.CLOUDFLARE_API_TOKEN;
  const cloudflare = !local && /^[a-f0-9]{32}$/i.test(account ?? "") && Boolean(token);
  const cache = new Map();

  async function explain({ decision, reason }) {
    const fallback = { source: "rules", summary: reason };
    if (!local && !cloudflare) return fallback;

    const endpoint = local
      ? "http://127.0.0.1:18081/v1/chat/completions"
      : `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${cloudflareModel}`;
    const schema = {
      type: "object",
      properties: { decision: { type: "string", enum: [decision] }, summary: { type: "string" } },
      required: ["decision", "summary"],
      additionalProperties: false,
    };
    try {
      const response = await fetchModel(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({
          ...(local && { model: "flashsquad-risk" }),
          messages: [
            { role: "system", content: "Explain the supplied test result in one plain-English sentence. Do not add facts, guarantees or numbers. Return only JSON with keys decision (copy the supplied value) and summary." },
            { role: "user", content: JSON.stringify({ decision, reason }) },
          ],
          max_tokens: 100,
          temperature: 0,
          stream: false,
          response_format: {
            type: "json_schema",
            json_schema: local ? { name: "explanation", strict: true, schema } : schema,
          },
        }),
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) return fallback;
      const body = await response.json();
      if (cloudflare && body.success !== true) return fallback;
      const content = local ? body.choices?.[0]?.message?.content : body.result?.response;
      const output = typeof content === "string" ? JSON.parse(content) : content;
      const summary = typeof output?.summary === "string" ? output.summary.trim() : "";
      if (output?.decision !== decision || summary.length < 12 || summary.length > 220 || /[0-9<>\r\n]/.test(summary)) {
        return fallback;
      }
      const usage = local ? body.usage : body.result?.usage;
      const inputTokens = usage?.prompt_tokens;
      const outputTokens = usage?.completion_tokens;
      const hasUsage = [inputTokens, outputTokens].every((tokens) => Number.isSafeInteger(tokens) && tokens >= 0);
      return {
        source: local ? "local-ai" : "workers-ai",
        summary,
        ...(hasUsage && { usage: { inputTokens, outputTokens } }),
      };
    } catch {
      return fallback;
    }
  }

  return function explainScenario(scenario) {
    const fixture = cases.get(scenario);
    if (!fixture) return null;
    if (!cache.has(scenario)) cache.set(scenario, explain(fixture));
    return cache.get(scenario);
  };
}
