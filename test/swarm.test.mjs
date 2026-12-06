import assert from "node:assert/strict";
import test from "node:test";
import { createWorkersAi } from "../script/scout-route-policy.mjs";
import { quoteModularSize, readPoolSignal } from "../script/modular-scout.mjs";
import { createBackgroundAgent, createScoutPriorityPolicy, createSniperPolicy, planCandidates, scoutHints, scoutInputKey,
  sniperHints, sniperInputKey } from "../script/swarm.mjs";

const binding = { chainId: 84532, strategyId: "0x" + "c".repeat(64), version: 3n, blockNumber: 42n };
const env = { FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "dummy" };
const reply = (response) => Response.json({ success: true, result: { response, usage: { completion_tokens: 9 } } });
const position = (n, debt) => ({ borrower: `0x${n.toString(16).padStart(40, "0")}`, key: `pool|market|${n}|log:${n}`,
  debt, sizes: [{ principal: debt, seizedAssets: debt * 2n }] });

test("a background agent never blocks the caller and serves a result only for the input it saw", async () => {
  let calls = 0;
  let release;
  let clock = 0;
  const errors = [];
  const agent = createBackgroundAgent({
    produce: (input) => { calls++; return input.fail ? Promise.reject(new Error("model down")) : new Promise((done) => { release = () => done(`ranked ${input.id}`); }); },
    keyOf: ({ id }) => id, minIntervalMs: 1_000, now: () => clock, onError: (error) => errors.push(error.message),
  });
  agent.observe({ id: "a" });
  assert.equal(agent.latest({ id: "a" }), null); // returned before the model answered
  agent.observe({ id: "a" });
  clock = 2_000;
  agent.observe({ id: "z" });
  assert.equal(calls, 1); // one call in flight at a time, even past the interval
  release();
  await agent.settled();
  assert.equal(agent.latest({ id: "a" }), "ranked a");
  assert.equal(agent.latest({ id: "b" }), null); // stale for any other input
  clock = 5_000;
  agent.observe({ id: "a" });
  assert.equal(calls, 1); // same input: reused, not recomputed
  clock = 5_500;
  agent.observe({ id: "b" });
  assert.equal(calls, 2);
  release();
  await agent.settled();
  clock = 5_900;
  agent.observe({ id: "c", fail: true });
  assert.equal(calls, 2); // throttled: less than minIntervalMs since the last call
  clock = 7_000;
  agent.observe({ id: "c", fail: true });
  await agent.settled();
  assert.deepEqual(errors, ["model down"]);
  assert.equal(agent.latest({ id: "c" }), null); // a failed call serves nothing for its input
  assert.equal(agent.latest({ id: "b" }), "ranked b");
});

test("the Scout input key changes with any position state but not with the block", () => {
  const positions = [position(1, 10n), position(2, 20n)];
  const key = scoutInputKey({ binding, positions });
  assert.equal(scoutInputKey({ binding: { ...binding, blockNumber: 99n }, positions: [...positions].reverse() }), key);
  assert.notEqual(scoutInputKey({ binding, positions: [positions[0], { ...positions[1], key: "pool|market|2|log:9" }] }), key);
  assert.notEqual(scoutInputKey({ binding: { ...binding, version: 4n }, positions }), key);
  assert.notEqual(scoutInputKey({ binding, positions: positions.slice(1) }), key);
});

test("Scout maps model indexes to borrowers and rejects sizes outside the menu", async () => {
  const answers = [{ order: [2, 0, 2, 7, -1], sizeBps: 5000 }, { order: [0], sizeBps: 1234 }, { order: "0", sizeBps: 5000 }];
  let sent;
  const scout = createScoutPriorityPolicy(createWorkersAi(env, async (_, options) => {
    sent = JSON.parse(options.body);
    return reply(answers.shift());
  }));
  const positions = [position(1, 10n), position(2, 20n), position(3, 30n)].map((p) => ({ ...p, collateral: 1n, healthFactorBps: 9_000n }));
  const ranked = await scout({ binding, positions });
  assert.deepEqual(ranked, { order: [positions[2].borrower, positions[0].borrower], sizeBps: 5000, outputTokens: 9 });
  assert.ok(!sent.messages[1].content.includes(positions[0].borrower)); // the model sees indexes, not addresses
  assert.equal(await scout({ binding, positions }), null);
  assert.equal(await scout({ binding, positions }), null);
});

test("a gpt-oss call uses the Responses format; the default model call is unchanged", async () => {
  const sent = [];
  const ai = createWorkersAi(env, async (url, options) => {
    sent.push({ url, body: JSON.parse(options.body) });
    if (url.endsWith("gpt-oss-120b")) {
      return Response.json({ success: true, result: { output: [{ type: "reasoning", content: [{ text: "thinking" }] },
        { type: "message", content: [{ type: "output_text", text: '{"action":"none",' }, { type: "output_text", text: '"reason":"ok"}' }] }],
        usage: { output_tokens: 31 } } });
    }
    return reply({ routeId: "direct" });
  });
  const schema = { type: "object" };
  assert.deepEqual(await ai({ system: "S", user: { a: 1 }, schema, maxTokens: 9, model: "@cf/openai/gpt-oss-120b" }), { result: { action: "none", reason: "ok" }, outputTokens: 31 });
  assert.deepEqual(sent[0].body, { input: [{ role: "system", content: 'S Reply with one JSON object matching this schema: {"type":"object"}' },
    { role: "user", content: '{"a":1}' }], reasoning: { effort: "low" }, max_output_tokens: 9 });
  assert.deepEqual(await ai({ system: "S", user: { a: 1 }, schema, maxTokens: 9 }), { result: { routeId: "direct" }, outputTokens: 9 });
  assert.match(sent[1].url, /llama-3.3-70b-instruct-fp8-fast$/);
  assert.deepEqual(Object.keys(sent[1].body), ["messages", "max_tokens", "temperature", "stream", "response_format"]);
});

test("Scout and Sniper share one daily model cap", async () => {
  let requested = 0;
  const ai = createWorkersAi({ ...env, FLASHSQUAD_SCOUT_AI_DAILY_CALLS: "2" }, async (_, options) => {
    requested++;
    return reply(JSON.parse(options.body).max_tokens === 40 ? { routeId: "sale-first", sizeBps: 20000 } : { order: [0], sizeBps: 10000 });
  });
  const sniper = createSniperPolicy(ai);
  const scout = createScoutPriorityPolicy(ai);
  const positions = [{ ...position(1, 10n), collateral: 1n, healthFactorBps: 1n }];
  assert.ok(await scout({ binding, positions }));
  assert.ok(await sniper({ binding, premiumBps: 300n }));
  assert.equal(await scout({ binding, positions }), null);
  assert.equal(await sniper({ binding, premiumBps: 300n }), null);
  assert.equal(requested, 2);
});

test("the baseline always quotes the eight largest positions and Scout only adds", () => {
  const opportunities = Array.from({ length: 10 }, (_, index) => position(index + 1, BigInt(100 - index)));
  const baseline = planCandidates({ opportunities, current: binding });
  assert.deepEqual(baseline.map(({ agent }) => agent), Array(8).fill("baseline"));
  const baselineKeys = baseline.map(({ key }) => key);
  const ranking = { order: [opportunities[9].borrower, opportunities[0].borrower, opportunities[8].borrower], sizeBps: 5000 };
  const input = { binding, positions: opportunities };
  const plan = planCandidates({ opportunities, current: binding, partialSizes: true, hints: scoutHints(ranking, input) });
  assert.deepEqual(plan.slice(0, 8).map(({ key }) => key), baselineKeys);
  // Budget of two quotes: the tenth position at full size, then its half-size partial.
  assert.deepEqual(plan.slice(8).map(({ key, sizes, agent }) => [key, sizes[0].principal, agent]),
    [[opportunities[9].key, 91n, "scout"], [opportunities[9].key, 45n, "scout"]]);

  const noPartial = planCandidates({ opportunities, current: binding, hints: scoutHints(ranking, input) });
  assert.deepEqual(noPartial.slice(8).map(({ key }) => key), [opportunities[9].key, opportunities[8].key]);
  const fullOnly = scoutHints({ ...ranking, sizeBps: 10000 }, input);
  assert.equal(planCandidates({ opportunities, current: binding, partialSizes: true, hints: fullOnly }).length, 10);
});

test("Scout hints from an old snapshot or an older position state add nothing", () => {
  const opportunities = Array.from({ length: 9 }, (_, index) => position(index + 1, BigInt(100 - index)));
  const hint = { agent: "scout", binding, borrower: opportunities[8].borrower, state: opportunities[8].key, sizeBps: 10000 };
  const count = (hints) => planCandidates({ opportunities, current: binding, hints }).length;
  assert.equal(count([hint]), 9);
  assert.equal(count([{ ...hint, borrower: hint.borrower.toUpperCase().replace("0X", "0x") }]), 9);
  assert.equal(count([{ ...hint, state: "pool|market|9|log:1" }]), 8);
  assert.equal(count([{ ...hint, binding: { ...binding, blockNumber: 36n } }]), 8);
  assert.equal(count([{ ...hint, binding: { ...binding, version: 2n } }]), 8);
  assert.equal(count([{ ...hint, borrower: undefined }]), 8);
  assert.equal(count([]), 8);
});

const signalOf = (premiumBps, blockNumber = 42n) => ({ binding: { ...binding, blockNumber }, premiumBps, saleFeePips: 500, alternativeFeePips: 2500 });

test("Sniper proposes a direction and a sized arb leg, and nothing outside its menu", async () => {
  const answers = [{ routeId: "alternative-first", sizeBps: 40000 }, { routeId: "none", sizeBps: 5000 },
    { routeId: "direct", sizeBps: 5000 }, { routeId: "sale-first", sizeBps: 10000 }];
  let sent;
  const sniper = createSniperPolicy(createWorkersAi(env, async (_, options) => { sent = JSON.parse(options.body); return reply(answers.shift()); }));
  assert.deepEqual(await sniper(signalOf(-450n, 40n)), { routeId: "alternative-first", sizeBps: 40000, observedBlock: 40n, outputTokens: 9 });
  assert.deepEqual(JSON.parse(sent.messages[1].content), { premiumBps: "-450", edgeBps: 420 });
  assert.equal(await sniper(signalOf(1n)), null); // none
  assert.equal(await sniper(signalOf(1n)), null); // direct has no arb leg
  assert.equal(await sniper(signalOf(1n)), null); // 1x is already the baseline
});

test("the Sniper request gives the net edge in integer bps and all four sizing bands", async () => {
  const requests = [];
  const sniper = createSniperPolicy(async (request) => { requests.push(request); });
  await sniper({ ...signalOf(2331n), alternativeFeePips: 3000 });
  await sniper({ ...signalOf(-2331n), alternativeFeePips: 3001 });
  assert.deepEqual(requests.map(({ user }) => user), [
    { premiumBps: "2331", edgeBps: 2296 },
    { premiumBps: "-2331", edgeBps: 2295 },
  ]);
  const { system } = requests[0];
  assert.match(system, /edgeBps <= 0[^;.]*none/);
  assert.match(system, /0 < edgeBps <= 50[^;.]*5000/);
  assert.match(system, /50 < edgeBps <= 200[^;.]*20000/);
  assert.match(system, /edgeBps > 200[^;.]*40000/);
});

test("the Sniper key ignores the block and fee splits that leave the model input unchanged", () => {
  const key = sniperInputKey(signalOf(300n));
  assert.equal(sniperInputKey(signalOf(300n, 99n)), key);
  assert.notEqual(sniperInputKey(signalOf(301n)), key);
  assert.notEqual(sniperInputKey({ ...signalOf(300n), alternativeFeePips: 3000 }), key);
  assert.equal(sniperInputKey({ ...signalOf(300n), saleFeePips: 1000, alternativeFeePips: 2000 }), key);
  assert.notEqual(sniperInputKey({ ...signalOf(300n), binding: { ...binding, version: 4n } }), key);
});

test("a Sniper proposal adds a sized arb leg that can win, and is dropped once the gap changes", async () => {
  const ai = createWorkersAi(env, async () => reply({ routeId: "sale-first", sizeBps: 40000 }));
  const sniper = createBackgroundAgent({ produce: createSniperPolicy(ai), keyOf: sniperInputKey });
  const prices = ["0x64", "0x50"];
  let read = 0;
  const simulated = [];
  const context = { ...binding, block: { number: 42n, timestamp: 1000n, hash: "pinned" }, loanFirst: true,
    ids: ["0x" + "a".repeat(64), "0x" + "b".repeat(64)], keys: [{ fee: 500, id: "sale" }, { fee: 2500, id: "alternative" }],
    client: {
      readContract: async ({ blockNumber }) => { assert.equal(blockNumber, 42n); return prices[read++]; },
      simulateContract: async ({ args: [route] }) => {
        simulated.push(route);
        return { result: { debt: 100n, netSurplus: route.steps[1]?.amountIn === 40n ? 50n : route.steps.length === 3 ? 20n : 10n } };
      },
    } };
  delete context.blockNumber;
  const signal = await readPoolSignal(context);
  assert.equal(signal.premiumBps, 5625n);
  assert.deepEqual(signal.binding, binding);
  sniper.observe(signal);
  await sniper.settled();
  const costs = { minimumNet: 5n, baseCost: 0n, combinedCost: 0n, arbInput: 10n, deadlineSeconds: 120n, loanBufferBps: 0n };
  const hints = sniperHints(sniper.latest(signal), signal, costs.arbInput);
  assert.deepEqual(hints.map(({ agent, routeId, arbInput, observedBlock }) => [agent, routeId, arbInput, observedBlock]),
    [["sniper", "sale-first", 40n, 42n]]);
  const result = await quoteModularSize(context, { borrower: "fixture", principal: 100n, seizedAssets: 120n }, costs,
    { routes: [], hints });
  assert.equal(simulated.length, 4);
  assert.equal(result.agent, "sniper");
  assert.equal(result.expectedNet, 50n);
  // A later block with the same gap reuses the answer, bound to that block; a new gap gets nothing until Sniper answers it.
  const later = { ...signal, binding: { ...binding, blockNumber: 50n } };
  assert.equal(sniperHints(sniper.latest(later), later, 10n)[0].binding.blockNumber, 50n);
  assert.deepEqual(sniperHints(sniper.latest({ ...signal, premiumBps: 10n }), { ...signal, premiumBps: 10n }, 10n), []);
});

test("an empty pool gives no Sniper signal", async () => {
  const context = { ...binding, block: { number: 42n }, loanFirst: false, ids: ["0x" + "a".repeat(64), "0x" + "b".repeat(64)],
    client: { readContract: async () => "0x0" } };
  assert.equal(await readPoolSignal(context), null);
});

test("Scout re-ranks after a real move in health or size, not after interest accrual", () => {
  const positions = [{ ...position(1, 1000n), collateral: 2000n, healthFactorBps: 9_050n }];
  const key = scoutInputKey({ binding, positions });
  assert.equal(scoutInputKey({ binding, positions: [{ ...positions[0], debt: 1001n, healthFactorBps: 9_001n }] }), key);
  assert.notEqual(scoutInputKey({ binding, positions: [{ ...positions[0], healthFactorBps: 8_999n }] }), key);
  assert.notEqual(scoutInputKey({ binding, positions: [{ ...positions[0], debt: 2048n }] }), key);
  assert.notEqual(scoutInputKey({ binding, positions: [{ ...positions[0], collateral: 1000n }] }), key);
});

test("an empty agent answer is retried after the interval instead of being kept", async () => {
  let clock = 0;
  const answers = [null, "ranked"];
  const agent = createBackgroundAgent({ produce: async () => answers.shift(), keyOf: () => "same", minIntervalMs: 1_000, now: () => clock });
  agent.observe({});
  await agent.settled();
  assert.equal(agent.latest({}), null);
  agent.observe({});
  assert.equal(answers.length, 1); // throttled
  clock = 1_000;
  agent.observe({});
  await agent.settled();
  assert.equal(agent.latest({}), "ranked");
});

test("a Scout pick outside the baseline is quoted at its full Morpho size", () => {
  const opportunities = Array.from({ length: 9 }, (_, index) => position(index + 1, BigInt(100 - index)));
  opportunities[8].sizes = [25n, 50n, 92n].map((principal) => ({ principal, seizedAssets: principal }));
  const hints = scoutHints({ order: [opportunities[8].borrower], sizeBps: 10000 }, { binding, positions: opportunities });
  const added = planCandidates({ opportunities, current: binding, hints }).slice(8);
  assert.deepEqual(added.map(({ sizes }) => sizes.map(({ principal }) => principal)), [[92n]]);
});
