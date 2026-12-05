const model = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const routeIds = ["direct", "sale-first", "alternative-first"];

export function createScoutRoutePolicy(env = process.env, fetchModel = fetch, now = Date.now) {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (env.FLASHSQUAD_SCOUT_AI !== "1" || !/^[a-f0-9]{32}$/i.test(account ?? "") || !token) return null;
  // Stay inside the Workers AI free tier, which resets at 00:00 UTC. Over the cap the worker uses rules.
  const dailyCalls = Number(env.FLASHSQUAD_SCOUT_AI_DAILY_CALLS ?? 500);
  if (!Number.isSafeInteger(dailyCalls) || dailyCalls < 0) throw new Error("FLASHSQUAD_SCOUT_AI_DAILY_CALLS must be a whole number");
  let day;
  let used = 0;

  return async (signal) => {
    const today = Math.floor(now() / 86_400_000);
    if (today !== day) [day, used] = [today, 0];
    if (used >= dailyCalls) return null;
    used++;
    try {
      const response = await fetchModel(
        `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: [
              { role: "system", content: "Choose one route to simulate in a liquidation desk. Direct sale is always simulated. Choose direct when the absolute premium is less than 100 basis points. With a positive premium, collateral costs more in the alternative pool, so choose sale-first (buy in sale, sell in alternative). With a negative premium choose alternative-first. Return only the supplied JSON route ID." },
              { role: "user", content: JSON.stringify(signal) },
            ],
            max_tokens: 36,
            temperature: 0,
            stream: false,
            response_format: { type: "json_schema", json_schema: {
              type: "object", properties: { routeId: { type: "string", enum: routeIds } },
              required: ["routeId"], additionalProperties: false,
            } },
          }),
          redirect: "error",
          signal: AbortSignal.timeout(6_000),
        },
      );
      if (!response.ok) return null;
      const body = await response.json();
      const content = body.result?.response;
      const result = typeof content === "string" ? JSON.parse(content) : content;
      if (body.success !== true || !routeIds.includes(result?.routeId)) return null;
      const tokens = body.result?.usage?.completion_tokens;
      return { routeId: result.routeId, ...(Number.isSafeInteger(tokens) && tokens >= 0 ? { outputTokens: tokens } : {}) };
    } catch {
      return null;
    }
  };
}
