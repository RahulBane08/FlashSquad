import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPublicClient, getAddress, http, parseAbi, parseAbiItem, zeroAddress } from "viem";
import { baseSepolia } from "viem/chains";
import { loadModularMarket, quoteModularSize, reviewModularPlan, selectModularSearch } from "./modular-scout.mjs";
import { createScoutRoutePolicy } from "./scout-route-policy.mjs";

// Official Aave V3 Base Sepolia address book.
const pool = "0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27";
const borrowEvent = parseAbiItem(
  "event Borrow(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint8 interestRateMode,uint256 borrowRate,uint16 indexed referralCode)",
);
const abi = parseAbi([
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase,uint256 totalDebtBase,uint256 availableBorrowsBase,uint256 currentLiquidationThreshold,uint256 ltv,uint256 healthFactor)",
  "function ADDRESSES_PROVIDER() view returns (address)",
]);
const addressesAbi = parseAbi(["function getPoolDataProvider() view returns (address)"]);
const dataAbi = parseAbi([
  "function getReserveTokensAddresses(address asset) view returns (address aToken,address stableDebtToken,address variableDebtToken)",
  "function getUserReserveData(address asset,address user) view returns (uint256 aTokenBalance,uint256 stableDebt,uint256 variableDebt,uint256 principalStableDebt,uint256 scaledVariableDebt,uint256 stableBorrowRate,uint256 liquidityRate,uint40 rateLastUpdated,bool collateralEnabled)",
]);

const [window = "20000", ...flags] = process.argv.slice(2);
const pairFlags = flags.filter((flag) => /^--pair=0x[0-9a-f]{40},0x[0-9a-f]{40}$/i.test(flag));
const replayFlags = flags.filter((flag) => /^--at-block=\d+$/.test(flag));
const strategyFlags = flags.filter((flag) => /^--strategy=.+$/.test(flag));
assert.ok(pairFlags.length <= 1 && replayFlags.length <= 1 && strategyFlags.length <= 1
  && flags.length === pairFlags.length + replayFlags.length + strategyFlags.length,
  "Use optional --pair=<loan>,<collateral>, --at-block=<number>, and --strategy=<config.json>");
const pair = pairFlags.length ? pairFlags[0].slice("--pair=".length).split(",").map((address) => getAddress(address)) : null;
if (pair) assert.ok(pair[0] !== pair[1] && !pair.includes(zeroAddress), "Pass two distinct reserve assets");
assert.ok(!strategyFlags.length || pair, "A strategy requires an explicit Aave reserve pair");
assert.ok(/^[1-9]\d{0,4}$/.test(window) && Number(window) <= 50_000,
  "Pass a scan window of 1–50,000 blocks");
const client = createPublicClient({
  chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com"),
});
assert.equal(await client.getChainId(), baseSepolia.id, "Aave Scout requires Base Sepolia");
const block = await client.getBlock(replayFlags.length ? { blockNumber: BigInt(replayFlags[0].slice("--at-block=".length)) }
  : { blockTag: strategyFlags.length ? "latest" : "finalized" });
const fromBlock = block.number + 1n - BigInt(window);
assert.ok(fromBlock >= 0n, "Scan window precedes genesis");
const borrowers = new Set();

for (let start = fromBlock; start <= block.number; start += 2000n) {
  const end = start + 1999n;
  const logs = await client.getLogs({
    address: pool, event: borrowEvent, ...(pair && { args: { reserve: pair[0] } }), fromBlock: start,
    toBlock: end < block.number ? end : block.number, strict: true,
  });
  for (const { args } of logs) borrowers.add(getAddress(args.onBehalfOf));
}

const accounts = [...borrowers];
let provider;
if (pair) {
  const blockNumber = block.number;
  const addresses = await client.readContract({ address: pool, abi, functionName: "ADDRESSES_PROVIDER", blockNumber });
  provider = await client.readContract({ address: addresses, abi: addressesAbi, functionName: "getPoolDataProvider", blockNumber });
  const [[loanAToken, , loanDebtToken], [collateralAToken]] = await client.multicall({
    allowFailure: false, deployless: true, blockNumber,
    contracts: pair.map((asset) => ({ address: provider, abi: dataAbi, functionName: "getReserveTokensAddresses", args: [asset] })),
  });
  assert.ok([loanAToken, loanDebtToken, collateralAToken].every((address) => address !== zeroAddress), "Unknown Aave reserve pair");
}
let positions = [];
for (let offset = 0; offset < accounts.length; offset += 20) {
  const batch = accounts.slice(offset, offset + 20);
  const results = await client.multicall({
    allowFailure: false, deployless: true, blockNumber: block.number,
    contracts: batch.map((borrower) => ({ address: pool, abi, functionName: "getUserAccountData", args: [borrower] })),
  });
  for (const [index, [collateral, debt, , , , healthFactor]] of results.entries()) {
    if (debt === 0n) continue;
    positions.push({ borrower: batch[index], collateral, debt, healthFactor, liquidatable: healthFactor < 10n ** 18n });
  }
}

if (pair) {
  const matching = [];
  for (let offset = 0; offset < positions.length; offset += 20) {
    const batch = positions.slice(offset, offset + 20);
    const balances = await client.multicall({
      allowFailure: false, deployless: true, blockNumber: block.number,
      contracts: batch.flatMap(({ borrower }) => pair.map((asset) => ({
        address: provider, abi: dataAbi, functionName: "getUserReserveData", args: [asset, borrower],
      }))),
    });
    for (const [index, position] of batch.entries()) {
      const [, stableDebt, variableDebt] = balances[2 * index];
      const [collateralInReserve, , , , , , , , collateralEnabled] = balances[2 * index + 1];
      const debtInReserve = stableDebt + variableDebt;
      if (debtInReserve > 0n && collateralInReserve > 0n && collateralEnabled) {
        matching.push({ ...position, debtInReserve, collateralInReserve });
      }
    }
  }
  positions = matching;
}
let strategyResult;
if (strategyFlags.length) {
  const policy = JSON.parse(await readFile(strategyFlags[0].slice("--strategy=".length), "utf8"));
  assert.match(policy.strategyId, /^0x[0-9a-f]{64}$/i, "Invalid strategy ID");
  const costs = Object.fromEntries(["minimumNet", "baseCost", "combinedCost", "arbInput"].map((name) => {
    const value = policy[name];
    assert.ok(typeof value === "string" && /^\d{1,36}$/.test(value), `Invalid ${name}`);
    return [name, BigInt(value)];
  }));
  assert.ok(costs.minimumNet > 0n && costs.arbInput > 0n && costs.combinedCost >= costs.baseCost, "Invalid quote policy");
  const context = await loadModularMarket({
    client, executor: getAddress(policy.executor), strategyId: policy.strategyId, aave: { pool, loan: pair[0], collateral: pair[1] },
    salePool: policy.salePool, alternativePool: policy.alternativePool, block,
  });
  const candidates = positions.filter((position) => position.liquidatable)
    .sort((a, b) => a.debtInReserve > b.debtInReserve ? -1 : a.debtInReserve < b.debtInReserve ? 1 : 0).slice(0, 8);
  strategyResult = { checkedBorrowers: candidates.length, quote: null };
  if (candidates.length) {
    const search = await selectModularSearch(context, createScoutRoutePolicy());
    let best;
    for (const { borrower, debtInReserve, collateralInReserve } of candidates) {
      const quote = await quoteModularSize(context, { borrower, principal: debtInReserve, seizedAssets: collateralInReserve },
        { ...costs, deadlineSeconds: 120n, loanBufferBps: 10n }, search);
      if (quote.trade && (!best || quote.expectedNet > best.expectedNet)) best = quote;
    }
    strategyResult = { ...strategyResult, discovery: search, quote: best ?? null };
    if (best && replayFlags.length === 0) strategyResult.review = await reviewModularPlan(context, best.trade);
  }
}
assert.equal((await client.getBlock({ blockNumber: block.number })).hash, block.hash, "Aave snapshot changed");
console.log(JSON.stringify({ chainId: baseSepolia.id, pool, fromBlock, blockNumber: block.number, blockHash: block.hash,
  ...(pair && { pair: { loan: pair[0], collateral: pair[1] }, provider }),
  ...strategyResult, discovered: accounts.length, positions }, (_, value) => typeof value === "bigint" ? String(value) : value));
