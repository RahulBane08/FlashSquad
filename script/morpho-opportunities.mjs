import assert from "node:assert/strict";
import { ContractFunctionRevertedError, getAddress, isAddressEqual, parseAbi } from "viem";
import { compareLiquidation, simulateLiquidation } from "./liquidation-scout.mjs";

const executorAbi = parseAbi([
  "function lender() view returns (address)",
  "function governedAccount() view returns (address)",
  "function marketId() view returns (bytes32)",
]);

function amount(policy, name) {
  const value = policy[name];
  assert.ok(typeof value === "string" && /^\d{1,36}$/.test(value), `Invalid ${name} in quote policy`);
  return BigInt(value);
}

export async function quoteMorphoOpportunities({ client, morpho, marketId, positions, block, policy }) {
  const executor = getAddress(policy.executor);
  const minimumNet = amount(policy, "minimumNet");
  const arbInput = amount(policy, "arbInput");
  const baseCost = amount(policy, "baseCost");
  const combinedCost = amount(policy, "combinedCost");
  assert.ok(minimumNet > 0n && arbInput > 0n && combinedCost >= baseCost, "Invalid route cost or surplus policy");
  const read = (functionName) => client.readContract({ address: executor, abi: executorAbi, functionName, blockNumber: block.number });
  const [lender, account, executorMarket] = await Promise.all(["lender", "governedAccount", "marketId"].map(read));
  assert.ok(isAddressEqual(lender, morpho) && executorMarket.toLowerCase() === marketId.toLowerCase(),
    "Executor is configured for a different Morpho market");

  const options = [
    { arbInput: 0n, reverseCycle: false, costReserve: baseCost },
    ...[false, true].map((reverseCycle) => ({ arbInput, reverseCycle, costReserve: combinedCost })),
  ];
  const results = [];
  for (const { borrower, sizes } of positions) {
    if (!sizes) continue;
    let best;
    const trials = [];
    for (const size of sizes) {
      const { route, ...decision } = await compareLiquidation({
        client, executor, account, position: { borrower, ...size }, block,
        options, expiresIn: 120n, minimumNet, exactDebt: true,
      });
      trials.push({ ...size, ...decision });
      if (route && (!best || decision.expectedNet > best.expectedNet)) {
        best = {
          ...decision,
          trade: { ...route, minNetSurplus: decision.minimumProceeds - route.principal - route.costReserve },
        };
      }
    }
    results.push({ borrower, trials, best: best ?? null });
  }
  const canonical = await client.getBlock({ blockNumber: block.number });
  assert.equal(canonical.hash, block.hash, "Morpho snapshot changed during route simulation");
  if (!results.some(({ best }) => best)) return results;
  const reviewBlock = await client.getBlock({ blockTag: "latest" });
  for (const result of results) {
    if (!result.best) continue;
    result.review = await reviewMorphoQuote({ client, executor, account, trade: result.best.trade, block: reviewBlock });
  }
  const confirmed = await client.getBlock({ blockNumber: reviewBlock.number });
  assert.equal(confirmed.hash, reviewBlock.hash, "Morpho snapshot changed during Risk review");
  return results;
}

async function reviewMorphoQuote({ client, executor, account, trade, block }) {
  const review = { blockNumber: block.number, blockHash: block.hash };
  if (block.timestamp >= trade.deadline) return { ...review, status: "REJECTED", reason: "EXPIRED" };
  try {
    const { result } = await simulateLiquidation({ client, executor, account, trade, blockNumber: block.number });
    if (result.netSurplus < trade.minNetSurplus) return { ...review, status: "REJECTED", reason: "BELOW_FLOOR" };
    return { ...review, status: "SIMULATED", netSurplus: result.netSurplus };
  } catch (error) {
    const revert = error.walk?.((cause) => cause instanceof ContractFunctionRevertedError);
    if (!revert) throw error;
    return { ...review, status: "REJECTED", reason: revert.data?.errorName ?? "EXECUTION_REVERTED" };
  }
}
