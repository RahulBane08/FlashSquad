// Proves "the Steward never interrupts trading": real child processes under runSupervisor, the Steward killed, crashing
// or hung, while the worker's pid and output stay untouched.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runSupervisor } from "../script/cloud-supervisor.mjs";

const dir = mkdtempSync(join(tmpdir(), "sup-iso-"));
const script = (name, body) => { const path = join(dir, name); writeFileSync(path, body); return path; };
const worker = script("worker.mjs", `let n = 0; setInterval(() => console.log("tick " + process.pid + " " + ++n), 100);`);
const steward = script("steward.mjs", `if (process.argv[2] === "crash") process.exit(1); setInterval(() => {}, 1000);`);
const hung = script("hung.mjs", `process.on("SIGINT", () => {}); setInterval(() => {}, 1000);`);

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
    { log: (event) => events.push(event), onLine: (name, line) => lines.push({ name, line }), delayFn, root: dir, ...extra });
  t.after(() => supervisor.shutdown("SIGINT"));
  const ticks = () => lines.filter((l) => l.name === "worker").map((l) => l.line.split(" "));
  const starts = (child) => events.filter((e) => e.event === "START" && e.child === child);
  return { events, supervisor, ticks, starts };
}

test("SIGKILL on the Steward leaves the worker's pid and ticking untouched, and the Steward restarts", async (t) => {
  const { starts, ticks, events } = launch(t, ["sleep"]);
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
});

test("a Steward that keeps exiting 1 backs off while the worker keeps ticking on one pid", async (t) => {
  const { starts, ticks, events } = launch(t, ["crash"]);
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
});

test("shutdown escalates to SIGTERM when a Steward ignores SIGINT, and stops the worker too", async () => {
  const events = [];
  const supervisor = runSupervisor([{ name: "worker", args: [worker] }, { name: "hung", args: [hung] }],
    { log: (event) => events.push(event), onLine: () => {}, delayFn, root: dir, shutdownGraceMs: 300 });
  try {
    await until(() => events.filter((e) => e.event === "START").length === 2, "both START");
    const pids = events.filter((e) => e.event === "START").map((e) => e.pid);
    await sleep(200);
    const begun = Date.now();
    const timeout = sleep(5000).then(() => "timeout");
    assert.notEqual(await Promise.race([supervisor.shutdown("SIGINT"), timeout]), "timeout", "shutdown never resolved: no SIGTERM escalation");
    const took = Date.now() - begun;
    assert.ok(took >= 250, `resolved before the grace period (${took} ms): SIGINT alone should not have stopped the hung child`);
    assert.ok(took < 2000, `shutdown took ${took} ms`);
    assert.equal(supervisor.running(), 0);
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally { for (const e of events) if (e.event === "START") try { process.kill(e.pid, "SIGKILL"); } catch { /* already gone */ } }
});

test.after(() => {
  let left = "";
  try { left = execFileSync("pgrep", ["-f", dir], { encoding: "utf8" }).trim(); } catch { /* pgrep exits 1 when nothing matches */ }
  rmSync(dir, { recursive: true, force: true });
  assert.equal(left, "", "no orphan child processes");
});
