// Proves "the Steward never interrupts trading": real child processes under runSupervisor, the Steward killed, crashing
// or hung, while the worker's pid and output stay untouched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runSupervisor } from "../script/cloud-supervisor.mjs";

const dir = mkdtempSync(join(tmpdir(), "sup-iso-"));
const script = (name, body) => { const path = join(dir, name); writeFileSync(path, body); return path; };
const worker = script("worker.mjs", `let n = 0; setInterval(() => console.log("tick " + process.pid + " " + ++n), 100);`);
const steward = script("steward.mjs", `if (process.argv[2] === "crash") process.exit(1); setInterval(() => {}, 1000);`);
// Ignores SIGINT; on SIGTERM it writes the marker file (path in argv[2]) and exits 0, so only a real SIGTERM leaves the marker.
const hung = script("hung.mjs", `import { writeFileSync } from "node:fs";
process.on("SIGINT", () => {});
process.on("SIGTERM", () => { writeFileSync(process.argv[2], "got SIGTERM"); process.exit(0); });
setInterval(() => {}, 1000);`);
const MAX_TICK_GAP_MS = 600; // worker ticks every 100 ms

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const value = check(); if (value) return value; }
  assert.fail(`timed out waiting for ${what}`);
};
const delayFn = (previous) => Math.min(2000, Math.max(100, previous * 2)); // test backoff: 100 ms doubling, instead of 5 s

function launch(t, stewardArgs, extra = {}) {
  const events = [];
  const lines = [];
  const supervisor = runSupervisor(
    [{ name: "worker", args: [worker] }, { name: "steward", args: [steward, ...stewardArgs] }],
    { log: (event) => events.push({ ...event, at: Date.now() }), onLine: (name, line) => lines.push({ name, line, at: Date.now() }), delayFn, root: dir, ...extra });
  t.after(() => supervisor.shutdown("SIGINT"));
  const ticks = () => lines.filter((l) => l.name === "worker").map((l) => l.line.split(" "));
  const starts = (child) => events.filter((e) => e.event === "START" && e.child === child);
  // Continuity: no stall in the worker's ticks from the first tick to now (a frozen worker keeps its pid and later catches up).
  const assertNoStall = (what) => {
    const times = [starts("worker")[0].at, ...lines.filter((l) => l.name === "worker").map((l) => l.at), Date.now()]; // from worker START, so a stall before its first tick counts
    const gaps = times.slice(1).map((at, i) => at - times[i]);
    assert.ok(Math.max(...gaps) < MAX_TICK_GAP_MS, `${what}: worker stalled, max gap between ticks ${Math.max(...gaps)} ms`);
  };
  return { events, supervisor, ticks, starts, assertNoStall };
}

test("SIGKILL on the Steward leaves the worker's pid and ticking untouched, and the Steward restarts", async (t) => {
  const { starts, ticks, events, assertNoStall } = launch(t, ["sleep"]);
  const [workerStart] = await until(() => starts("worker").length && starts("worker"), "worker START");
  const [stewardStart] = await until(() => starts("steward").length && starts("steward"), "steward START");
  await until(() => ticks().length >= 3, "first ticks");
  const before = ticks().length;
  process.kill(stewardStart.pid, "SIGKILL");
  const restarted = await until(() => starts("steward")[1], "steward restart");
  assert.notEqual(restarted.pid, stewardStart.pid);
  assert.ok(events.some((e) => e.event === "EXIT" && e.child === "steward" && e.signal === "SIGKILL"));
  await until(() => ticks().length >= before + 3, "worker ticks after the kill");
  assert.equal(starts("worker").length, 1, "the worker was never restarted");
  assert.equal(starts("worker")[0].pid, workerStart.pid);
  assert.ok(ticks().every(([, pid]) => pid === String(workerStart.pid)), "every tick comes from the original worker pid");
  assert.doesNotThrow(() => process.kill(workerStart.pid, 0), "the worker is still alive");
  assertNoStall("across the Steward kill");
});

test("a Steward that keeps exiting 1 backs off while the worker keeps ticking on one pid", async (t) => {
  const { starts, ticks, events, assertNoStall } = launch(t, ["crash"]);
  const exits = () => events.filter((e) => e.event === "EXIT" && e.child === "steward");
  await until(() => exits().length >= 4, "four steward exits");
  assert.ok(exits().every((e) => e.code === 1));
  const delays = exits().map((e) => e.restartInMs);
  assert.deepEqual(delays.slice(0, 4), [100, 200, 400, 800]);
  const pids = new Set(starts("worker").map((e) => e.pid));
  assert.equal(starts("worker").length, 1, "the worker was never restarted");
  const before = ticks().length;
  await until(() => ticks().length >= before + 2, "worker ticks while the Steward crash-loops");
  assert.deepEqual([...new Set(ticks().map(([, pid]) => pid))], [String([...pids][0])]);
  assert.equal(events.filter((e) => e.event === "EXIT" && e.child === "worker").length, 0);
  assertNoStall("across the Steward crash loop");
});

test("shutdown escalates to SIGTERM when a Steward ignores SIGINT, and stops the worker too", async () => {
  const events = [];
  const ticks = [];
  const marker = join(dir, "hung-got-sigterm");
  const supervisor = runSupervisor([{ name: "worker", args: [worker] }, { name: "hung", args: [hung, marker] }],
    { log: (event) => events.push(event), onLine: (name) => { if (name === "worker") ticks.push(Date.now()); }, delayFn, root: dir, shutdownGraceMs: 300 });
  try {
    await until(() => events.filter((e) => e.event === "START").length === 2, "both START");
    const pids = events.filter((e) => e.event === "START").map((e) => e.pid);
    await sleep(800);
    assert.ok(ticks.length >= 5, `the worker keeps ticking while the Steward is hung (${ticks.length} ticks)`);
    assert.ok(Date.now() - ticks.at(-1) < MAX_TICK_GAP_MS, "the worker is still ticking right now");
    assert.ok(Math.max(...ticks.slice(1).map((at, i) => at - ticks[i])) < MAX_TICK_GAP_MS, "no worker stall while the Steward is hung");
    assert.equal(existsSync(marker), false, "no SIGTERM before shutdown");
    const begun = Date.now();
    const timeout = sleep(5000).then(() => "timeout");
    assert.notEqual(await Promise.race([supervisor.shutdown("SIGINT"), timeout]), "timeout", "shutdown never resolved: no SIGTERM escalation");
    const took = Date.now() - begun;
    assert.ok(took >= 250, `resolved before the grace period (${took} ms): SIGINT alone should not have stopped the hung child`);
    assert.ok(took < 2000, `shutdown took ${took} ms`);
    assert.equal(supervisor.running(), 0);
    assert.equal(existsSync(marker), true, "the hung Steward received SIGTERM (not SIGKILL) and exited cleanly");
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally { for (const e of events) if (e.event === "START") try { process.kill(e.pid, "SIGKILL"); } catch { /* already gone */ } }
});

test.after(() => {
  // pgrep exit 1 = no matches (good), 0 = orphans, anything else = the check itself failed, which must fail the test.
  const found = spawnSync("pgrep", ["-f", dir], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  if (found.error || (found.status !== 0 && found.status !== 1)) {
    assert.fail(`orphan check could not run: status ${found.status}, ${found.error?.message ?? ""} ${found.stderr}`);
  }
  assert.equal(found.status, 1, `orphan child processes left: ${found.stdout}`);
});
