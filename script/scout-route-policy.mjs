const model = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const routeIds = ["direct", "sale-first", "alternative-first"];

// One Workers AI client per process, shared by every agent, so they all count against the same daily cap.
// onUsage, if given, receives { agent, model, inputTokens, outputTokens } after each successful call, for inference
// billing. It runs after the answer is parsed and any error it throws is swallowed, so it never changes the result.
export function createWorkersAi(env = process.env, fetchModel = fetch, now = Date.now, onUsage = null) {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (env.FLASHSQUAD_SCOUT_AI !== "1" || !/^[a-f0-9]{32}$/i.test(account ?? "") || !token) return null;
  // Stay inside the Workers AI free tier, which resets at 00:00 UTC. Over the cap the worker uses rules.
  const dailyCalls = Number(env.FLASHSQUAD_SCOUT_AI_DAILY_CALLS ?? 500);
  if (!Number.isSafeInteger(dailyCalls) || dailyCalls < 0) throw new Error("FLASHSQUAD_SCOUT_AI_DAILY_CALLS must be a whole number");
  let day;
  let used = 0;

  // gpt-oss models take the Responses format (input/output) and get the schema in the instructions; every other model
  // keeps the chat format with a JSON-schema response. Scout and Sniper use the default model.
  return async ({ system, user, schema, maxTokens, timeoutMs = 6_000, model: chosen = model, agent }) => {
    const responses = chosen.startsWith("@cf/openai/gpt-oss");
    const today = Math.floor(now() / 86_400_000);
    if (today !== day) [day, used] = [today, 0];
    if (used >= dailyCalls) return null;
    used++;
    try {
      const response = await fetchModel(
        `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${chosen}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(responses ? {
            input: [{ role: "system", content: `${system} Reply with one JSON object matching this schema: ${JSON.stringify(schema)}` },
              { role: "user", content: JSON.stringify(user) }],
            reasoning: { effort: "low" },
            max_output_tokens: maxTokens,
          } : {
            messages: [{ role: "system", content: system }, { role: "user", content: JSON.stringify(user) }],
            max_tokens: maxTokens,
            temperature: 0,
            stream: false,
            response_format: { type: "json_schema", json_schema: schema },
          }),
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      if (!response.ok) return null;
      const body = await response.json();
      // Billed as soon as the model answers, whether or not the answer turns out usable.
      const tokens = responses ? body.result?.usage?.output_tokens : body.result?.usage?.completion_tokens;
      const input = responses ? body.result?.usage?.input_tokens : body.result?.usage?.prompt_tokens;
      if (onUsage && agent && body.success === true) {
        try {
          Promise.resolve(onUsage({ agent, model: chosen, inputTokens: Number.isSafeInteger(input) && input >= 0 ? input : 0,
            outputTokens: Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : 0 })).catch(() => {});
        } catch {}
      }
      const content = responses
        ? (body.result?.output ?? []).filter((item) => item?.type === "message").flatMap((item) => item.content ?? []).map((part) => part?.text ?? "").join("")
        : body.result?.response;
      const result = typeof content === "string" ? JSON.parse(content) : content;
      if (body.success !== true || !result || typeof result !== "object") return null;
      return { result, ...(Number.isSafeInteger(tokens) && tokens >= 0 ? { outputTokens: tokens } : {}) };
    } catch {
      return null;
    }
  };
}

export function createScoutRoutePolicy(env = process.env, fetchModel = fetch, now = Date.now, ai = createWorkersAi(env, fetchModel, now)) {
  if (!ai) return null;
  return async (signal) => {
    const answer = await ai({
      system: "Choose one route to simulate in a liquidation desk. Direct sale is always simulated. Choose direct when the absolute premium is less than 100 basis points. With a positive premium, collateral costs more in the alternative pool, so choose sale-first (buy in sale, sell in alternative). With a negative premium choose alternative-first. Return only the supplied JSON route ID.",
      user: signal,
      maxTokens: 36,
      schema: {
        type: "object", properties: { routeId: { type: "string", enum: routeIds } },
        required: ["routeId"], additionalProperties: false,
      },
    });
    if (!routeIds.includes(answer?.result.routeId)) return null;
    return { routeId: answer.result.routeId, ...(answer.outputTokens === undefined ? {} : { outputTokens: answer.outputTokens }) };
  };
}
