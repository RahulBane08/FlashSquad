import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeEventLog, parseAbiItem, toEventSelector } from "viem";
import { selectLiquidationRoute } from "./liquidation-selector.mjs";

const comparison = parseAbiItem(
  "event Comparison(bytes32 state,uint256 size,uint256 route,uint256 proceeds,uint256 debt,uint256 cost)",
);
const topic = toEventSelector(comparison);
const replay = JSON.parse(readFileSync(0, "utf8"));
const result = replay["test/LiquidationDecisionFork.t.sol:LiquidationDecisionForkTest"]
  ?.test_results["testHistoricalLiquidationDecision()"];
assert.equal(result?.status, "Success", result?.reason ?? "Historical fork replay failed");

const rows = result.logs.filter(({ topics }) => topics[0] === topic).map(({ topics, data }) => {
  const { args } = decodeEventLog({ abi: [comparison], topics, data });
  return {
    ...args,
    route: args.size === 0n ? "liquidation" : `v3-cycle-${args.route}:${args.size}`,
  };
});
const baselines = rows.filter(({ size }) => size === 0n);
assert.equal(baselines.length, 1, "Expected one liquidation baseline");
const [baseline] = baselines;
const alternatives = rows.filter(({ size }) => size !== 0n);
assert.equal(new Set(alternatives.map(({ route }) => route)).size, 28, "Incomplete arbitrage grid");

const decision = selectLiquidationRoute(baseline, alternatives);
process.stdout.write(JSON.stringify({
  forkTransaction: baseline.state,
  comparedCycles: alternatives.length,
  unit: "USDC micros",
  decision,
}, (_, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
