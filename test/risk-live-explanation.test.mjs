import assert from "node:assert/strict";
import test from "node:test";
import { createLiveRiskExplainer, riskFacts } from "../script/risk-explanation.mjs";
import { telemetryEvent } from "../script/telemetry.mjs";
import { parseTelemetry } from "../launch-ui/server/telemetry.mjs";

const answer = (summary) => async () => ({ result: { summary } });

test("Risk's live explanation keeps a plain sentence and drops anything with numbers or markup", async () => {
  const good = "I signed the plan because the simulation left a surplus above the minimum.";
  assert.equal(await createLiveRiskExplainer(answer(`  ${good} `))({}), good);
  assert.equal(await createLiveRiskExplainer(answer("I signed it for a surplus of 12 USDC."))({}), null);
  assert.equal(await createLiveRiskExplainer(answer("<b>signed</b> the plan for you"))({}), null);
  assert.equal(await createLiveRiskExplainer(answer("Too short"))({}), null);
  assert.equal(await createLiveRiskExplainer(async () => null)({}), null);
  assert.equal(createLiveRiskExplainer(null), null);
});

test("the facts Risk explains are words, never raw numbers", () => {
  const approved = riskFacts({ decision: "approved", review: { status: "SIMULATED", netSurplus: 123n }, mode: "LIQUIDATION_PLUS_ARB", winner: "sniper" });
  assert.equal(approved.route, "liquidation plus an arbitrage swap");
  assert.equal(approved.proposedBy, "the Sniper agent");
  assert.match(approved.why, /signed it and it settled/);
  const expired = riskFacts({ decision: "rejected", review: { status: "REJECTED", reason: "EXPIRED" }, mode: "LIQUIDATION_ALONE", winner: "baseline" });
  assert.equal(expired.route, "liquidation alone");
  assert.match(expired.why, /deadline passed/);
  assert.ok(!/\d/.test(JSON.stringify([approved, expired])));
  // Recovered settlements carry no route: none is claimed.
  const recovered = riskFacts({ decision: "approved" });
  assert.ok(!("route" in recovered) && !("proposedBy" in recovered));
});

test("a risk_explained line is written by the worker and shown on the desk; a summary on any other kind is refused", () => {
  const summary = "I did not sign the plan because the simulation failed a check.";
  const opportunity = "a".repeat(32);
  const now = new Date();
  const line = JSON.stringify(telemetryEvent({ chainId: 84532, market: "Aave v3", kind: "risk_explained", opportunity, summary, now }));
  const desk = parseTelemetry([line], now.getTime());
  assert.equal(desk.activity.length, 1);
  assert.equal(desk.activity[0].agent, "risk");
  assert.equal(desk.activity[0].message, `Aave v3 · Risk (AI): ${summary}`);
  assert.throws(() => telemetryEvent({ chainId: 84532, market: "Aave v3", kind: "approved", opportunity, summary }), /summary requires/);
  assert.throws(() => telemetryEvent({ chainId: 84532, market: "Aave v3", kind: "risk_explained", opportunity, summary: "Paid 5 USDC to you" }), /Invalid Risk/);
  assert.throws(() => telemetryEvent({ chainId: 84532, market: "Aave v3", kind: "risk_explained", summary }), /Invalid Risk/);
  // The desk applies the same rules to lines it did not write.
  const forged = (fields) => JSON.stringify({ chainId: 84532, market: "Aave v3", ts: now.toISOString(), opportunity, ...fields });
  assert.equal(parseTelemetry([forged({ kind: "risk_explained", summary: "<script>alert(1)</script> hello" })], now.getTime()).activity.length, 0);
  assert.equal(parseTelemetry([forged({ kind: "approved", summary })], now.getTime()).activity.length, 0);
});
