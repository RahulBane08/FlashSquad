import { ContractFunctionRevertedError, parseAbi, parseEther } from "viem";
import { selectLiquidationRoute } from "./liquidation-selector.mjs";

const executorAbi = parseAbi([
  "error BelowMinimumSurplus()",
  "error ArbitrageUnprofitable()",
  "error InvalidTrade()",
  "function executeLiquidation((address borrower,uint256 seizedAssets,uint256 principal,uint256 arbInput,bool reverseCycle,uint256 costReserve,uint256 minNetSurplus,uint256 deadline) trade) returns ((uint256 collateral,uint256 debt,uint256 sale,uint256 arbGain,uint256 netSurplus,uint256 donation) result)",
]);
const fixtureOptions = [
  { arbInput: 0n, reverseCycle: false, costReserve: parseEther("10") },
  ...[false, true].map((reverseCycle) => ({
    arbInput: parseEther("100"), reverseCycle, costReserve: parseEther("12"),
  })),
];

export function simulateLiquidation({ client, executor, account, trade, blockNumber }) {
  return client.simulateContract({
    address: executor, account, abi: executorAbi, functionName: "executeLiquidation",
    args: [trade], blockNumber,
  });
}

export function compareFixtureLiquidation(parameters) {
  return compareLiquidation({ ...parameters, options: fixtureOptions, minimumNet: parseEther("10") });
}

export async function compareLiquidation({ client, executor, account, position, block, expiresIn, options, minimumNet, exactDebt }) {
  const quotes = await Promise.all(options.map(async (option) => {
    const trade = { ...position, ...option, minNetSurplus: 1n, deadline: block.timestamp + expiresIn };
    try {
      const { result } = await simulateLiquidation({ client, executor, account, trade, blockNumber: block.number });
      if (exactDebt && result.debt !== position.principal) throw new Error("Simulated Morpho debt differs from estimate");
      return { state: block.hash, route: trade, proceeds: result.sale + result.arbGain, debt: result.debt, cost: trade.costReserve };
    } catch (error) {
      const revert = error.walk?.((cause) => cause instanceof ContractFunctionRevertedError);
      const name = revert?.data?.errorName;
      if (name === "BelowMinimumSurplus" || name === "ArbitrageUnprofitable") return null;
      if (exactDebt && option.arbInput > 0n && name === "InvalidTrade") return null;
      throw error;
    }
  }));
  return selectLiquidationRoute(quotes[0], quotes.slice(1), minimumNet);
}
