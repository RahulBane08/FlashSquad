import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const amount = (value, label) => {
  assert.ok(typeof value === "string" && /^\d{1,36}$/.test(value), `Invalid ${label}`);
  return BigInt(value);
};

export function operatingEconomics({ evidence, window, unit, attempts, inference, rpc }) {
  assert.ok(evidence === "replay" || evidence === "observed", "Identify the source of the evidence");
  assert.ok(typeof window === "string" && window.trim().length > 0, "Provide an evaluation window");
  assert.equal(unit, "USDC micros", "Convert operating expenses and settlements to USDC micros before accounting");
  assert.ok(Array.isArray(attempts), "Include the complete window of included transaction attempts");
  const totals = { network: 0n, failedNetwork: 0n, capture: 0n, gross: 0n, lp: 0n, agents: 0n, treasury: 0n, reserve: 0n };
  const seen = new Set();
  let settled = 0;
  for (const attempt of attempts) {
    assert.match(attempt.hash, /^0x[0-9a-f]{64}$/i, "Invalid attempt identifier");
    const key = attempt.hash.toLowerCase();
    assert.ok(!seen.has(key), "Duplicate attempt");
    seen.add(key);
    assert.ok(attempt.status === "SETTLED" || attempt.status === "REVERTED", "Unknown execution outcome");
    const network = amount(attempt.network, "network expense");
    const capture = amount(attempt.capture, "capture expense");
    totals.network += network;
    totals.capture += capture;
    if (attempt.status === "REVERTED") {
      assert.ok(attempt.settlement == null, "Reverted attempts cannot pay out");
      totals.failedNetwork += network;
      continue;
    }
    settled++;
    const { settlement } = attempt;
    const [gross, lp, agents, treasury, reserve] = ["gross", "lp", "agents", "treasury", "reserve"]
      .map((key) => amount(settlement[key], key));
    assert.equal(gross, lp + agents + treasury + reserve, "Settlement amounts do not reconcile");
    totals.gross += gross;
    totals.lp += lp;
    totals.agents += agents;
    totals.treasury += treasury;
    totals.reserve += reserve;
  }
  const operatingCost = totals.network + totals.capture + amount(inference, "window inference cost") + amount(rpc, "window RPC cost");
  const fundingAvailable = totals.agents + totals.reserve;
  return {
    evidence, window, unit, settled, reverted: seen.size - settled, ...totals,
    operatingCost, fundingAvailable, fundingBalance: fundingAvailable - operatingCost,
    retainedAfterLpAndCosts: totals.gross - totals.lp - operatingCost,
    coversCosts: settled > 0 && fundingAvailable >= operatingCost,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  assert.equal(process.argv.length, 3, "Pass an economics window JSON file");
  const result = operatingEconomics(JSON.parse(readFileSync(process.argv[2], "utf8")));
  console.log(JSON.stringify(result, (_, value) => typeof value === "bigint" ? String(value) : value, 2));
}
