// Agent hints are bound to the market snapshot they were computed on. A hint from another chain, strategy,
// strategy version, or a snapshot more than a few blocks old is dropped before it reaches simulation.
export const hintMaxAgeBlocks = 5n;

export function hintBinding({ chainId, strategyId, version, block }) {
  if (!Number.isSafeInteger(chainId) || typeof strategyId !== "string" || typeof version !== "bigint"
    || typeof block?.number !== "bigint") return null;
  return { chainId, strategyId: strategyId.toLowerCase(), version, blockNumber: block.number };
}

export function hintIsFresh(hint, current, maxAge = hintMaxAgeBlocks) {
  const bound = hint?.binding;
  if (!bound || !current) return false;
  return bound.chainId === current.chainId
    && typeof bound.strategyId === "string" && bound.strategyId.toLowerCase() === current.strategyId
    && bound.version === current.version
    && typeof bound.blockNumber === "bigint" && bound.blockNumber <= current.blockNumber
    && current.blockNumber - bound.blockNumber <= maxAge;
}

// One liquidatable position, whichever agent or strategy found it: lender + market + borrower + position state.
export function opportunityKey({ lender, market, borrower, state }) {
  const parts = [lender, market, borrower, state];
  if (!parts.every((part) => typeof part === "string" && part.length > 0)) throw new TypeError("Incomplete opportunity key");
  return parts.map((part) => part.toLowerCase()).join("|");
}
