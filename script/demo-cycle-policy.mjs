// The demo cycle's pure decisions, kept here so they are unit-tested.

// Morpho Blue: Liquidate(bytes32 indexed id, address indexed caller, address indexed borrower, ...).
export const liquidateTopic = "0xa4946ede45d0c6f06a0f5ce92c9ad3b4751452d2fe0e25010783bcab57a67e41";

// What to do after one read of the round. A liquidation is counted from Liquidate logs, not from a phase change: a
// worker can liquidate before the sender's own re-read, and a phase can change without any liquidation.
// - wait: the position is liquidatable and left for the worker.
// - pause: the owner or the executor holds less than minEth; nothing is sent until they are funded.
// - round: re-peg if needed, then open or resume the next round.
export function cycleDecision({ phase, balances, minEth }) {
  if (phase === "waiting") return { action: "wait" };
  const low = Object.entries(balances).filter(([, wei]) => wei < minEth).map(([role]) => role);
  if (low.length) return { action: "pause", low };
  return { action: "round" };
}

// Liquidate logs for this market and borrower that have not been counted yet, one per transaction.
export function newLiquidations({ logs, marketId, borrower, seen }) {
  const borrowerTopic = `0x${borrower.toLowerCase().slice(2).padStart(64, "0")}`;
  const fresh = [];
  for (const log of logs) {
    const [topic, market, , who] = log.topics ?? [];
    const hash = log.transactionHash?.toLowerCase();
    if (topic !== liquidateTopic || market?.toLowerCase() !== marketId.toLowerCase() || who?.toLowerCase() !== borrowerTopic) continue;
    if (!hash || seen.has(hash) || fresh.includes(hash)) continue;
    fresh.push(hash);
  }
  return fresh;
}

// The cap for the next re-peg call: once a re-peg has started and not reached its target, keep re-pegging down to the
// target on later calls instead of accepting any gap under the original cap.
export function repegCap({ capBps, targetGapBps, unfinished }) {
  return unfinished ? targetGapBps + 1n : capBps;
}
