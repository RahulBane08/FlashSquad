import { ContractFunctionRevertedError, parseAbi, parseEther } from "viem";
import { selectLiquidationRoute } from "./liquidation-selector.mjs";

const executorAbi = parseAbi([
  "error BelowMinimumSurplus()",
  "error ArbitrageUnprofitable()",
  "function executeLiquidation((address borrower,uint256 seizedAssets,uint256 principal,uint256 arbInput,bool reverseCycle,uint256 costReserve,uint256 minNetSurplus,uint256 deadline) trade) returns ((uint256 collateral,uint256 debt,uint256 sale,uint256 arbGain,uint256 netSurplus,uint256 donation) result)",
]);
const options = [
  { arbInput: 0n, reverseCycle: false, costReserve: parseEther("10") },
  ...[false, true].map((reverseCycle) => ({
    arbInput: parseEther("100"), reverseCycle, costReserve: parseEther("12"),
  })),
];

export async function compareFixtureLiquidation({ client, executor, account, position, block, expiresIn }) {
  const quotes = await Promise.all(options.map(async (option) => {
    const trade = { ...position, ...option, minNetSurplus: 1n, deadline: block.timestamp + expiresIn };
    try {
      const { result } = await client.simulateContract({
        address: executor, account, abi: executorAbi, functionName: "executeLiquidation",
        args: [trade], blockNumber: block.number,
      });
      return { state: block.hash, route: trade, proceeds: result.sale + result.arbGain, debt: result.debt, cost: trade.costReserve };
    } catch (error) {
      const revert = error.walk?.((cause) => cause instanceof ContractFunctionRevertedError);
      if (["BelowMinimumSurplus", "ArbitrageUnprofitable"].includes(revert?.data?.errorName)) return null;
      throw error;
    }
  }));
  return selectLiquidationRoute(quotes[0], quotes.slice(1), parseEther("10"));
}
