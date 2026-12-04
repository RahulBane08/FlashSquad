import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import {
  createPublicClient, decodeEventLog, encodeAbiParameters, http, keccak256,
  parseAbi, parseAbiItem, parseAbiParameters, toEventSelector, zeroAddress,
} from "viem";
import { base } from "viem/chains";
import { DEFAULT_SURPLUS_SPLIT, gasInUsdc, splitSurplus } from "./replay-policy.mjs";

const hash = "0xff03d41190e659fb53af49495e775f36b9187ec81443eac6b708df49747a4c3b";
const morpho = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const cbXrp = "0xcb585250f852c6c6bf90434ab21a00f02833a4af";
const weth = "0x4200000000000000000000000000000000000006";
const v3 = "0x3d4e44eb1374240ce5f1b871ab261cd16335b76a";
const v4 = "0xe1a6c5803e3c44368b171bd680c7d32dfc92ca47";
const aero = "0x1ddfec5058180c207f55bb77d95acdd0d8227868";
const stateView = "0xa3c0c9b65bad0b08107aa264b0f3db444b867a71";
const gasOracle = "0x420000000000000000000000000000000000000f";
const aeroPool = "0x81a9d6532ef93f18dfca85acf49a71d2baa5d6a1";
const marketMaker = "0x51c72848c68a965f66fa7a88855f9f7784502a7f";
const blend = "0xbbbbbbb520d69a9775e85b458c58c648259fad5f";
const liquidate = parseAbiItem("event Liquidate(bytes32 indexed id,address indexed caller,address indexed borrower,uint256 repaidAssets,uint256 repaidShares,uint256 seizedAssets,uint256 badDebtAssets,uint256 badDebtShares)");
const flashLoan = parseAbiItem("event FlashLoan(address indexed caller,address indexed token,uint256 assets)");
const transfer = parseAbiItem("event Transfer(address indexed from,address indexed to,uint256 value)");
const withdrawal = parseAbiItem("event Withdrawal(address indexed src,uint256 wad)");
const readerAbi = parseAbi([
  "function idToMarketParams(bytes32) view returns (address loanToken,address collateralToken,address oracle,address irm,uint256 lltv)",
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)",
  "function getOperatorFee(uint256 gasUsed) view returns (uint256)",
]);
const v3Abi = parseAbi([
  "struct Params { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }",
  "function quoteExactInputSingle(Params params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
const v4Abi = parseAbi([
  "struct PathKey { address intermediateCurrency; uint24 fee; int24 tickSpacing; address hooks; bytes hookData; }",
  "struct Params { address exactCurrency; PathKey[] path; uint128 exactAmount; }",
  "function quoteExactInput(Params params) returns (uint256 amountOut,uint256 gasEstimate)",
]);
const aeroAbi = parseAbi([
  "function quoteExactInputSingleV3(address pool,address tokenIn,uint256 amountIn,uint160 sqrtPriceLimitX96) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed)",
]);

export function allocateSurplus(output, debt, networkCost, inferenceCost, lpBps, agentsBps) {
  const gross = output - debt;
  const distributable = gross - networkCost - inferenceCost;
  const available = distributable > 0n ? distributable : 0n;
  if (agentsBps !== undefined) {
    const { lpRebate, agents, treasury } = splitSurplus(available, lpBps, agentsBps);
    return { gross, distributable, lpRebate, eachAgent: agents / 3n, treasury };
  }
  const lpRebate = available * lpBps / 10_000n;
  const remaining = available - lpRebate;
  const eachAgent = remaining / 10n;
  return { gross, distributable, lpRebate, eachAgent, treasury: remaining - 3n * eachAgent };
}

function events(receipt, address, event) {
  return receipt.logs.filter((log) => log.address.toLowerCase() === address && log.topics[0] === toEventSelector(event))
    .map((log) => decodeEventLog({ abi: [event], topics: log.topics, data: log.data }).args);
}

function reconcileReceipt(receipt) {
  assert.equal(receipt.status, "success");
  const liquidations = events(receipt, morpho, liquidate);
  assert.equal(liquidations.length, 1, "Expected one liquidation");
  const [event] = liquidations;
  assert.ok(event.repaidAssets > 0n && event.seizedAssets > 0n, "Empty liquidation");
  const caller = event.caller.toLowerCase();
  function flow(token, from, to) {
    return events(receipt, token, transfer).filter((t) => t.from.toLowerCase() === from && t.to.toLowerCase() === to)
      .reduce((amount, t) => amount + t.value, 0n);
  }
  assert.ok(receipt.logs.some((log) => log.address.toLowerCase() === blend), "Missing Bebop settlement");
  assert.equal(flow(cbXrp, morpho, caller), event.seizedAssets, "Collateral seized");
  assert.equal(flow(cbXrp, caller, marketMaker), event.seizedAssets, "Collateral sold");
  const debtOutput = flow(usdc, marketMaker, caller);
  const flashFunding = flow(usdc, morpho, caller);
  const loans = events(receipt, morpho, flashLoan);
  assert.equal(loans.length, 1, "Expected one flash loan");
  assert.equal(loans[0].caller.toLowerCase(), caller);
  assert.equal(loans[0].token.toLowerCase(), usdc);
  assert.equal(loans[0].assets, flashFunding);
  assert.equal(debtOutput, flashFunding, "Market maker USDC fill");
  assert.equal(flow(usdc, caller, morpho), flashFunding + event.repaidAssets, "Debt and flash funding repayment");
  const wethOutput = flow(weth, marketMaker, caller) - flow(weth, caller, marketMaker);
  assert.ok(wethOutput > 0n);
  assert.equal(wethOutput, events(receipt, weth, withdrawal).filter((t) => t.src.toLowerCase() === caller)
    .reduce((amount, t) => amount + t.wad, 0n), "Net WETH unwrapped");
  return { event, flashFunding, debtOutput, wethOutput };
}

const client = createPublicClient({
  chain: base,
  transport: http(process.env.BASE_REPLAY_RPC_URL ?? "https://base-rpc.publicnode.com", { retryCount: 2, timeout: 15_000 }),
});
async function benchmark() {
  assert.equal(await client.getChainId(), base.id);
  const receipt = await client.getTransactionReceipt({ hash });
  const { event, flashFunding, debtOutput, wethOutput } = reconcileReceipt(receipt);
  const blockNumber = receipt.blockNumber - 1n;
  const read = (address, functionName, args, block) =>
    client.readContract({ address, functionName, args, abi: readerAbi, blockNumber: block });
  const params = await read(morpho, "idToMarketParams", [event.id], blockNumber);
  assert.deepEqual(params.slice(0, 2).map((address) => address.toLowerCase()), [usdc, cbXrp]);
  const fxId = keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"),
    [zeroAddress, usdc, 500, 10, zeroAddress]));
  const fxAt = async (block) => (await read(stateView, "getSlot0", [fxId], block))[0];
  const [fx, fillFx, operatorFee] = await Promise.all([
    fxAt(blockNumber), fxAt(receipt.blockNumber),
    read(gasOracle, "getOperatorFee", [receipt.gasUsed], receipt.blockNumber),
  ]);
  assert.ok(fx > 0n && fillFx > 0n);
  assert.ok(receipt.l1Fee != null, "Missing Base posting fee");
  const feeWei = receipt.gasUsed * receipt.effectiveGasPrice + receipt.l1Fee + operatorFee;
  const routeCost = gasInUsdc(0n, 0n, fx, feeWei);
  const actualCost = gasInUsdc(0n, 0n, fillFx, feeWei);
  const actualWethValue = wethOutput * fillFx ** 2n / (1n << 192n);
  const actualMargin = debtOutput + actualWethValue - event.repaidAssets - actualCost;

  const amountIn = event.seizedAssets;
  const simulate = async (address, abi, functionName, args) =>
    (await client.simulateContract({ address, abi, functionName, args, blockNumber })).result[0];
  const q3 = (fee) => simulate(v3, v3Abi, "quoteExactInputSingle",
    [{ tokenIn: cbXrp, tokenOut: usdc, amountIn, fee, sqrtPriceLimitX96: 0n }]);
  const hop = (intermediateCurrency, fee, tickSpacing) => ({ intermediateCurrency, fee, tickSpacing, hooks: zeroAddress, hookData: "0x" });
  const q4 = (path) => simulate(v4, v4Abi, "quoteExactInput", [{ exactCurrency: cbXrp, path, exactAmount: amountIn }]);
  const routeQuotes = [
    ["Uniswap v3 direct 30 bp", false, q3(3000)],
    ["Uniswap v3 direct 100 bp", false, q3(10000)],
    ["Aero Slipstream direct", false, simulate(aero, aeroAbi, "quoteExactInputSingleV3", [aeroPool, cbXrp, amountIn, 0n])],
    ["Uniswap v4 direct", true, q4([hop(usdc, 3000, 60)])],
    ["Uniswap v4 via ETH", true, q4([hop(zeroAddress, 3000, 60), hop(usdc, 500, 10)])],
  ];
  const inferenceCost = 5_000n;
  const lpBps = BigInt(process.env.LIQUIDATION_LP_BPS ?? DEFAULT_SURPLUS_SPLIT.lpBps);
  const agentsBps = BigInt(process.env.LIQUIDATION_AGENTS_BPS ?? DEFAULT_SURPLUS_SPLIT.agentsBps);
  assert.ok(lpBps > 0n && lpBps < 10_000n && agentsBps >= 0n && lpBps + agentsBps <= 10_000n, "Invalid liquidation split");
  const results = await Promise.allSettled(routeQuotes.map(([, , promise]) => promise));
  const quotes = results.map((result, i) => {
    const [name, v4Exit] = routeQuotes[i];
    if (result.status === "rejected") {
      return { name, error: result.reason.shortMessage ?? result.reason.message };
    }
    const output = result.value;
    if (!v4Exit) return { name, output, gross: output - event.repaidAssets, afterNetworkCost: output - event.repaidAssets - routeCost };
    return { name, output, ...allocateSurplus(output, event.repaidAssets, routeCost, inferenceCost, lpBps, agentsBps) };
  });
  return {
    hash, liquidationBlock: receipt.blockNumber, quoteBlock: blockNumber, lltv: params[4],
    debt: event.repaidAssets, collateral: amountIn, flashFunding,
    observed: { debtOutput, wethOutput, actualWethValue, networkCost: actualCost, marginAfterNetworkCost: actualMargin },
    costProxy: { network: routeCost, inference: inferenceCost, lpBps, agentsBps },
    quotes,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  benchmark().then((report) => {
    console.log(JSON.stringify(report, (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
  }).catch((error) => {
    console.error(error.shortMessage ?? error.message);
    process.exitCode = 1;
  });
}
