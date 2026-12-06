// One cloud Aave demo step, run every few minutes by the cloud supervisor: re-peg the Aave sale pool to the oracle, then
// advance borrower A's round (fund, reopen, park just above HF 1). Both scripts read their state from chain, so a
// parked position waiting for a real ETH tick down is left alone. A failed re-peg stops the step: a position parked
// against an off-peg sale pool would be liquidated at a loss of its bonus. Exits non-zero if either step fails.
// Usage: node script/aave-round-once.mjs
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

let failed = false;
for (const script of ["aave-repeg.mjs", "aave-demo-round.mjs"]) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), "--send"], { stdio: "inherit" });
  if (result.status !== 0) {
    failed = true;
    console.log(JSON.stringify({ event: "AAVE_STEP_FAILED", script, code: result.status }));
    break;
  }
}
process.exit(failed ? 1 : 0);
