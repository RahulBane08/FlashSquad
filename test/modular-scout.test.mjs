import assert from "node:assert/strict";
import test from "node:test";
import { toFunctionSelector, zeroAddress } from "viem";
import { executorSniper, loadModularMarket, modularAbi, sniperPlanAbi, quoteModularSize, reviewModularPlan, selectModularSearch } from "../script/modular-scout.mjs";
import { createScoutRoutePolicy, routeIds } from "../script/scout-route-policy.mjs";

const block = { number: 42n, timestamp: 1000n, hash: "pinned" };
const bound = { chainId: 84532, strategyId: "0x" + "C".repeat(64), version: 3n };
const binding = { chainId: 84532, strategyId: "0x" + "c".repeat(64), version: 3n, blockNumber: 42n };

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
  const context = { ...bound, client, ids: ["0x" + "a".repeat(64), "0x" + "b".repeat(64)], loanFirst: true, block };
  const result = await selectModularSearch(context, choose);
  assert.deepEqual(result.routes, routeIds);
  assert.deepEqual(result.hints, [{ agent: "sniper", routeId: "sale-first",
    binding: { chainId: 84532, strategyId: "0x" + "c".repeat(64), version: 3n, blockNumber: 42n } }]);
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
    { minimumNet: 5n, baseCost: 0n, combinedCost: 1n, arbInput: 10n, deadlineSeconds: 120n }, { routes: ["direct"] });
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
    client: { getCode: async ({ blockNumber }) => { assert.equal(blockNumber, block.number); return "0x6080"; },
      readContract: async ({ functionName, blockNumber }) => {
        assert.equal(blockNumber, block.number);
        return { strategy: { loan, collateral, adapter: address("5"), enabled: true }, pool, approvedPools: true }[functionName];
      } },
  };
  const older = await loadModularMarket({ ...args, aave: { pool, loan, collateral } });
  assert.deepEqual([older.aave, older.sniper, older.abi], [true, null, modularAbi]);
  // Code that dispatches sniper() is an executor with a Sniper payee: the plan carries sniperWon.
  const sniperCode = `0x6080${"63" + toFunctionSelector("sniper()").slice(2)}`;
  const withSniper = await loadModularMarket({ ...args, aave: { pool, loan, collateral }, client: { ...args.client, getCode: async () => sniperCode,
    readContract: async (call) => call.functionName === "sniper" ? address("6") : args.client.readContract(call) } });
  assert.deepEqual([withSniper.sniper, withSniper.abi], [address("6"), sniperPlanAbi]);
  await assert.rejects(loadModularMarket({ ...args, aave: { pool: address("9"), loan, collateral } }), /another Aave/);
  await assert.rejects(loadModularMarket({ ...args, aave: { pool, loan: collateral, collateral: loan } }), /another Aave/);
});

const hintCosts = { minimumNet: 5n, baseCost: 0n, combinedCost: 0n, arbInput: 10n, deadlineSeconds: 120n, loanBufferBps: 0n };
const hintMarket = (netOf, simulated) => ({ ...bound, ids: ["0x" + "a".repeat(64), "0x" + "b".repeat(64)], loanFirst: true, block,
  keys: [{ id: "sale" }, { id: "alternative" }], client: {
    readContract: async () => "0x64",
    simulateContract: async ({ args: [route] }) => {
      simulated.push(route);
      return { result: { debt: 100n, netSurplus: netOf(route) } };
    },
  } });

test("a direct hint cannot remove a profitable combined route from the simulations", async () => {
  const choose = createScoutRoutePolicy({
    FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "dummy",
  }, async () => Response.json({ success: true, result: { response: { routeId: "direct" } } }));
  const simulated = [];
  // Only alternative-first (buy in the alternative pool) beats the direct sale.
  const context = hintMarket((route) => route.steps.length === 3 && route.steps[1].pool.id === "alternative" ? 30n : 10n, simulated);
  const search = await selectModularSearch(context, choose);
  assert.equal(search.source, "workers-ai");
  const result = await quoteModularSize(context, { borrower: "fixture", principal: 100n, seizedAssets: 120n }, hintCosts, search);
  assert.equal(simulated.length, routeIds.length);
  assert.equal(result.mode, "LIQUIDATION_PLUS_ARB");
  assert.equal(result.expectedNet, 30n);
  assert.equal(result.trade.steps[1].pool.id, "alternative");
});

test("hints add sized candidates within their own budget and never replace the baseline", async () => {
  const simulated = [];
  const context = hintMarket((route) => route.steps[1]?.amountIn === 25n ? 40n : route.steps.length === 3 ? 20n : 10n, simulated);
  const position = { borrower: "fixture", principal: 100n, seizedAssets: 120n };
  const hints = [
    { routeId: "sale-first", arbInput: 25n },  // added
    { routeId: "sale-first", arbInput: 10n },  // duplicates the baseline candidate
    { routeId: "direct", arbInput: 99n },      // direct has no arb leg: same as the baseline direct sale
    { routeId: "arbitrary-call", arbInput: 5n },
    { routeId: "alternative-first", arbInput: 0n },
    { routeId: "alternative-first", arbInput: 7 },
    { routeId: "alternative-first", arbInput: { toString: null } },
    { routeId: "alternative-first", arbInput: 41n }, // above 4x the configured arb input
    { routeId: "alternative-first", arbInput: 30n }, // added: second and last hint simulation
    { routeId: "alternative-first", arbInput: 31n }, // over budget
  ].map((hint) => ({ binding, ...hint }));
  const result = await quoteModularSize(context, position, hintCosts, { routes: ["direct"], hints });
  const inputs = simulated.map((route) => route.steps[1]?.amountIn ?? 0n);
  assert.deepEqual(inputs, [0n, 10n, 10n, 25n, 30n]);
  assert.equal(result.expectedNet, 40n);
  assert.equal(result.trade.steps[1].amountIn, 25n);

  simulated.length = 0;
  const baseline = await quoteModularSize(context, position, hintCosts, { routes: [] });
  assert.equal(simulated.length, routeIds.length);
  assert.equal(baseline.expectedNet, 20n);
});

test("a failing hint simulation drops only that hint and keeps the baseline quote", async () => {
  const simulated = [];
  const context = hintMarket((route) => {
    if (route.steps[1]?.amountIn === 25n) throw new Error("hint call timed out");
    return route.steps.length === 3 ? 20n : 10n;
  }, simulated);
  const result = await quoteModularSize(context, { borrower: "fixture", principal: 100n, seizedAssets: 120n }, hintCosts,
    { hints: [{ binding, routeId: "sale-first", arbInput: 25n }] });
  assert.equal(simulated.length, routeIds.length + 1);
  assert.equal(result.mode, "LIQUIDATION_PLUS_ARB");
  assert.equal(result.expectedNet, 20n);
  const failing = hintMarket((route) => { if (route.steps.length === 1) throw new Error("baseline call timed out"); return 20n; }, []);
  await assert.rejects(quoteModularSize(failing, { borrower: "fixture", principal: 100n, seizedAssets: 120n }, hintCosts, { hints: [] }),
    /baseline call timed out/);
});

test("hints bound to another chain, strategy, version or an old snapshot add no simulation", async () => {
  const position = { borrower: "fixture", principal: 100n, seizedAssets: 120n };
  const quoted = async (hintBinding, context = {}) => {
    const simulated = [];
    await quoteModularSize({ ...hintMarket(() => 10n, simulated), ...context }, position, hintCosts,
      { hints: [{ binding: hintBinding, routeId: "sale-first", arbInput: 25n }] });
    return simulated.length - routeIds.length;
  };
  assert.equal(await quoted(binding), 1);
  assert.equal(await quoted({ ...binding, blockNumber: 37n }), 1); // five blocks old
  assert.equal(await quoted({ ...binding, blockNumber: 36n }), 0); // six blocks old
  assert.equal(await quoted({ ...binding, blockNumber: 43n }), 0); // from a later snapshot
  assert.equal(await quoted({ ...binding, chainId: 1 }), 0);
  assert.equal(await quoted({ ...binding, strategyId: "0x" + "d".repeat(64) }), 0);
  assert.equal(await quoted({ ...binding, version: 2n }), 0);
  assert.equal(await quoted({ ...binding, blockNumber: 42 }), 0);
  assert.equal(await quoted(undefined), 0);
  assert.equal(await quoted(binding, { chainId: undefined }), 0); // the quote itself is unbound
});

test("the selected route names the agent that proposed it", async () => {
  const position = { borrower: "fixture", principal: 100n, seizedAssets: 120n };
  const pick = async (netOf) => (await quoteModularSize(hintMarket(netOf, []), position, hintCosts,
    { hints: [{ agent: "sniper", binding, routeId: "sale-first", arbInput: 25n }] })).agent;
  assert.equal(await pick((route) => (route.steps[1]?.amountIn === 25n ? 40n : 10n)), "sniper");
  assert.equal(await pick((route) => (route.steps.length === 3 && route.steps[1].amountIn === 10n ? 40n : 10n)), "baseline");
  assert.equal(await pick(() => 10n), "baseline"); // a tie stays with the baseline
});

test("an RPC failure while reading the executor type is thrown, never taken for an older executor", async () => {
  const sniperCode = `0x${"63" + toFunctionSelector("sniper()").slice(2)}`;
  await assert.rejects(executorSniper({ getCode: async () => { throw new Error("upstream RPC unavailable"); } }, zeroAddress), /upstream RPC/);
  // Even an error that viem reports as a revert, once the code dispatches sniper().
  await assert.rejects(executorSniper({ getCode: async () => sniperCode, readContract: async () => { throw new Error("execution reverted"); } }, zeroAddress), /reverted/);
  await assert.rejects(executorSniper({ getCode: async () => "0x" }, zeroAddress), /No contract/);
});
