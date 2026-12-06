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
export let client, ai;
export { setImmediate as nextTick };

async function runWorker(t, { enabled = true, warmError } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "lending-worker-"));
  // A queued telemetry write can land during cleanup.
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const config = join(dir, "worker.json");
  await writeFile(config, JSON.stringify({ aave: { loan, collateral }, fromBlock: "1", quotePolicy: {
    executor, strategyId: `0x${"a".repeat(64)}`, salePool: pool(500), alternativePool: pool(2500),
    minimumNet: "5", baseCost: "0", combinedCost: "0", arbInput: "10",
  } }));

  let latest = 0n;
  let poolReads = 0;
  let failWarmRead;
  const marketReads = [];
  client = {
    getChainId: async () => 84532,
    getBlock: async ({ blockTag, blockNumber }) => {
      if (blockTag === "latest" && ++latest === 2n) process.emit("SIGTERM");
      const number = blockNumber ?? latest;
      return { number, hash: `block-${number}`, timestamp: 1000n + number };
    },
    getLogs: async ({ fromBlock }) => fromBlock === 1n ? [{ eventName: "Borrow",
      args: { reserve: loan, onBehalfOf: borrower }, transactionHash: "borrow-tx", logIndex: 0 }] : [],
    getCode: async ({ blockNumber }) => {
      marketReads.push(blockNumber);
      if (blockNumber === 1n && warmError) return new Promise((_, reject) => { failWarmRead = reject; });
      return "0x60";
    },
    readContract: async ({ functionName }) => functionName === "extsload" ? (poolReads++ % 2 === 0 ? "0x64" : "0x50") : ({
      ADDRESSES_PROVIDER: address("5"), getPoolDataProvider: address("6"),
      strategy: { enabled: true, version: 1n, adapter: address("7"), loan, collateral },
      governedAccount: address("8"), manager: address("9"), approvedPools: true, pool: aaveBaseSepoliaPool,
    })[functionName],
    multicall: async ({ contracts, blockNumber }) => contracts.map(({ functionName, args }) => ({
      getReserveTokensAddresses: [address("5"), address("0"), address("6")],
      getUserAccountData: [120n, 100n, 0n, 0n, 0n, blockNumber === 1n ? 10n ** 18n : 9n * 10n ** 17n],
      getUserReserveData: args[0] === loan ? [0n, 0n, 100n] : [120n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true],
    })[functionName]),
    simulateContract: async ({ args: [plan] }) => ({ result: {
      debt: 100n, collateral: 120n, netSurplus: plan.steps[1]?.amountIn === 40n ? 50n : 10n,
    } }),
  };
  ai = enabled ? createWorkersAi({ FLASHSQUAD_SCOUT_AI: "1", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_API_TOKEN: "dummy" }, async () => Response.json({ success: true,
    result: { response: { routeId: "sale-first", sizeBps: 40000 } } })) : null;

  const reports = [];
  t.mock.method(console, "log", (line) => reports.push(JSON.parse(line)));
  const argv = process.argv;
  process.argv = [process.execPath, worker.pathname, config, "--watch"];
  // Stub the CLI's client, model and timer while running its real scan and quote paths.
  const fromTest = (code) => `data:text/javascript,${encodeURIComponent(`import * as fixture from ${JSON.stringify(import.meta.url)};\n${code}`)}`;
  const modules = {
    viem: fromTest(`export * from ${JSON.stringify(import.meta.resolve("viem"))}; export const createPublicClient = () => fixture.client;`),
    "node:timers/promises": fromTest("export const setTimeout = () => fixture.nextTick();"),
    "./scout-route-policy.mjs": fromTest(`export * from ${JSON.stringify(import.meta.resolve("../script/scout-route-policy.mjs"))}; export const createWorkersAi = () => fixture.ai;`),
  };
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(`${worker.href}?`) && Object.hasOwn(modules, specifier))
      return { url: modules[specifier], shortCircuit: true };
    return nextResolve(specifier, context);
  } });
  const interruptListeners = process.listeners("SIGINT");
  // The worker writes telemetry: keep it in this test's directory, never in the operator's live feed.
  const feed = join(dir, "telemetry.ndjson");
  const previousFeed = process.env.FLASHSQUAD_TELEMETRY;
  process.env.FLASHSQUAD_TELEMETRY = feed;
  try {
    await import(`${worker.href}?fixture=${encodeURIComponent(dir)}`);
    failWarmRead?.(warmError);
    await setImmediate();
  } finally {
    if (previousFeed === undefined) delete process.env.FLASHSQUAD_TELEMETRY;
    else process.env.FLASHSQUAD_TELEMETRY = previousFeed;
    hooks.deregister();
    process.argv = argv;
    for (const listener of process.listeners("SIGINT")) {
      if (!interruptListeners.includes(listener)) process.removeListener("SIGINT", listener);
    }
  }
  return { reports, marketReads, feed };
}

// Telemetry writes are queued off the tick; wait briefly for them to land.
async function readFeed(feed) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const lines = (await readFile(feed, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      if (lines.some(({ kind }) => kind === "model_proposed")) return lines;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return [];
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
