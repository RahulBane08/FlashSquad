import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { aaveBaseSepoliaPool } from "../script/aave-scout.mjs";
import { createWorkersAi } from "../script/scout-route-policy.mjs";

const address = (digit) => `0x${digit.repeat(40)}`;
const [loan, collateral, executor, borrower] = ["1", "2", "3", "4"].map(address);
const pool = (fee) => ({ currency0: loan, currency1: collateral, fee, tickSpacing: 10, hooks: address("0") });
const worker = new URL("../script/lending-worker.mjs", import.meta.url);
export let client, ai, reconcile, telemetry, captureError;
export { setImmediate as nextTick };

export function useTelemetry(sink) {
  telemetry = sink;
  return sink;
}

async function runWorker(t, { enabled = true, warmError, settlement, tokenError, preferAlternative, morphoMarket,
  buildError, tokenDecimals = 6, lostRace = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "lending-worker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Worker tests do not use network"); });
  const config = join(dir, "worker.json");
  const feed = join(dir, "telemetry.ndjson");
  const env = { FLASHSQUAD_TELEMETRY: feed };
  if (settlement) {
    env.FLASHSQUAD_LOCAL_SIGNERS = join(dir, "signers.json");
    env.FLASHSQUAD_TX_OUTBOX = join(dir, "outbox.db");
    await writeFile(env.FLASHSQUAD_LOCAL_SIGNERS, JSON.stringify({
      risk: `0x${"1".repeat(64)}`, executor: `0x${"2".repeat(64)}`,
    }), { mode: 0o600 });
  }
  const lender = morphoMarket ? { morpho: address("7"), marketId: morphoMarket } : { aave: { loan, collateral } };
  await writeFile(config, JSON.stringify({ ...lender, fromBlock: "1",
    submission: { maxFeePerGasWei: "2", dailyGasBudgetWei: "4600000" }, quotePolicy: {
    executor, strategyId: `0x${"a".repeat(64)}`, salePool: pool(500), alternativePool: pool(2500),
    minimumNet: "5", baseCost: "0", combinedCost: "0", arbInput: "10",
  } }));

  let latest = 0n;
  let poolReads = 0;
  let failWarmRead;
  const marketReads = [];
  const tokenReads = [];
  const marketParamsReads = [];
  let reconciliations = 0;
  captureError = buildError;
  reconcile = async ({ entry, outbox }) => {
    if (!tokenError && !buildError && tokenDecimals <= 36 && reconciliations === 0) {
      await telemetry.flush();
      const events = await readFeed(feed);
      assert.equal(events.at(-1)?.kind, "capture", "capture must be queued before recovery");
    }
    if (++reconciliations === 1 && settlement === "pending") return { status: "CONFIRMING", hash: entry.hash };
    const status = settlement === "rejected" ? "REJECTED" : "SETTLED";
    // lostRace: the other worker sharing the outbox closed this entry first.
    if (lostRace) outbox.finish(entry.hash, status);
    const finalized = outbox.finish(entry.hash, status);
    return { status, hash: entry.hash, finalized };
  };
  client = {
    getChainId: async () => 84532,
    getBlock: async ({ blockTag, blockNumber }) => {
      if (blockTag === "latest" && ++latest === (settlement === "pending" ? 3n : 2n)) process.emit("SIGTERM");
      const number = blockNumber ?? latest;
      return { number, hash: `block-${number}`, timestamp: 1000n + number };
    },
    getLogs: async ({ fromBlock }) => !morphoMarket && fromBlock === 1n ? [{ eventName: "Borrow",
      args: { reserve: loan, onBehalfOf: borrower }, transactionHash: `0x${"b".repeat(64)}`, logIndex: 0 }] : [],
    getCode: async ({ blockNumber }) => {
      marketReads.push(blockNumber);
      if (blockNumber === 1n && warmError) return new Promise((_, reject) => { failWarmRead = reject; });
      return "0x60";
    },
    readContract: async ({ address: target, blockNumber, functionName, args }) => {
      if (["symbol", "decimals"].includes(functionName)) {
        tokenReads.push([target, latest, blockNumber, functionName]);
        if (functionName === "symbol" && tokenError) throw tokenError;
        return functionName === "symbol" ? "LOAN" : tokenDecimals;
      }
      if (functionName === "idToMarketParams") {
        marketParamsReads.push([target, args[0], blockNumber]);
        return [loan, collateral, address("5"), address("6"), 8n * 10n ** 17n];
      }
      if (functionName === "extsload") return poolReads++ % 2 === 0 ? "0x64" : "0x50";
      return ({
        ADDRESSES_PROVIDER: address("5"), getPoolDataProvider: address("6"),
        strategy: { enabled: true, version: 1n, adapter: address("7"), loan, collateral },
        governedAccount: address("8"), manager: address("9"), approvedPools: true, pool: aaveBaseSepoliaPool,
      })[functionName];
    },
    multicall: async ({ contracts, blockNumber }) => contracts.map(({ functionName, args }) => ({
      getReserveTokensAddresses: [address("5"), address("0"), address("6")],
      getUserAccountData: [120n, 100n, 0n, 0n, 0n, blockNumber === 1n ? 10n ** 18n : 9n * 10n ** 17n],
      getUserReserveData: args[0] === loan ? [0n, 0n, 100n] : [120n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true],
    })[functionName]),
    simulateContract: async ({ args: [plan] }) => ({ result: {
      debt: 100n, collateral: 120n, netSurplus: plan.steps[1]?.amountIn === 40n ? 50n
        : preferAlternative && plan.steps[1]?.pool.fee === 2500 ? 45n : 10n,
    } }),
    estimateFeesPerGas: async () => ({ maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }),
    getTransactionCount: async () => 0,
  };
  ai = enabled ? createWorkersAi({ FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_API_TOKEN: "dummy" }, async () => Response.json({ success: true,
    result: { response: { routeId: "sale-first", sizeBps: 40000 } } })) : null;

  const reports = [];
  t.mock.method(console, "log", (line) => reports.push(JSON.parse(line)));
  const argv = process.argv;
  process.argv = [process.execPath, worker.pathname, config, "--watch", ...(settlement ? ["--submit"] : [])];
  // Stub the CLI's client, model and timer while running its real scan and quote paths.
  const fromTest = (code) => `data:text/javascript,${encodeURIComponent(`import * as fixture from ${JSON.stringify(import.meta.url)};\n${code}`)}`;
  const modules = {
    viem: fromTest(`export * from ${JSON.stringify(import.meta.resolve("viem"))}; export const createPublicClient = () => fixture.client;
      export const createWalletClient = ({ account }) => ({ account, signTransaction: async () => "0x12" });
      export const encodeFunctionData = () => "0x11";`),
    "node:timers/promises": fromTest("export const setTimeout = () => fixture.nextTick();"),
    "./scout-route-policy.mjs": fromTest(`export * from ${JSON.stringify(import.meta.resolve("../script/scout-route-policy.mjs"))}; export const createWorkersAi = () => fixture.ai;`),
    "./modular-governance.mjs": fromTest('export const signReviewedModularPlan = async () => ({ review: { status: "SIMULATED" }, envelope: {} });'),
    "./submission-outbox.mjs": fromTest(`export * from ${JSON.stringify(import.meta.resolve("../script/submission-outbox.mjs"))};
      export const reconcileSubmission = (args) => fixture.reconcile(args);`),
    "./telemetry.mjs": fromTest(`import { buildCapture as build, createTelemetry as create } from ${JSON.stringify(import.meta.resolve("../script/telemetry.mjs"))};
      export * from ${JSON.stringify(import.meta.resolve("../script/telemetry.mjs"))};
      export const buildCapture = (args) => {
        if (fixture.captureError) throw fixture.captureError;
        return build(args);
      };
      export const createTelemetry = () => fixture.useTelemetry(create());`),
  };
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(`${worker.href}?`) && Object.hasOwn(modules, specifier))
      return { url: modules[specifier], shortCircuit: true };
    return nextResolve(specifier, context);
  } });
  const signals = ["SIGINT", "SIGTERM"];
  const listeners = signals.map((signal) => process.listeners(signal));
  // The worker writes telemetry: keep it in this test's directory, never in the operator's live feed.
  const previous = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  try {
    await import(`${worker.href}?fixture=${encodeURIComponent(dir)}`);
    failWarmRead?.(warmError);
    await setImmediate();
    await telemetry.flush();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    hooks.deregister();
    process.argv = argv;
    for (const [index, signal] of signals.entries()) {
      for (const listener of process.listeners(signal)) {
        if (!listeners[index].includes(listener)) process.removeListener(signal, listener);
      }
    }
  }
  return { reports, marketReads, tokenReads, marketParamsReads, feed };
}

async function readFeed(feed) {
  return (await readFile(feed, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

test("the first liquidatable tick uses the Sniper hint from the preceding NO_CANDIDATE tick", async (t) => {
  const { reports, feed } = await runWorker(t);
  const events = await readFeed(feed);
  assert.deepEqual(events.map(({ kind }) => kind), ["scan", "no_opportunity", "scan", "eligible", "model_proposed"]);
  assert.ok(events.every(({ market, chainId }) => market === "Aave v3" && chainId === 84532));
  const ids = events.filter(({ opportunity }) => opportunity).map(({ opportunity }) => opportunity);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.deepEqual(reports.map(({ status, blockNumber }) => [status, blockNumber]), [["NO_CANDIDATE", "1"], ["QUOTED", "2"]]);
  const { discovery, quote } = reports[1];
  assert.equal(discovery.source, "sniper");
  assert.equal(discovery.hints[0].observedBlock, "1");
  assert.equal(discovery.hints[0].binding.blockNumber, "2");
  assert.equal(quote.agent, "sniper");
});

test("NO_CANDIDATE does no market-context RPCs with Sniper disabled", async (t) => {
  const { reports, marketReads } = await runWorker(t, { enabled: false });
  assert.deepEqual(marketReads, [2n]);
  assert.deepEqual(reports.map(({ status }) => status), ["NO_CANDIDATE", "QUOTED"]);
  assert.equal(reports[1].discovery.source, "rules");
});

test("the next tick quotes while a Sniper pre-warm RPC is pending and reports its later failure", { timeout: 5_000 }, async (t) => {
  const { reports } = await runWorker(t, { warmError: new Error("executor code unavailable") });
  assert.deepEqual(reports.map(({ status }) => status), ["NO_CANDIDATE", "QUOTED", "SNIPER_AGENT_FAILED"]);
  assert.equal(reports[1].discovery.source, "rules");
  assert.equal(reports[2].error, "executor code unavailable");
});

test("a submitted Sniper capture uses startup token metadata and links an immediate settlement", async (t) => {
  const { feed, reports, tokenReads } = await runWorker(t, { settlement: "immediate" });
  assert.deepEqual(tokenReads, [[loan, 0n, undefined, "symbol"], [loan, 0n, undefined, "decimals"]]);
  assert.deepEqual(reports.map(({ status }) => status), ["NO_CANDIDATE", "SETTLED"]);
  const events = await readFeed(feed);
  const [initial, approved, settled] = events.slice(-3);
  assert.deepEqual(events.slice(-3).map(({ kind }) => kind), ["capture", "approved", "capture"]);
  assert.equal(initial.opportunity, events.find(({ kind }) => kind === "eligible").opportunity);
  assert.equal(approved.opportunity, initial.opportunity);
  assert.equal(approved.transaction, reports[1].hash);
  assert.equal(initial.transaction, undefined);
  assert.deepEqual(settled, { ...initial, ts: settled.ts, transaction: reports[1].hash });
  assert.deepEqual(initial.capture, {
    healthFactorBps: "9000", token: { symbol: "LOAN", decimals: 6 }, baselineQuote: "10", combinedQuote: "50",
    route: { mode: "LIQUIDATION_PLUS_ARB", routeId: "sale-first" },
    inference: { ran: true, changedRoute: true, source: "sniper" }, winner: "sniper",
    considered: [
      { route: "liquidation_only", quote: "10", selected: false },
      { route: "combined", quote: "50", selected: true },
    ],
    proposal: { agent: "sniper", routeId: "sale-first", sizeBps: 40000 },
    reason: "Liquidation + arbitrage 0.00 beat liquidation alone 0.00 by less than 0.01 LOAN",
  });
});

test("Morpho startup reads metadata from the market's loan token before the first tick", async (t) => {
  const morphoMarket = `0x${"e".repeat(64)}`;
  const { reports, tokenReads, marketParamsReads } = await runWorker(t, { enabled: false, morphoMarket });
  assert.deepEqual(reports.map(({ status }) => status), ["NO_CANDIDATE", "NO_CANDIDATE"]);
  assert.deepEqual(tokenReads, [[loan, 0n, undefined, "symbol"], [loan, 0n, undefined, "decimals"]]);
  assert.deepEqual(marketParamsReads, [undefined, 1n, 2n].map((block) => [address("7"), morphoMarket, block]));
});

test("pending recovery links the existing alternative-first capture to its settlement", async (t) => {
  const { feed, reports } = await runWorker(t, { enabled: false, settlement: "pending", preferAlternative: true });
  assert.deepEqual(reports.map(({ status }) => status), ["NO_CANDIDATE", "CONFIRMING", "SETTLED"]);
  const events = await readFeed(feed);
  assert.deepEqual(events.slice(-5).map(({ kind }) => kind), ["capture", "approved", "scan", "approved", "capture"]);
  const [initial, confirming, , approved, settled] = events.slice(-5);
  assert.equal(confirming.transaction, undefined);
  assert.equal(approved.opportunity, initial.opportunity);
  assert.equal(approved.transaction, reports[2].hash);
  assert.deepEqual(initial.capture.route, { mode: "LIQUIDATION_PLUS_ARB", routeId: "alternative-first" });
  assert.deepEqual(settled, { ...initial, ts: settled.ts, transaction: reports[2].hash });
});

test("missing token metadata skips capture and the submission still settles", async (t) => {
  const { feed, reports } = await runWorker(t, { settlement: "immediate", tokenError: new Error("symbol unavailable") });
  assert.deepEqual(reports.map(({ status }) => status), ["TELEMETRY_TOKEN_UNKNOWN", "NO_CANDIDATE", "SETTLED"]);
  const events = await readFeed(feed);
  assert.deepEqual(events.map(({ kind }) => kind), ["scan", "no_opportunity", "scan", "eligible", "model_proposed", "approved"]);
});

test("invalid token metadata is reported and skipped", async (t) => {
  const { feed, reports } = await runWorker(t, { settlement: "immediate", tokenDecimals: 37 });
  assert.deepEqual(reports.map(({ status }) => status), ["TELEMETRY_TOKEN_UNKNOWN", "NO_CANDIDATE", "SETTLED"]);
  const events = await readFeed(feed);
  assert.equal(events.at(-1).kind, "approved");
  assert.equal(events.filter(({ kind }) => kind === "capture").length, 0);
});

test("a capture construction error does not interrupt recovery", async (t) => {
  const { feed, reports } = await runWorker(t, { settlement: "immediate", buildError: new Error("capture failed") });
  assert.deepEqual(reports.map(({ status }) => status), ["NO_CANDIDATE", "SETTLED"]);
  const events = await readFeed(feed);
  assert.equal(events.at(-1).kind, "approved");
  assert.equal(events.filter(({ kind }) => kind === "capture").length, 0);
});

test("an immediate settlement that the other worker already closed writes no settlement events here", async (t) => {
  const { feed, reports } = await runWorker(t, { settlement: "immediate", lostRace: true });
  assert.equal(reports.at(-1).status, "SETTLED");
  const events = await readFeed(feed);
  assert.equal(events.filter(({ transaction }) => transaction !== undefined).length, 0);
  assert.equal(events.filter(({ kind }) => kind === "approved").length, 0);
});

test("a recovery that the other worker already closed writes no settlement events here", async (t) => {
  const { feed, reports } = await runWorker(t, { enabled: false, settlement: "pending", preferAlternative: true, lostRace: true });
  assert.deepEqual(reports.map(({ status }) => status), ["NO_CANDIDATE", "CONFIRMING", "SETTLED"]);
  const events = await readFeed(feed);
  // The unlinked capture and the in-flight `approved` remain; neither an `approved` with the hash nor a linked capture.
  assert.equal(events.filter(({ transaction }) => transaction !== undefined).length, 0);
  assert.equal(events.filter(({ kind }) => kind === "capture").length, 1);
});

test("a rejected direct submission keeps the capture unlinked", async (t) => {
  const { feed, reports } = await runWorker(t, { enabled: false, settlement: "rejected" });
  assert.deepEqual(reports.map(({ status }) => status), ["NO_CANDIDATE", "REJECTED"]);
  const events = await readFeed(feed);
  const captures = events.filter(({ kind }) => kind === "capture");
  assert.equal(captures.length, 1);
  assert.equal(captures[0].transaction, undefined);
  assert.deepEqual(captures[0].capture.route, { mode: "LIQUIDATION_ALONE", routeId: "direct" });
  assert.equal(captures[0].capture.combinedQuote, "10");
});
