import assert from "node:assert/strict";
import test from "node:test";
import { quoteModularSize, reviewModularPlan, selectModularSearch } from "../script/modular-scout.mjs";
import { createScoutRoutePolicy } from "../script/scout-route-policy.mjs";

const block = { number: 42n, timestamp: 1000n, hash: "pinned" };

test("enabled inference changes the simulation shortlist and keeps the direct comparison", async () => {
  let requested = 0;
  const choose = createScoutRoutePolicy({
    FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "dummy",
  }, async (_, options) => {
    requested++;
    const { messages, max_tokens: limit } = JSON.parse(options.body);
    assert.equal(limit, 36);
    assert.equal(JSON.parse(messages[1].content).alternativeCollateralPremiumBps, "5625");
    assert.ok(!options.body.includes("dummy"));
    return Response.json({ success: true, result: { response: { routeId: "sale-first" }, usage: { completion_tokens: 8 } } });
  });
  let pool = 0;
  const client = { readContract: async ({ blockNumber }) => {
    assert.equal(blockNumber, 42n);
    return ["0x64", "0x50"][pool++];
  } };
  const context = { client, ids: ["0x" + "a".repeat(64), "0x" + "b".repeat(64)], loanFirst: true, block };
  const result = await selectModularSearch(context, choose);
  assert.deepEqual(result.routes, ["direct", "sale-first"]);
  assert.equal(result.source, "workers-ai");
  assert.equal(result.outputTokens, 8);
  assert.equal(requested, 1);
  assert.equal((await selectModularSearch(context, createScoutRoutePolicy({}))).source, "rules");
  assert.equal(requested, 1);
});

test("invalid model route falls back to all approved simulations", async () => {
  const events = [];
  const choose = createScoutRoutePolicy({
    FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "dummy",
  }, async () => Response.json({ success: true, result: { response: { routeId: "arbitrary-call" } } }));
  const ids = ["0x" + "a".repeat(64), "0x" + "b".repeat(64)];
  const client = { readContract: async () => "0x64", simulateContract: async ({ args: [route] }) => {
    events.push(route);
    return { result: { debt: 100n, netSurplus: route.steps.length === 1 ? 10n : 12n } };
  } };
  const context = { client, ids, loanFirst: true, block, keys: [{}, {}] };
  const search = await selectModularSearch(context, choose);
  assert.equal(search.source, "rules");
  const selected = await quoteModularSize(context, { borrower: "fixture", principal: 100n, seizedAssets: 120n },
    { minimumNet: 5n, baseCost: 0n, combinedCost: 0n, arbInput: 10n, deadlineSeconds: 120n, loanBufferBps: 10n }, search);
  assert.equal(events.length, 3);
  assert.equal(selected.trade.principal, 101n);
  assert.equal(selected.trade.minNetSurplus, 11n);
});

test("Risk expires plans at the deadline before simulation", async () => {
  const context = { block, client: {
    getBlock: async (arg) => arg.blockTag ? { ...block, timestamp: 1100n } : block,
    simulateContract: async () => assert.fail("expired trade must never reach simulation"),
  } };
  const result = await reviewModularPlan(context, { deadline: 1100n });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.reason, "EXPIRED");
});

test("Scout signs vault shares as the liquidation amount and underlying as the collateral floor", async () => {
  const context = { vault: "fixture-vault", keys: [{}, {}], block, client: {
    readContract: async ({ functionName, args, blockNumber }) => {
      assert.equal(functionName, "previewRedeem");
      assert.deepEqual(args, [60n]);
      assert.equal(blockNumber, block.number);
      return 120n;
    },
    simulateContract: async ({ args: [trade] }) => {
      assert.equal(trade.liquidationAmount, 60n);
      assert.equal(trade.minCollateral, 120n);
      return { result: { debt: 100n, netSurplus: 15n } };
    },
  } };
  const result = await quoteModularSize(context, { borrower: "fixture", principal: 100n, seizedAssets: 60n },
    { minimumNet: 5n, baseCost: 0n, deadlineSeconds: 120n }, { routes: ["direct"] });
  assert.equal(result.mode, "LIQUIDATION_ALONE");
});
