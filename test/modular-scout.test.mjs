import assert from "node:assert/strict";
import test from "node:test";
import { zeroAddress } from "viem";
import { loadModularMarket, quoteModularSize, reviewModularPlan, selectModularSearch } from "../script/modular-scout.mjs";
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

test("the daily AI cap falls back to rules and resets at the next UTC day", async () => {
  let requested = 0;
  let clock = Date.UTC(2026, 11, 5, 23, 59);
  const choose = createScoutRoutePolicy({
    FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "dummy",
    FLASHSQUAD_SCOUT_AI_DAILY_CALLS: "2",
  }, async () => {
    requested++;
    return Response.json({ success: true, result: { response: { routeId: "direct" } } });
  }, () => clock);
  const routes = async () => (await choose({}))?.routeId ?? null;
  assert.deepEqual([await routes(), await routes(), await routes()], ["direct", "direct", null]);
  assert.equal(requested, 2);
  clock += 60_000;
  assert.equal(await routes(), "direct");
  assert.equal(requested, 3);
  assert.throws(() => createScoutRoutePolicy({
    FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "dummy",
    FLASHSQUAD_SCOUT_AI_DAILY_CALLS: "lots",
  }), /whole number/);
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

test("Aave uses the debt cap as the liquidation input and ranks with actual protocol fills", async () => {
  const context = { aave: true, keys: [{}, {}], block, client: {
    simulateContract: async ({ args: [trade], blockNumber }) => {
      assert.equal(blockNumber, block.number);
      assert.equal(trade.liquidationAmount, 101n);
      assert.equal(trade.principal, 101n);
      assert.equal(trade.minCollateral, 1n);
      if (trade.steps.length === 1) return { result: { debt: 50n, collateral: 64n, netSurplus: 10n } };
      return { result: { debt: 50n, collateral: 64n, netSurplus: 14n } };
    },
  } };
  const result = await quoteModularSize(context, { borrower: "fixture", principal: 100n, seizedAssets: 120n },
    { minimumNet: 5n, baseCost: 1n, combinedCost: 2n, arbInput: 10n, deadlineSeconds: 120n, loanBufferBps: 10n },
    { routes: ["direct", "sale-first"] });
  assert.equal(result.mode, "LIQUIDATION_PLUS_ARB");
  assert.equal(result.expectedDebt, 50n);
  assert.equal(result.trade.minNetSurplus, 11n);
  assert.equal(result.trade.minCollateral, 64n);
});

test("Aave Scout checks the configured pool and token pair at one block", async () => {
  const address = (byte) => `0x${byte.repeat(40)}`;
  const loan = address("1");
  const collateral = address("2");
  const pool = address("3");
  const key = { currency0: loan, currency1: collateral, fee: 500, tickSpacing: 10, hooks: zeroAddress };
  const args = { executor: address("4"), strategyId: `0x${"1".repeat(64)}`, salePool: key,
    alternativePool: { ...key, fee: 3000, tickSpacing: 60 }, block,
    client: { readContract: async ({ functionName, blockNumber }) => {
      assert.equal(blockNumber, block.number);
      return { strategy: { loan, collateral, adapter: address("5"), enabled: true }, pool, approvedPools: true }[functionName];
    } },
  };
  assert.equal((await loadModularMarket({ ...args, aave: { pool, loan, collateral } })).aave, true);
  await assert.rejects(loadModularMarket({ ...args, aave: { pool: address("9"), loan, collateral } }), /another Aave/);
  await assert.rejects(loadModularMarket({ ...args, aave: { pool, loan: collateral, collateral: loan } }), /another Aave/);
});
