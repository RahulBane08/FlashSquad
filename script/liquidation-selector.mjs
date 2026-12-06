export function selectLiquidationRoute(baseline, alternatives, minimumNet = 1n) {
  if (typeof minimumNet !== "bigint" || minimumNet <= 0n) throw new RangeError("Invalid minimum net surplus");
  if (!baseline) return { mode: "SKIP", reason: "BASELINE_UNAVAILABLE" };

  const net = ({ proceeds, debt, cost }) => proceeds - debt - cost;
  const baselineNet = net(baseline);
  let winner = baseline;
  let expectedNet = baselineNet;
  let alternativeNet = null;

  for (const candidate of alternatives) {
    if (!candidate || candidate.state !== baseline.state || candidate.debt !== baseline.debt) continue;
    const candidateNet = net(candidate);
    if (alternativeNet === null || candidateNet > alternativeNet) alternativeNet = candidateNet;
    if (candidateNet > expectedNet) {
      winner = candidate;
      expectedNet = candidateNet;
    }
  }

  if (expectedNet < minimumNet) return { mode: "SKIP", reason: "BELOW_MINIMUM", expectedNet };
  const combined = winner !== baseline;
  const requiredNet = combined && baselineNet >= minimumNet ? baselineNet + 1n : minimumNet;
  return {
    mode: combined ? "LIQUIDATION_PLUS_ARB" : "LIQUIDATION_ALONE",
    route: winner.route,
    expectedNet,
    addedNet: expectedNet - baselineNet,
    alternativeNet,
    minimumProceeds: winner.debt + winner.cost + requiredNet,
  };
}
