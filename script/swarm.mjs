import { hintIsFresh } from "./agent-hints.mjs";

// Runs an agent off the worker's critical path. observe() starts at most one model call and returns at once.
// A result is served only while the agent's input key is unchanged; any change in its input makes it stale.
export function createBackgroundAgent({ produce, keyOf, minIntervalMs = 30_000, now = Date.now, onError = () => {} }) {
  let running = null;
  let done = null;
  let lastStart = -Infinity;
  return {
    observe(input) {
      const key = keyOf(input);
      if (running || done?.key === key || now() - lastStart < minIntervalMs) return;
      lastStart = now();
      running = (async () => produce(input))()
        // An empty answer (cap reached, invalid output) is not kept, so the same input is retried after the interval.
        .then((value) => { if (value !== null && value !== undefined) done = { key, value }; }, (error) => { onError(error); })
        .finally(() => { running = null; });
    },
    latest: (input) => (done && done.key === keyOf(input) ? done.value : null),
    settled: () => running ?? Promise.resolve(),
  };
}

// Scout input: the liquidatable positions at one snapshot. Its key is the market binding, each position's state, and
// what the model sees in coarse steps (health per 1%, debt and collateral per doubling): a new event or a real move in
// health or size discards the ranking, while interest accrual between blocks does not.
const bits = (value) => (typeof value === "bigint" && value > 0n ? value.toString(2).length : 0);
export const scoutInputKey = ({ binding, positions }) => JSON.stringify([binding.chainId, binding.strategyId,
  String(binding.version), positions.map(({ borrower, key, healthFactorBps, debt, collateral }) =>
    `${borrower.toLowerCase()}@${key}:${BigInt(healthFactorBps ?? 0n) / 100n}:${bits(debt)}:${bits(collateral)}`).sort()]);

export const scoutSizeBps = [2500, 5000, 10000];
export const scoutQuoteBudget = 2;

export function createScoutPriorityPolicy(ai) {
  if (!ai) return null;
  return async ({ positions }) => {
    const shown = positions.slice(0, 16);
    const answer = await ai({
      system: "You rank liquidatable lending positions for a liquidation desk. Every position is already quoted at full size by a deterministic baseline; your ranking only adds up to two extra quotes. List up to four position indexes, most valuable first: prefer large debt and the lowest health factor. Choose sizeBps 10000 for full size, or 5000 or 2500 for a partial liquidation when the pools look thin relative to the debt.",
      user: shown.map(({ debt, collateral, healthFactorBps }, index) => ({ index, debt: String(debt),
        collateral: String(collateral), healthFactorBps: String(healthFactorBps) })),
      maxTokens: 48,
      schema: {
        type: "object",
        properties: {
          order: { type: "array", items: { type: "integer", minimum: 0, maximum: shown.length - 1 }, maxItems: 4 },
          sizeBps: { type: "integer", enum: scoutSizeBps },
        },
        required: ["order", "sizeBps"], additionalProperties: false,
      },
    });
    const { order, sizeBps } = answer?.result ?? {};
    if (!Array.isArray(order) || !scoutSizeBps.includes(sizeBps)) return null;
    const picked = [...new Set(order.filter((index) => Number.isSafeInteger(index) && index >= 0 && index < shown.length))];
    return { order: picked.slice(0, 4).map((index) => shown[index].borrower), sizeBps,
      ...(answer.outputTokens === undefined ? {} : { outputTokens: answer.outputTokens }) };
  };
}

// Turns a Scout ranking into hints bound to the snapshot the worker is quoting.
export function scoutHints(ranking, { binding, positions }) {
  if (!ranking) return [];
  const states = new Map(positions.map(({ borrower, key }) => [borrower.toLowerCase(), key]));
  return ranking.order.filter((borrower) => states.has(borrower.toLowerCase())).map((borrower) => ({
    agent: "scout", binding, borrower, state: states.get(borrower.toLowerCase()), sizeBps: ranking.sizeBps }));
}

// The baseline always quotes the largest positions at every size. Scout hints only add quotes, within their own budget:
// a position outside the baseline, or (Aave) a partial size of a ranked position.
export function planCandidates({ opportunities, limit = 8, hints = [], current, partialSizes = false }) {
  const byDebt = [...opportunities].sort((a, b) => (a.debt > b.debt ? -1 : a.debt < b.debt ? 1 : 0));
  const baseline = byDebt.slice(0, limit).map((opportunity) => ({ ...opportunity, agent: "baseline" }));
  const quoted = new Set(baseline.map(({ key }) => key));
  const added = [];
  let budget = scoutQuoteBudget;
  for (const hint of hints) {
    if (budget === 0) break;
    if (!hintIsFresh(hint, current) || typeof hint.borrower !== "string") continue;
    const opportunity = byDebt.find(({ borrower, key }) => borrower.toLowerCase() === hint.borrower.toLowerCase()
      && key === hint.state);
    if (!opportunity) continue;
    // The full size is the largest one the scan offers (Morpho lists several, smallest first).
    const full = opportunity.sizes.reduce((max, size) => (size.principal > max.principal ? size : max));
    if (!quoted.has(opportunity.key)) {
      quoted.add(opportunity.key);
      budget--;
      added.push({ ...opportunity, sizes: [full], agent: "scout" });
    }
    if (partialSizes && budget > 0 && scoutSizeBps.includes(hint.sizeBps) && hint.sizeBps < 10_000) {
      const principal = full.principal * BigInt(hint.sizeBps) / 10_000n;
      const sizeKey = `${opportunity.key}#${hint.sizeBps}`;
      if (principal > 0n && !quoted.has(sizeKey)) {
        quoted.add(sizeKey);
        budget--;
        added.push({ ...opportunity, sizes: [{ ...full, principal }], agent: "scout" });
      }
    }
  }
  return [...baseline, ...added];
}

function sniperInput({ premiumBps, saleFeePips = 0, alternativeFeePips = 0 }) {
  const edgeBps = Math.floor(Math.abs(Number(premiumBps)) - (saleFeePips + alternativeFeePips) / 100);
  return { premiumBps: String(premiumBps), edgeBps };
}

// Leave out the block so the same model input can reuse an answer for this strategy.
export const sniperInputKey = (signal) => JSON.stringify([signal.binding.chainId,
  signal.binding.strategyId, String(signal.binding.version), sniperInput(signal)]);

// Arb-leg sizes Sniper may propose, in basis points of the configured arbInput (the baseline already tries 1x).
export const sniperSizeBps = [5000, 20000, 40000];
const sniperRoutes = ["sale-first", "alternative-first"];

export function createSniperPolicy(ai) {
  if (!ai) return null;
  return async (signal) => {
    const answer = await ai({
      system: "You size an extra arbitrage leg. Both directions are already simulated at 1x the configured input. "
        + "edgeBps is the absolute pool gap after both pool fees, in basis points. "
        + "Use these bands: edgeBps <= 0: routeId none, sizeBps 5000 (unused); "
        + "0 < edgeBps <= 50: sizeBps 5000; 50 < edgeBps <= 200: sizeBps 20000; edgeBps > 200: sizeBps 40000. "
        + "For positive premiumBps choose sale-first (buy in sale, sell in alternative). For negative premiumBps choose alternative-first. "
        + "Choose a direction only when edgeBps > 0.",
      user: sniperInput(signal),
      maxTokens: 40,
      schema: {
        type: "object",
        properties: { routeId: { type: "string", enum: [...sniperRoutes, "none"] }, sizeBps: { type: "integer", enum: sniperSizeBps } },
        required: ["routeId", "sizeBps"], additionalProperties: false,
      },
    });
    const { routeId, sizeBps } = answer?.result ?? {};
    if (!sniperRoutes.includes(routeId) || !sniperSizeBps.includes(sizeBps)) return null;
    return { routeId, sizeBps, observedBlock: signal.binding?.blockNumber, ...(answer.outputTokens === undefined ? {} : { outputTokens: answer.outputTokens }) };
  };
}

// Turns a Sniper proposal into a route hint bound to the snapshot being quoted. observedBlock records the block
// whose identical pool gap the model actually saw.
export function sniperHints(proposal, signal, arbInput) {
  if (!proposal || !signal?.binding) return [];
  return [{ agent: "sniper", binding: signal.binding, observedBlock: proposal.observedBlock, routeId: proposal.routeId,
    arbInput: arbInput * BigInt(proposal.sizeBps) / 10_000n }];
}
