const BPS = 10_000n;
const FEE_SCALE = 1_000_000n;
const Q192 = 1n << 192n;

export function hasMarginalSpread(buySqrt, sellSqrt, buyFee, sellFee) {
  return sellSqrt ** 2n * (FEE_SCALE - BigInt(buyFee)) * (FEE_SCALE - BigInt(sellFee))
    > buySqrt ** 2n * FEE_SCALE ** 2n;
}

export function gasInUsdc(gas, weiPerGas, sqrtPrice) {
  return (gas * weiPerGas * sqrtPrice ** 2n + Q192 - 1n) / Q192;
}

export function splitSurplus(gross, lpBps, agentsBps) {
  const lpRebate = gross * lpBps / BPS;
  const eachAgent = gross * agentsBps / (3n * BPS);
  return { lpRebate, agents: 3n * eachAgent, treasury: gross - lpRebate - 3n * eachAgent };
}

export async function evaluateOpportunity(candidate, requote, options) {
  const later = await requote(candidate);
  const retained = later.split.agents + later.split.treasury;
  if (retained <= later.gas + options.inferencePerReview) {
    return { ...candidate, outcome: "expired", laterGross: later.gross, inference: options.inferencePerReview,
      stressFailureGas: later.failedGas };
  }
  return {
    ...candidate, outcome: "positive-at-next-close", laterGross: later.gross,
    ...later.split, gas: later.gas, inference: options.inferencePerReview,
    deskNet: retained - later.gas - options.inferencePerReview,
  };
}
