// Cloud supervisor (Render): runs the worker feed, the Aave and Morpho workers, the Morpho demo cycle and the Steward
// as separate child processes. Each child restarts on its own with backoff; one crashing or hanging never restarts,
// blocks or stops another. The Steward runs once per interval (default 15 min) and never with --operator-approved:
// pool and switch changes stay held for the operator's manual command.
// Nothing sends a transaction unless FLASHSQUAD_CLOUD_SUBMIT=1: without it the workers only watch, the demo cycle and the
// Steward's --send are off. Set it only after the Mac workers are stopped (exactly one of each worker).
// SIGTERM / SIGINT: forwards SIGINT to every child, waits up to 25 s, then SIGTERM. Never SIGKILL.
// runSupervisor() is the loop without the process wiring, so test/supervisor-isolation.test.mjs can prove the isolation.
// Usage: node script/cloud-supervisor.mjs
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const submit = process.env.FLASHSQUAD_CLOUD_SUBMIT === "1";
const stewardEveryMs = Number(process.env.FLASHSQUAD_STEWARD_EVERY_MIN ?? 15) * 60_000;
const aaveRoundEveryMs = Number(process.env.FLASHSQUAD_AAVE_ROUND_EVERY_MIN ?? 10) * 60_000;
const billingEveryMs = Number(process.env.FLASHSQUAD_INFERENCE_BILLING_EVERY_MIN ?? 30) * 60_000;
const log = (event) => console.log(JSON.stringify({ ts: new Date().toISOString(), source: "supervisor", ...event }));

// RPC errors can carry signed calldata or signatures: keep 32-byte hashes (tx links), redact longer hex runs.
export const redact = (line) => line.replace(/0x[0-9a-fA-F]{65,}/g, "0x[redacted]");

// Least privilege: the cloud key file must not hold the recovery (config signer, operator approvals) key.
export function checkCloudKeys(path) {
  const keys = JSON.parse(readFileSync(path, "utf8"));
  if (Object.hasOwn(keys, "recovery")) throw new Error("The cloud key file must not contain the recovery key");
  for (const role of ["owner", "setup", "risk", "executor", "scout", "treasury", "steward"]) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(keys[role] ?? "")) throw new Error(`The cloud key file is missing the ${role} key`);
  }
}

export function children({ submit: sending = submit, aaveBorrowers = Boolean(process.env.FLASHSQUAD_AAVE_BORROWERS) } = {}) {
  const worker = (market) => ["script/lending-worker.mjs", `demo/${market}-worker.json`, "--watch", ...(sending ? ["--submit"] : [])];
  return [
    { name: "feed", args: ["script/worker-feed.mjs"] },
    { name: "aave", args: worker("aave") },
    { name: "morpho", args: worker("morpho"),
      env: { MORPHO_SCOUT_RPC_URL: process.env.MORPHO_SCOUT_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com" } },
    ...(sending ? [{ name: "cycle", args: ["script/demo-cycle.mjs", "--min-delay=600", "--max-delay=900"] }] : []),
    { name: "steward", args: ["script/steward-agent.mjs", ...(sending ? ["--send"] : [])], every: stewardEveryMs },
    // Aave demo rounds need borrower A's key (FLASHSQUAD_AAVE_BORROWERS_B64): without it the cloud runs no Aave rounds.
    ...(sending && aaveBorrowers ? [{ name: "aave-round", args: ["script/aave-round-once.mjs"], every: aaveRoundEveryMs }] : []),
    // AI agents pay for their own model calls from their earned USDC, outside the liquidation path.
    ...(sending ? [{ name: "billing", args: ["script/inference-billing.mjs", "--send"], every: billingEveryMs }] : []),
    // The treasury turns its earned USDC into ETH for the agents' gas top-ups.
    ...(sending ? [{ name: "refuel", args: ["script/treasury-refuel.mjs", "--send"], every: billingEveryMs }] : []),
  ];
}

// Restart delay after a child exits: 5 s doubling to 5 min; a child that ran 10 min or more starts again from 5 s.
export function nextDelay(previous, ranMs) {
  if (ranMs >= 10 * 60_000) return 5_000;
  return Math.min(300_000, Math.max(5_000, previous * 2));
}

function supervise(spec, state, { log, root, execPath, onLine, delayFn }) {
  let delay = 0;
  let child = null;
  let timer = null;
  const start = () => {
    timer = null;
    if (state.stopping) return;
    const startedAt = Date.now();
    child = spawn(execPath, spec.args, { cwd: root, env: { ...process.env, ...spec.env }, stdio: ["ignore", "pipe", "pipe"] });
    log({ event: "START", child: spec.name, pid: child.pid });
    for (const stream of [child.stdout, child.stderr]) {
      let rest = "";
      stream.on("data", (chunk) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop();
        for (const line of lines) if (line) onLine(spec.name, redact(line).slice(0, 2000));
      });
    }
    child.on("exit", (code, signal) => {
      child = null;
      const ranMs = Date.now() - startedAt;
      if (state.stopping) return state.exited();
      // A periodic child (the Steward) waits its interval after a normal run; a crash backs off like the others.
      delay = spec.every && code === 0 ? spec.every : delayFn(delay, ranMs);
      log({ event: "EXIT", child: spec.name, code, signal, restartInMs: delay });
      timer = setTimeout(start, delay);
    });
  };
  start();
  return {
    running: () => child !== null,
    stop(signal) { clearTimeout(timer); child?.kill(signal); },
  };
}

// Starts every spec as its own supervised child. shutdown(signal) resolves once all children have exited.
export function runSupervisor(specs, { log: logEvent = log, root: cwd = root, shutdownGraceMs = 25_000, execPath = process.execPath,
  onLine = (name, line) => console.log(`[${name}] ${line}`), delayFn = nextDelay } = {}) {
  const state = { stopping: false, exited: () => {} };
  const opts = { log: logEvent, root: cwd, execPath, onLine, delayFn };
  const running = specs.map((spec) => supervise(spec, state, opts));
  let stopped = null;
  const shutdown = (signal) => {
    if (stopped) return stopped;
    state.stopping = true;
    logEvent({ event: "STOPPING", signal });
    stopped = new Promise((resolve) => {
      const done = () => { if (running.every((item) => !item.running())) resolve(); };
      state.exited = done;
      for (const item of running) item.stop("SIGINT");
      setTimeout(() => { for (const item of running) item.stop("SIGTERM"); }, shutdownGraceMs).unref();
      done();
    });
    return stopped;
  };
  return { shutdown, running: () => running.filter((item) => item.running()).length };
}

// Hosts without secret files (Railway) pass the key file as base64 in FLASHSQUAD_CLOUD_KEYS_B64; it is written to an
// owner-only file outside the persistent disk and removed from the children's environment.
function keysFromEnv() {
  const encoded = process.env.FLASHSQUAD_CLOUD_KEYS_B64;
  if (!encoded) return;
  const path = "/tmp/flashsquad-keys/cloud-keys.json";
  mkdirSync("/tmp/flashsquad-keys", { recursive: true, mode: 0o700 });
  writeFileSync(path, Buffer.from(encoded, "base64").toString("utf8"), { mode: 0o600 });
  delete process.env.FLASHSQUAD_CLOUD_KEYS_B64;
  process.env.FLASHSQUAD_TEST_KEY_FILE = path;
  process.env.FLASHSQUAD_LOCAL_SIGNERS = path;
  // Optional: Aave borrower A for the cloud Aave demo rounds, written the same way.
  const borrowers = process.env.FLASHSQUAD_AAVE_BORROWERS_B64;
  if (borrowers) {
    const borrowerPath = "/tmp/flashsquad-keys/aave-borrowers.json";
    writeFileSync(borrowerPath, Buffer.from(borrowers, "base64").toString("utf8"), { mode: 0o600 });
    delete process.env.FLASHSQUAD_AAVE_BORROWERS_B64;
    process.env.FLASHSQUAD_AAVE_BORROWERS = borrowerPath;
  }
}

function main() {
  keysFromEnv();
  const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE;
  if (!keyFile) throw new Error("Set FLASHSQUAD_TEST_KEY_FILE to the cloud key file");
  checkCloudKeys(keyFile);
  // State lives on the persistent disk ($HOME/.flashsquad). Seed the swap-router record once so the re-peg reuses it.
  const dir = `${homedir()}/.flashsquad`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const seed = `${root}/deploy/seed/aave-repeg-state.json`;
  if (!existsSync(`${dir}/aave-repeg-state.json`) && existsSync(seed)) copyFileSync(seed, `${dir}/aave-repeg-state.json`);
  log({ event: "BOOT", submit, stewardEveryMin: stewardEveryMs / 60_000 });

  const supervisor = runSupervisor(children());
  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    supervisor.shutdown(signal).then(() => { log({ event: "STOPPED" }); process.exit(0); });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
