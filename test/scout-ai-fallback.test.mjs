import assert from "node:assert/strict";
import test from "node:test";
import { quoteModularSize, selectModularSearch } from "../script/modular-scout.mjs";
import { createScoutRoutePolicy, createWorkersAi, routeIds } from "../script/scout-route-policy.mjs";

const block = { number: 42n, timestamp: 1000n, hash: "pinned" };
const bound = { chainId: 84532, strategyId: "0x" + "C".repeat(64), version: 3n };
const env = { FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "dummy" };
const ids = ["0x" + "a".repeat(64), "0x" + "b".repeat(64)];
const costs = { minimumNet: 5n, baseCost: 0n, combinedCost: 0n, arbInput: 10n, deadlineSeconds: 120n, loanBufferBps: 10n };

// Runs one route selection against a fake pool, then builds the plan the worker would simulate.
async function selectAndPlan(choose) {
  const simulated = [];
  const client = {
    readContract: async () => "0x64",
    simulateContract: async ({ args: [route] }) => {
      simulated.push(route);
      return { result: { debt: 100n, netSurplus: route.steps.length === 1 ? 10n : 12n } };
    },
  };
  const context = { ...bound, client, ids, loanFirst: true, block, keys: [{}, {}] };
  const search = await selectModularSearch(context, choose);
  const selected = await quoteModularSize(context, { borrower: "fixture", principal: 100n, seizedAssets: 120n }, costs, search);
  return { search, selected, simulated };
}

function assertRulesPlan({ search, selected, simulated }) {
  assert.equal(search.source, "rules");
  assert.deepEqual(search.hints, []);
  assert.deepEqual(search.routes, routeIds);
  assert.equal(simulated.length, routeIds.length); // every approved route is still simulated
  assert.ok(selected.trade, "a plan is still returned");
  assert.equal(selected.trade.principal, 101n);
}

test("a thrown fetch falls back to rules and the plan is still built", async () => {
  let attempts = 0;
  const choose = createScoutRoutePolicy(env, async () => { attempts++; throw new TypeError("fetch failed"); });
  assertRulesPlan(await selectAndPlan(choose));
  assert.equal(attempts, 1);
});

test("a model timeout falls back to rules and the plan is still built", async () => {
  let signal;
  const choose = createScoutRoutePolicy(env, async (_, options) => {
    signal = options.signal;
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  });
  assertRulesPlan(await selectAndPlan(choose));
  assert.ok(signal instanceof AbortSignal, "the call carries a timeout signal");
});

test("a fetch that hangs is aborted by the timeout and returns null instead of hanging", async () => {
  const ai = createWorkersAi(env, (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
  const started = Date.now();
  const keepAlive = setInterval(() => {}, 10); // AbortSignal.timeout timers are unref'd
  try {
    assert.equal(await ai({ system: "s", user: {}, schema: {}, maxTokens: 9, timeoutMs: 20 }), null);
  } finally { clearInterval(keepAlive); }
  assert.ok(Date.now() - started < 2_000);
});

test("a non-OK model response falls back to rules and the plan is still built", async () => {
  const choose = createScoutRoutePolicy(env, async () => new Response("rate limited", { status: 429 }));
  assertRulesPlan(await selectAndPlan(choose));
});

test("a daily cap of 0 never calls the model, falls back to rules and still plans", async () => {
  let requested = 0;
  const choose = createScoutRoutePolicy({ ...env, FLASHSQUAD_SCOUT_AI_DAILY_CALLS: "0" }, async () => { requested++; throw new Error("must not be called"); });
  assertRulesPlan(await selectAndPlan(choose));
  assert.equal(requested, 0);
});

test("once the daily cap is exhausted the next route selection uses rules and still plans", async () => {
  let requested = 0;
  const clock = Date.UTC(2026, 11, 5, 12);
  const choose = createScoutRoutePolicy({ ...env, FLASHSQUAD_SCOUT_AI_DAILY_CALLS: "1" }, async () => {
    requested++;
    return Response.json({ success: true, result: { response: { routeId: "sale-first" } } });
  }, () => clock);
  const first = await selectAndPlan(choose);
  assert.equal(first.search.source, "workers-ai"); // proves the cap, not the stub, causes the fallback below
  assertRulesPlan(await selectAndPlan(choose));
  assert.equal(requested, 1);
});
