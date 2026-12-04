const BPS = 10_000n;
const Q192 = 1n << 192n;

export const DEFAULT_SURPLUS_SPLIT = Object.freeze({ lpBps: 7_200n, agentsBps: 1_800n, treasuryBps: 1_000n });

export function gasInUsdc(gas, weiPerGas, sqrtPrice, additionalWei = 0n) {
  return ((gas * weiPerGas + additionalWei) * sqrtPrice ** 2n + Q192 - 1n) / Q192;
}

export function splitSurplus(gross, lpBps, agentsBps, lpCostFloor = 0n) {
  const lpBase = gross > lpCostFloor ? gross - lpCostFloor : 0n;
  const lpRebate = lpBase * lpBps / BPS;
  const eachAgent = gross * agentsBps / (3n * BPS);
  return { lpRebate, agents: 3n * eachAgent, treasury: gross - lpRebate - 3n * eachAgent };
}

export async function firstBlockAtOrAfter(readTimestamp, lower, upper, target) {
  while (lower < upper) {
    const middle = (lower + upper) / 2n;
    if (await readTimestamp(middle) < target) lower = middle + 1n;
    else upper = middle;
  }
  return await readTimestamp(lower) >= target ? lower : null;
}

export function isVolatileSwap(before, after, bps) {
  const previousPrice = before ** 2n;
  const priceChange = after ** 2n - previousPrice;
  const magnitude = priceChange < 0n ? -priceChange : priceChange;
  return previousPrice > 0n && magnitude * BPS >= previousPrice * bps;
}

export async function evaluateOpportunity(candidate, requote, options) {
  const later = await requote(candidate);
  const timing = { recheckBlock: later.block, recheckDelaySeconds: later.delaySeconds };
  const retained = later.split.agents + later.split.treasury;
  if (retained <= later.gas + options.inferencePerReview) {
    return { ...candidate, ...timing, outcome: "expired", laterGross: later.gross, inference: options.inferencePerReview,
      stressFailureGas: later.failedGas };
  }
  return {
    ...candidate, ...timing, outcome: later.block === undefined ? "positive-at-next-close" : "positive-at-delayed-close",
    laterGross: later.gross,
    ...later.split, gas: later.gas, l1DataFee: later.l1DataFee, operatorFee: later.operatorFee,
    inference: options.inferencePerReview,
    deskNet: retained - later.gas - options.inferencePerReview,
  };
}
