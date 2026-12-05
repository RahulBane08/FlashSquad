import assert from "node:assert/strict";
import test from "node:test";
import { createScoutRoutePolicy, createWorkersAi } from "../script/scout-route-policy.mjs";
import { createBackgroundAgent, createScoutPriorityPolicy, planCandidates, scoutHints, scoutInputKey } from "../script/swarm.mjs";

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

test("Scout and Sniper share one daily model cap", async () => {
  let requested = 0;
  const ai = createWorkersAi({ ...env, FLASHSQUAD_SCOUT_AI_DAILY_CALLS: "2" }, async (_, options) => {
    requested++;
    return reply(JSON.parse(options.body).max_tokens === 36 ? { routeId: "direct" } : { order: [0], sizeBps: 10000 });
  });
  const sniper = createScoutRoutePolicy(env, undefined, undefined, ai);
  const scout = createScoutPriorityPolicy(ai);
  const positions = [{ ...position(1, 10n), collateral: 1n, healthFactorBps: 1n }];
  assert.ok(await scout({ binding, positions }));
  assert.ok(await sniper({}));
  assert.equal(await scout({ binding, positions }), null);
  assert.equal(await sniper({}), null);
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
