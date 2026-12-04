const FEE_SCALE = 1_000_000n;
const Q192 = 1n << 192n;

export function enumerateCycles(pools, settlement, rebatePool, maxHops) {
  const adjacency = new Map();
  for (const [index, pool] of pools.entries()) {
    for (const [from, to] of [[pool.currency0, pool.currency1], [pool.currency1, pool.currency0]]) {
      const edges = adjacency.get(from) ?? [];
      edges.push({ pool: index, to, zeroForOne: from === pool.currency0 });
      adjacency.set(from, edges);
    }
  }

  const cycles = [];
  function visit(currency, path, visited) {
    if (path.length === maxHops) return;
    for (const edge of adjacency.get(currency) ?? []) {
      if (path.some((step) => step.pool === edge.pool)) continue;
      const next = [...path, edge];
      if (edge.to === settlement) {
        if (next.length >= 2 && next.some((step) => step.pool === rebatePool)) {
          cycles.push(next);
          if (cycles.length > 64) throw new Error("More than 64 cycles. Narrow the pool list or hop limit.");
        }
      } else if (!visited.has(edge.to)) {
        visit(edge.to, next, new Set([...visited, edge.to]));
      }
    }
  }
  visit(settlement, [], new Set([settlement]));
  return cycles;
}

export function rankCycles(cycles, pools, prices, updatedPools, maxCandidates) {
  return cycles.flatMap((route) => {
    if (!route.some((step) => updatedPools.has(step.pool))) return [];
    let out = 1n;
    let input = 1n;
    for (const step of route) {
      const ratio = prices[step.pool] ** 2n;
      if (ratio === 0n) return [];
      out *= (step.zeroForOne ? ratio : Q192) * (FEE_SCALE - BigInt(pools[step.pool].fee));
      input *= (step.zeroForOne ? Q192 : ratio) * FEE_SCALE;
    }
    return out > input ? [{ route, out, input }] : [];
  }).sort((a, b) => {
    const spreadDifference = a.out * b.input - b.out * a.input;
    return spreadDifference > 0n ? -1 : Number(spreadDifference < 0n);
  }).slice(0, maxCandidates).map(({ route }) => route);
}
