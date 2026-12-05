import assert from "node:assert/strict";
import test from "node:test";
import { selectCohort } from "../script/morpho-cohort.mjs";

const log = (transactionHash, blockNumber, logIndex, args = {}) => ({
  transactionHash, blockNumber, logIndex,
  args: { id: "usdc-market", repaidAssets: 100_000_000n, seizedAssets: 1n, badDebtAssets: 0n, ...args },
});

test("Morpho cohort caps chronological selection and excludes batched, wrong-loan and insolvent exits", () => {
  const logs = [
    log("later", 3n, 2), log("batch", 2n, 1), log("batch", 2n, 2),
    log("wrong", 1n, 1, { id: "other-market" }), log("bad-debt", 1n, 2, { badDebtAssets: 1n }),
    log("small", 1n, 3, { repaidAssets: 99_999_999n }), log("large", 1n, 4, { repaidAssets: 100_000_000_001n }),
    log("first", 3n, 1),
  ];
  const market = new Set(["usdc-market"]);
  assert.deepEqual(selectCohort(logs, market).map((row) => row.transactionHash), ["first", "later"]);
  assert.deepEqual(selectCohort(logs, market, 1).map((row) => row.transactionHash), ["first"]);
});
