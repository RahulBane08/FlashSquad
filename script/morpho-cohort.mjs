import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { createPublicClient, encodeAbiParameters, getAddress, http, keccak256, parseAbi, parseAbiItem,
  parseAbiParameters, ContractFunctionRevertedError, zeroAddress } from "viem";
import { base } from "viem/chains";
import { scanMorphoMarket } from "./morpho-scout.mjs";
import { baseNetworkFee } from "./base-network-fee.mjs";
import { firstBlockAtOrAfter, gasInUsdc } from "./replay-policy.mjs";

const morpho = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const weth = "0x4200000000000000000000000000000000000006";
const quoter = "0xe1a6c5803e3c44368b171bd680c7d32dfc92ca47";
const stateView = "0xa3c0c9b65bad0b08107aa264b0f3db444b867a71";
const liquidate = parseAbiItem("event Liquidate(bytes32 indexed id,address indexed caller,address indexed borrower,uint256 repaidAssets,uint256 repaidShares,uint256 seizedAssets,uint256 badDebtAssets,uint256 badDebtShares)");
const marketAbi = parseAbi(["function idToMarketParams(bytes32) view returns (address loanToken,address collateralToken,address oracle,address irm,uint256 lltv)"]);
const fxAbi = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)"]);
const quoteAbi = parseAbi([
  "struct PathKey { address intermediateCurrency; uint24 fee; int24 tickSpacing; address hooks; bytes hookData; }",
  "struct Params { address exactCurrency; PathKey[] path; uint128 exactAmount; }",
  "function quoteExactInput(Params params) returns (uint256,uint256)",
]);
const fxPool = keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"),
  [zeroAddress, usdc, 500, 10, zeroAddress]));
const defaultStart = "65980000";
const defaultEnd = "66079999";
const cost = { governedGas: 1_650_000n, failedGas: 850_000n, inference: 5_000n, rpc: 5_000n, reviewDelaySeconds: 8n };

export function selectCohort(logs, loanMarkets, limit = 20) {
  const countByHash = new Map();
  for (const { transactionHash } of logs) countByHash.set(transactionHash, (countByHash.get(transactionHash) ?? 0) + 1);
  return logs.filter(({ transactionHash, args }) => countByHash.get(transactionHash) === 1 && loanMarkets.has(args.id)
    && args.badDebtAssets === 0n && args.seizedAssets > 0n && args.repaidAssets >= 100_000_000n && args.repaidAssets <= 100_000_000_000n)
    .sort((a, b) => a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex)
    .slice(0, limit);
}

async function quoteRoutes(client, input, size, blockNumber) {
  const hop = (address, fee, spacing) => ({ intermediateCurrency: address, fee, tickSpacing: spacing, hooks: zeroAddress, hookData: "0x" });
  const routes = [
    ["direct-5bp", [hop(usdc, 500, 10)]],
    ["direct-30bp", [hop(usdc, 3000, 60)]],
    ...(input.toLowerCase() === weth ? [] : [["via-WETH", [hop(weth, 3000, 60), hop(usdc, 500, 10)]]]),
  ];
  return Promise.all(routes.map(async ([name, path]) => {
    try {
      const { result } = await client.simulateContract({ address: quoter, abi: quoteAbi, functionName: "quoteExactInput",
        args: [{ exactCurrency: input, path, exactAmount: size }], blockNumber });
      return { name, output: result[0] };
    } catch (error) {
      const revert = error.walk?.((cause) => cause instanceof ContractFunctionRevertedError);
      if (!revert) throw error;
      return { name, unavailable: revert.data?.errorName ?? "QUOTE_REVERTED" };
    }
  }));
}

async function checkOpportunityAt(client, block, parent, selection, best, network) {
  const { args } = selection;
  const scan = await scanMorphoMarket({ client, morpho, marketId: args.id, fromBlock: block.number, block,
    anchors: new Map([[args.borrower, selection.transactionHash]]) });
  const [position] = scan.positions;
  const state = { block: block.number, secondsFromParent: block.timestamp - parent.timestamp };
  if (!position?.liquidatable) return { ...state, status: "INELIGIBLE" };
  if (position.collateral < args.seizedAssets) return { ...state, status: "SIZE_UNAVAILABLE" };
  const quote = (await quoteRoutes(client, scan.collateralToken, args.seizedAssets, block.number)).find(({ name }) => name === best.name);
  if (quote?.output === undefined) return { ...state, status: "NO_QUOTE" };
  const net = quote.output - args.repaidAssets - network - cost.inference - cost.rpc;
  return { ...state, status: net > 0n ? "POSITIVE_QUOTE" : "BELOW_COST", net };
}

async function reviewWindow(client, parent, finalized, selection, best, network) {
  const getBlock = (number) => client.getBlock({ blockNumber: number });
  const timestamp = async (number) => (await getBlock(number)).timestamp;
  const upper = parent.number + 100n < finalized ? parent.number + 100n : finalized;
  const [earlier, later] = await Promise.all([
    firstBlockAtOrAfter(timestamp, parent.number > 100n ? parent.number - 100n : 0n, parent.number,
      parent.timestamp - cost.reviewDelaySeconds),
    firstBlockAtOrAfter(timestamp, parent.number + 1n, upper, parent.timestamp + cost.reviewDelaySeconds),
  ]);
  const [before, after] = await Promise.all([earlier, later].map(async (number) => number === null
    ? { status: "MISSING_BLOCK" } : checkOpportunityAt(client, await getBlock(number), parent, selection, best, network)));
  return { before, after };
}

async function main() {
  const [startArg = defaultStart, endArg = defaultEnd] = process.argv.slice(2);
  assert.ok(process.argv.length <= 4 && [startArg, endArg].every((value) => /^\d{1,12}$/.test(value)),
    "Use optional decimal start and end blocks");
  const cohortStart = BigInt(startArg);
  const cohortEnd = BigInt(endArg);
  assert.ok(cohortStart > 0n && cohortEnd >= cohortStart && cohortEnd - cohortStart < 100_000n,
    "Use a nonempty window of at most 100,000 blocks");
  const client = createPublicClient({ chain: base, transport: http(process.env.BASE_REPLAY_RPC_URL ?? "https://base-rpc.publicnode.com") });
  assert.equal(await client.getChainId(), base.id, "Use a Base archive RPC for the historical cohort");
  const finalized = (await client.getBlock({ blockTag: "finalized" })).number;
  assert.ok(finalized >= cohortEnd, "Cohort end is ahead of the finalized block");
  const logs = [];
  for (let start = cohortStart; start <= cohortEnd; start += 2_000n) {
    const end = start + 1_999n;
    logs.push(...await client.getLogs({ address: morpho, event: liquidate, fromBlock: start,
      toBlock: end < cohortEnd ? end : cohortEnd, strict: true }));
  }
  const ids = [...new Set(logs.map((log) => log.args.id))];
  const marketLoans = await Promise.all(ids.map((id) => client.readContract({ address: morpho, abi: marketAbi,
    functionName: "idToMarketParams", args: [id], blockNumber: cohortEnd }).then(([loan]) => getAddress(loan))));
  const markets = new Set(ids.filter((_, index) => marketLoans[index] === usdc));
  const selected = selectCohort(logs, markets);
  const rows = [];
  for (const event of selected) {
    const { id, borrower, repaidAssets, seizedAssets } = event.args;
    const parent = await client.getBlock({ blockNumber: event.blockNumber - 1n });
    const verified = await scanMorphoMarket({ client, morpho, marketId: id, fromBlock: parent.number, block: parent,
      anchors: new Map([[borrower, event.transactionHash]]) });
    const borrowerState = verified.positions[0];
    const basic = { hash: event.transactionHash, marketId: id, borrower, block: event.blockNumber, parentBlock: parent.number,
      loan: usdc, collateral: verified.collateralToken, debt: repaidAssets, observedSeized: seizedAssets };
    if (!borrowerState?.liquidatable || borrowerState.collateral < seizedAssets) {
      rows.push({ ...basic, status: borrowerState?.liquidatable ? "SIZE_UNAVAILABLE" : "INELIGIBLE_AT_PARENT" });
      continue;
    }
    const [receipt, exits, [price]] = await Promise.all([
      client.getTransactionReceipt({ hash: event.transactionHash }),
      quoteRoutes(client, verified.collateralToken, seizedAssets, parent.number),
      client.readContract({ address: stateView, abi: fxAbi, functionName: "getSlot0", args: [fxPool], blockNumber: parent.number }),
    ]);
    assert.ok(price > 0n && receipt.status === "success" && receipt.blockNumber === event.blockNumber, "Historical evidence changed");
    const [actual, modeledReceipt, failedReceipt] = await Promise.all([
      baseNetworkFee(client, receipt), baseNetworkFee(client, { ...receipt, gasUsed: cost.governedGas }),
      baseNetworkFee(client, { ...receipt, gasUsed: cost.failedGas }),
    ]);
    const network = gasInUsdc(0n, 0n, price, modeledReceipt.totalWei);
    const failedAttemptCost = gasInUsdc(0n, 0n, price, failedReceipt.totalWei) + cost.inference + cost.rpc;
    const ranked = exits.filter(({ output }) => output !== undefined).map((exit) => ({ ...exit,
      net: exit.output - repaidAssets - network - cost.inference - cost.rpc }));
    const best = ranked.reduce((winner, quote) => !winner || quote.net > winner.net ? quote : winner, null);
    const recheck = best?.net > 0n ? await reviewWindow(client, parent, finalized, event, best, network) : undefined;
    rows.push({ ...basic, status: !best ? "NO_QUOTE" : best.net > 0n ? "POSITIVE_QUOTE" : "BELOW_COST",
      observedFeesWei: actual.totalWei, modeledNetwork: network, failedAttemptCost, exits, recheck,
      best: best && { ...best, netAfterOneFailedAttempt: best.net - failedAttemptCost } });
  }
  const counts = Object.fromEntries(["INELIGIBLE_AT_PARENT", "SIZE_UNAVAILABLE", "NO_QUOTE", "BELOW_COST", "POSITIVE_QUOTE"]
    .map((status) => [status, rows.filter((row) => row.status === status).length]));
  console.log(JSON.stringify({ chainId: base.id, start: cohortStart, end: cohortEnd, liquidationEvents: logs.length,
    unit: "USDC micros", cost, networkModel: "Original effective gas price and L1 posting fee; operator fee at modeled gas usage",
    counts, rows }, (_, value) => typeof value === "bigint" ? String(value) : value, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
