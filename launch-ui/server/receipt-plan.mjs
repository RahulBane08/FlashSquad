import { decodeFunctionData, parseAbi } from "viem";

// Selectors and tuples from BasicAccount and ModularLiquidationExecutor.
const accountAbi = parseAbi([
  "function requestAndApproveExecution(((uint256 txId,uint256 releaseTime,uint8 status,(address requester,address target,uint256 value,uint256 gasLimit,bytes32 operationType,bytes4 executionSelector,bytes executionParams) params,bytes32 message,bytes32 resultHash,(address recipient,uint256 nativeTokenAmount,address erc20TokenAddress,uint256 erc20TokenAmount) payment) txRecord,(uint256 chainId,uint256 nonce,address handlerContract,bytes4 handlerSelector,uint8 action,uint256 deadline,uint256 maxGasPrice,address signer) params,bytes32 message,bytes signature,bytes data) metaTx)",
]);
const routeStep = "((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) pool,bool zeroForOne,uint256 amountIn,uint256 minOut,uint160 priceLimit)";
const planAbi = parseAbi([
  `function executePlan((bytes32 strategyId,uint64 version,address borrower,uint256 liquidationAmount,uint256 minCollateral,uint256 principal,uint256 costReserve,uint256 minNetSurplus,uint256 deadline,${routeStep}[] steps,bool sniperWon) plan)`,
]);

export function readApprovedPlan({ transaction, executor, governedAccount, risk, payout }) {
  if (!transaction?.to || transaction.to.toLowerCase() !== governedAccount.toLowerCase()) return null;
  try {
    const { args: [meta] } = decodeFunctionData({ abi: accountAbi, data: transaction.input });
    const { target, requester, executionSelector, executionParams } = meta.txRecord.params;
    if (target.toLowerCase() !== executor || requester.toLowerCase() !== risk.toLowerCase()) return null;
    const { args: [plan] } = decodeFunctionData({ abi: planAbi, data: executionSelector + executionParams.slice(2) });
    if (plan.strategyId !== payout.strategyId || plan.borrower.toLowerCase() !== payout.borrower.toLowerCase() ||
        plan.version !== payout.version || plan.principal !== payout.principal || plan.costReserve !== payout.costReserve) return null;
    return { steps: plan.steps.length, minimum: String(plan.minNetSurplus), sniperWon: plan.sniperWon };
  } catch {
    return null;
  }
}
