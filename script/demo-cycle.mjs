// Keeps Morpho liquidation targets coming for the running workers: opens a round with morpho-demo-round, waits until a
// Liquidate log for that borrower appears, waits a random 2-5 minutes, re-pegs the sale pool if its gap to the
// alternative pool passed the cap, then opens the next round. Low ETH on the owner or the executor pauses the cycle; it
// never sends with too little gas money. Each step is a child process that reads its state from chain, so a restart
// resumes. Every 3rd round (--liquidation-only-every) is a liquidation-only round: see repegPlan.
// Usage: node script/demo-cycle.mjs [--cycles=N] [--cap-bps=3000] [--target-gap-bps=1000] [--min-eth=0.0005]
//   [--min-delay=120] [--max-delay=300] [--poll=60] [--pause=600] [--liquidation-only-every=3] [--liquidation-only-bps=200]
// Output: one JSON line per event on stdout.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createPublicClient, formatEther, http, parseEther, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cycleDecision, liquidateTopic, newLiquidations, repegPlan } from "./demo-cycle-policy.mjs";

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const integer = (name, fallback) => {
  const value = arg(name, fallback);
  if (!/^\d+$/.test(value)) throw new Error(`--${name} must be a non-negative integer`);
  return BigInt(value);
};
const cycles = Number(integer("cycles", "0")); // 0 = run until stopped
const capBps = integer("cap-bps", "3000");
const targetGapBps = integer("target-gap-bps", "1000");
const liquidationOnlyEvery = integer("liquidation-only-every", "3"); // 0 = never
const liquidationOnlyBps = integer("liquidation-only-bps", "200");
const minEthText = arg("min-eth", "0.0005");
if (!/^\d+(\.\d+)?$/.test(minEthText)) throw new Error("--min-eth must be a non-negative decimal");
const minEth = parseEther(minEthText);
const [minDelay, maxDelay, poll, pause] = ["min-delay", "max-delay", "poll", "pause"]
  .map((name, index) => Number(integer(name, ["120", "300", "60", "600"][index])) * 1_000);
if (!(targetGapBps < capBps && capBps < 10_000n && liquidationOnlyBps < 10_000n && maxDelay >= minDelay && poll > 0 && pause > 0)) {
  throw new Error("Need --target-gap-bps < --cap-bps < 10000, --max-delay >= --min-delay, and positive --poll and --pause");
}

const home = process.env.HOME;
const keys = JSON.parse(readFileSync(process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`, "utf8"));
// The child scripts read plain key strings; refuse any other format here rather than fail in every child.
for (const role of ["owner", "executor"]) {
  if (typeof keys[role] !== "string") throw new Error(`The ${role} key must be a plain hex string`);
}
const wallets = { owner: privateKeyToAccount(keys.owner).address, executor: privateKeyToAccount(keys.executor).address };
const config = JSON.parse(readFileSync(new URL("../demo/morpho-worker.json", import.meta.url), "utf8"));
const client = createPublicClient({ chain: baseSepolia,
  transport: http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000, retryCount: 2 }) });
const log = (event) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));

let stopping = false;
let current = null; // the running child, stopped with the cycle
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { stopping = true; current?.kill("SIGTERM"); log({ event: "STOPPING" }); });

// Runs a sibling script and returns its exit code and its last JSON object on stdout (a script may print progress
// lines first). Its stderr is dropped: RPC errors can carry signed calldata. A child still running after childTimeout
// (an RPC that never answers) is sent SIGTERM, then SIGKILL 10 s later, and reported as failed; the next read resumes
// from chain.
const childTimeout = 10 * 60_000;
function run(script, args) {
  return new Promise((resolve) => {
    if (stopping) return resolve({ code: null, result: null });
    const child = spawn(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args],
      { env: process.env, stdio: ["ignore", "pipe", "ignore"] });
    current = child;
    let killer;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      killer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    }, childTimeout);
    let out = "";
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killer);
      current = null;
      const start = out.lastIndexOf("\n{");
      let result = null;
      try { result = JSON.parse(out.slice(start + 1)); } catch { try { result = JSON.parse(out); } catch {} }
      resolve({ code, result });
    };
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", () => finish(null)); // the process could not be started
    child.on("close", (code) => finish(code));
  });
}
const pausable = async (ms) => {
  const until = Date.now() + ms;
  while (!stopping && Date.now() < until) await sleep(Math.min(5_000, until - Date.now()));
};
const balancesNow = async () => Object.fromEntries(await Promise.all(Object.entries(wallets)
  .map(async ([role, address]) => [role, await client.getBalance({ address })])));
// Liquidate logs for this market and borrower since fromBlock, in 200-block requests (a public RPC limit).
async function liquidationLogs(fromBlock, borrower) {
  const latest = await client.getBlockNumber();
  const logs = [];
  for (let start = fromBlock; start <= latest; start += 200n) {
    const end = start + 199n > latest ? latest : start + 199n;
    logs.push(...await client.request({ method: "eth_getLogs", params: [{ address: config.morpho, fromBlock: toHex(start),
      toBlock: toHex(end), topics: [liquidateTopic, config.marketId, null, `0x${borrower.toLowerCase().slice(2).padStart(64, "0")}`] }] }));
  }
  return { logs, latest };
}

let settled = 0;
let watchFrom = null; // first block to search for this borrower's liquidations; set when a round is sent
let justLiquidated = false;
let repegUnfinished = false;
let roundsSent = 0n; // rounds whose drop this process sent; picks the liquidation-only rounds
const seen = new Set();
log({ event: "START", cycles: cycles || "unbounded", capBps: String(capBps), targetGapBps: String(targetGapBps), minEth: formatEther(minEth) });
while (!stopping && (cycles === 0 || settled < cycles)) {
  try {
    const round = await run("./morpho-demo-round.mjs", []);
    if (stopping) break;
    if (round.code !== 0 || !round.result?.phase || !round.result?.borrower) {
      log({ event: "ROUND_READ_FAILED", code: round.code });
      await pausable(pause);
      continue;
    }
    const { phase, borrower } = round.result;
    // Started (or restarted) on a round already waiting for the worker: watch from about 10 minutes back.
    if (watchFrom === null && phase === "waiting") {
      const latest = await client.getBlockNumber();
      watchFrom = latest > 300n ? latest - 300n : 0n;
    }
    if (watchFrom !== null) {
      const { logs, latest } = await liquidationLogs(watchFrom, borrower);
      for (const hash of newLiquidations({ logs, marketId: config.marketId, borrower, seen })) {
        seen.add(hash);
        settled++;
        justLiquidated = true;
        log({ event: "LIQUIDATED", settled, hash });
      }
      // Re-read the last 20 blocks next time: a log near the head can appear late on a lagging RPC node.
      watchFrom = latest > 20n ? latest - 20n : 0n;
      if (cycles && settled >= cycles) break;
    }
    const decision = cycleDecision({ phase, balances: await balancesNow(), minEth });
    if (decision.action === "wait") {
      await pausable(poll);
      continue;
    }
    if (decision.action === "pause") {
      log({ event: "PAUSED_LOW_ETH", low: decision.low });
      await pausable(pause);
      continue;
    }
    if (justLiquidated) {
      const delay = minDelay + Math.floor(Math.random() * (maxDelay - minDelay + 1));
      log({ event: "DELAY", seconds: Math.round(delay / 1_000) });
      await pausable(delay);
      if (stopping) break;
      justLiquidated = false;
    }
    const plan = repegPlan({ round: roundsSent, every: liquidationOnlyEvery, liquidationOnlyBps, capBps, targetGapBps, unfinished: repegUnfinished });
    const repeg = await run("./morpho-repeg.mjs", [`--cap-bps=${plan.capBps}`, `--target-gap-bps=${plan.targetGapBps}`, "--send"]);
    if (stopping) break;
    if (repeg.code !== 0) {
      // A re-peg that started and stopped short is finished on the next call, down to the target.
      repegUnfinished ||= repeg.result?.action === "repeg";
      log({ event: "REPEG_FAILED", code: repeg.code, gapBps: repeg.result?.gapBps ?? null, gapAfterBps: repeg.result?.gapAfterBps ?? null });
      await pausable(pause);
      continue;
    }
    repegUnfinished = false;
    if (repeg.result?.action === "repeg") log({ event: "REPEGGED", liquidationOnly: plan.liquidationOnly, gapBps: repeg.result.gapBps, gapAfterBps: repeg.result.gapAfterBps, hash: repeg.result.hash });
    // The re-peg and the delay both happen after the first balance check: check again right before sending.
    const recheck = cycleDecision({ phase, balances: await balancesNow(), minEth });
    if (recheck.action === "pause") {
      log({ event: "PAUSED_LOW_ETH", low: recheck.low });
      await pausable(pause);
      continue;
    }
    const sendFrom = await client.getBlockNumber();
    const sent = await run("./morpho-demo-round.mjs", ["--send"]);
    // A worker can liquidate before the sender's own re-read, so the phase after sending may already be past waiting.
    // Any round that sent its drop is watched for liquidations from the block before it was sent.
    if (sent.result?.sent?.includes("drop")) watchFrom = sendFrom;
    if (sent.code !== 0 || !sent.result?.sent?.includes("drop")) {
      log({ event: "ROUND_FAILED", code: sent.code, sent: sent.result?.sent ?? null, phase: sent.result?.phase ?? null });
      await pausable(pause);
      continue;
    }
    roundsSent++;
    log({ event: "ROUND_SENT", liquidationOnly: plan.liquidationOnly, sent: sent.result.sent, phase: sent.result.phase, borrowed: sent.result.borrowed, oraclePrice: sent.result.oraclePrice });
  } catch (error) {
    // An RPC failure in the parent (balances, logs, block number) is retried after the pause; it never ends the loop.
    log({ event: "CYCLE_READ_FAILED", error: error?.name ?? "Error" });
    await pausable(pause);
  }
}
log({ event: "STOPPED", settled });
