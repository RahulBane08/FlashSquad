import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The wrapper resolves both steps next to itself, so a copy beside stub steps runs them without a chain.
function run({ repegExit }) {
  const dir = mkdtempSync(join(tmpdir(), "aave-once-"));
  copyFileSync(new URL("../script/aave-round-once.mjs", import.meta.url), join(dir, "aave-round-once.mjs"));
  writeFileSync(join(dir, "aave-repeg.mjs"), `process.exit(${repegExit});`);
  writeFileSync(join(dir, "aave-demo-round.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(dir, "round-ran"))}, "1");`);
  const result = spawnSync(process.execPath, [join(dir, "aave-round-once.mjs")], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, roundRan: existsSync(join(dir, "round-ran")) };
}

test("a failed re-peg stops the step before a borrower is parked against an off-peg pool", () => {
  const { status, stdout, roundRan } = run({ repegExit: 1 });
  assert.equal(status, 1);
  assert.equal(roundRan, false);
  assert.match(stdout, /"AAVE_STEP_FAILED","script":"aave-repeg.mjs"/);
});

test("a successful re-peg goes on to advance the borrower round", () => {
  const { status, roundRan } = run({ repegExit: 0 });
  assert.equal(status, 0);
  assert.equal(roundRan, true);
});
