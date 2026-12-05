import assert from "node:assert/strict";
import { ContractFunctionRevertedError, encodeAbiParameters, parseAbiItem, toFunctionSelector, isAddressEqual, keccak256, parseAbi, parseAbiParameters, zeroAddress } from "viem";
import { selectLiquidationRoute } from "./liquidation-selector.mjs";
import { routeIds } from "./scout-route-policy.mjs";
import { hintBinding, hintIsFresh } from "./agent-hints.mjs";

const pool = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const policyTuple = `(address adapter,address loan,address collateral,${pool} rebatePool,(uint16 lpBps,uint16 agentsBps,uint16 treasuryBps) split,uint64 version,bool enabled)`;
const aaveUnavailable = ["HealthFactorNotBelowThreshold", "CollateralCannotBeLiquidated",
  "SpecifiedCurrencyNotBorrowedByUser", "MustNotLeaveDust"];
export const modularAbi = parseAbi([
  `function strategy(bytes32 id) view returns (${policyTuple})`,
  "function governedAccount() view returns (address)",
  "function manager() view returns (address)",
  "function approvedPools(bytes32,bytes32) view returns (bool)",
  `function executePlan((bytes32 strategyId,uint64 version,address borrower,uint256 liquidationAmount,uint256 minCollateral,uint256 principal,uint256 costReserve,uint256 minNetSurplus,uint256 deadline,(${pool} pool,bool zeroForOne,uint256 amountIn,uint256 minOut,uint160 priceLimit)[] steps) plan) returns ((uint256 collateral,uint256 debt,uint256 netSurplus,uint256 donation))`,
  "error StalePolicy(uint64 planned,uint64 current)",
  "error InvalidPlan()",
  "error InvalidFill()",
  "error BelowMinimumSurplus()",
  "error ResidualBalance(address token)",
  ...aaveUnavailable.map((name) => `error ${name}()`),
]);
// An executor that pays the Sniper on-chain takes the same plan plus a sniperWon flag.
export const sniperPlanAbi = [...modularAbi.filter((item) => item.name !== "executePlan"),
  parseAbiItem(`function executePlan((bytes32 strategyId,uint64 version,address borrower,uint256 liquidationAmount,uint256 minCollateral,uint256 principal,uint256 costReserve,uint256 minNetSurplus,uint256 deadline,(${pool} pool,bool zeroForOne,uint256 amountIn,uint256 minOut,uint160 priceLimit)[] steps,bool sniperWon) plan) returns ((uint256 collateral,uint256 debt,uint256 netSurplus,uint256 donation))`),
  parseAbiItem("function sniper() view returns (address)")];

// The Sniper address an executor pays on-chain, or null for an executor without one. The type is read from the deployed
// code: only code that dispatches sniper() (PUSH4 of its selector) is asked for it. A failed read is thrown, never taken for
// an older executor, because some RPC errors reach viem as reverts.
const sniperDispatch = `63${toFunctionSelector("sniper()").slice(2)}`;
export async function executorSniper(client, executor, blockNumber) {
  const code = await client.getCode({ address: executor, blockNumber });
  assert.ok(code && code !== "0x", `No contract at executor ${executor}`);
  if (!code.toLowerCase().includes(sniperDispatch)) return null;
  return client.readContract({ address: executor, abi: sniperPlanAbi, functionName: "sniper", blockNumber });
}

const adapterAbi = parseAbi(["function lender() view returns (address)", "function marketId() view returns (bytes32)",
  "function pool() view returns (address)"]);
const vaultAbi = parseAbi([
  "function asset() view returns (address)",
  "function previewRedeem(uint256 shares) view returns (uint256)",
]);
const managerAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);
const keyTypes = parseAbiParameters("address,address,uint24,int24,address");
const poolSlot = parseAbiParameters("bytes32,uint256");

const idOf = (key) => keccak256(encodeAbiParameters(keyTypes, [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
const revertName = (error) => error.walk?.((cause) => cause instanceof ContractFunctionRevertedError)?.data?.errorName;

export async function loadModularMarket({ chainId, client, executor, strategyId, morpho, marketId, aave, salePool, alternativePool, block, marketCollateral }) {
  const read = (functionName, args) => client.readContract({
    address: executor, abi: modularAbi, functionName, args, blockNumber: block.number,
  });
  const [strategy, account, manager, sniper] = await Promise.all([read("strategy", [strategyId]), read("governedAccount"), read("manager"),
    executorSniper(client, executor, block.number)]);
  assert.ok(strategy.enabled, "Strategy is disabled");
  const adapter = (functionName) => client.readContract({
    address: strategy.adapter, abi: adapterAbi, functionName, blockNumber: block.number,
  });
  const keys = [salePool, alternativePool];
  for (const key of keys) {
    assert.ok(isAddressEqual(key.hooks, zeroAddress), "Scout requires hookless pools");
    assert.ok([key.currency0, key.currency1].some((token) => isAddressEqual(token, strategy.loan))
      && [key.currency0, key.currency1].some((token) => isAddressEqual(token, strategy.collateral)),
    "Scout pools must match the strategy token pair");
  }
  const ids = keys.map(idOf);
  assert.notEqual(ids[0], ids[1], "Scout requires distinct pools");
  const [approved, bindings] = await Promise.all([
    Promise.all(ids.map((id) => read("approvedPools", [strategyId, id]))),
    Promise.all((aave ? ["pool"] : ["lender", "marketId"]).map(adapter)),
  ]);
  assert.ok(approved.every(Boolean), "Scout pool is outside the strategy");
  const context = { chainId, client, executor, account, manager, strategyId, version: strategy.version, keys, ids, block,
    sniper, abi: sniper ? sniperPlanAbi : modularAbi,
    loanFirst: isAddressEqual(salePool.currency0, strategy.loan) };
  if (aave) {
    assert.ok(isAddressEqual(strategy.loan, aave.loan) && isAddressEqual(strategy.collateral, aave.collateral)
      && isAddressEqual(bindings[0], aave.pool), "Strategy targets another Aave reserve pair or pool");
    return { ...context, aave: true };
  }
  const [lender, market] = bindings;
  assert.ok(isAddressEqual(lender, morpho) && market.toLowerCase() === marketId.toLowerCase(), "Strategy targets another Morpho market");
  const vault = marketCollateral && !isAddressEqual(marketCollateral, strategy.collateral) ? marketCollateral : null;
  if (vault) {
    const asset = await client.readContract({ address: vault, abi: vaultAbi, functionName: "asset", blockNumber: block.number });
    assert.ok(isAddressEqual(asset, strategy.collateral), "Vault underlying differs from the strategy collateral");
  }
  return { ...context, vault };
}

export function simulateModularPlan({ client, executor, account, abi = modularAbi }, plan, blockNumber) {
  return client.simulateContract({
    address: executor, account, abi, functionName: "executePlan", args: [plan], blockNumber,
  });
}

// Every approved route is always simulated. Agent hints are extra candidates, never a filter.
export const hintSimulationBudget = 2;
export const hintArbInputMultiple = 4n;

// The pool gap at the quote block: how much more collateral costs in the alternative pool than in the sale pool.
export async function readPoolSignal(context) {
  const { client, manager, ids, keys, block, loanFirst } = context;
  // v4-core StateLibrary maps the pool state at keccak256(abi.encode(poolId, uint256(6))).
  const prices = await Promise.all(ids.map(async (id) => {
    const slot = keccak256(encodeAbiParameters(poolSlot, [id, 6n]));
    const data = await client.readContract({
      address: manager, abi: managerAbi, functionName: "extsload", args: [slot], blockNumber: block.number,
    });
    const sqrt = BigInt(data) & ((1n << 160n) - 1n);
    return sqrt * sqrt;
  }));
  const [sale, alternative] = loanFirst ? prices.slice().reverse() : prices;
  if (sale === 0n || alternative === 0n) return null;
  return { binding: hintBinding(context), premiumBps: (alternative - sale) * 10_000n / sale,
    saleFeePips: keys?.[0]?.fee, alternativeFeePips: keys?.[1]?.fee };
}

export async function selectModularSearch(context, chooseRoute) {
  const defaults = { source: "rules", routes: routeIds, hints: [] };
  if (!chooseRoute) return defaults;
  const signal = await readPoolSignal(context);
  if (!signal) return defaults;
  const { premiumBps } = signal;
  const choice = await chooseRoute({ alternativeCollateralPremiumBps: premiumBps.toString() });
  if (!routeIds.includes(choice?.routeId)) return defaults;
  const { binding } = signal;
  return { source: "workers-ai", ...choice, premiumBps, routes: routeIds,
    hints: binding ? [{ agent: "sniper", binding, routeId: choice.routeId }] : [] };
}

export async function quoteModularSize(context, { borrower, seizedAssets, principal }, costs, search) {
  const { keys: [sale, alternative], loanFirst, strategyId, version, block } = context;
  const minCollateral = context.vault ? await context.client.readContract({
    address: context.vault, abi: vaultAbi, functionName: "previewRedeem", args: [seizedAssets], blockNumber: block.number,
  }) : context.aave ? 1n : seizedAssets;
  if (minCollateral === 0n) return { mode: "SKIP", reason: "NO_REDEEMABLE_COLLATERAL" };
  const flashAmount = principal + (principal * (costs.loanBufferBps ?? 0n) + 9_999n) / 10_000n;
  const step = (pool, zeroForOne, amountIn) => ({ pool, zeroForOne, amountIn, minOut: 1n, priceLimit: 0n });
  const candidates = routeIds.map((routeId) => ({ routeId, arbInput: routeId === "direct" ? 0n : costs.arbInput, agent: "baseline" }));
  const seen = new Set(candidates.map(({ routeId, arbInput }) => `${routeId}:${arbInput}`));
  let budget = hintSimulationBudget;
  const current = hintBinding(context);
  for (const hint of search.hints ?? []) {
    if (!hintIsFresh(hint, current) || !routeIds.includes(hint.routeId)) continue;
    const arbInput = hint.routeId === "direct" ? 0n : hint.arbInput ?? costs.arbInput;
    if (typeof arbInput !== "bigint" || arbInput > costs.arbInput * hintArbInputMultiple
      || (hint.routeId !== "direct" && arbInput <= 0n)) continue;
    const key = `${hint.routeId}:${arbInput}`;
    if (seen.has(key) || budget === 0) continue;
    seen.add(key);
    budget--;
    candidates.push({ routeId: hint.routeId, arbInput, agent: typeof hint.agent === "string" ? hint.agent : "agent" });
  }
  const routes = candidates.map(({ routeId: id, arbInput }) => {
    const direct = id === "direct";
    const buy = id === "sale-first" ? sale : alternative;
    const sell = id === "sale-first" ? alternative : sale;
    return {
      strategyId, version, borrower, liquidationAmount: context.aave ? flashAmount : seizedAssets, minCollateral,
      principal: flashAmount,
      costReserve: direct ? costs.baseCost : costs.combinedCost, minNetSurplus: 1n,
      deadline: block.timestamp + costs.deadlineSeconds,
      steps: [step(sale, !loanFirst, 0n), ...(!direct ? [step(buy, loanFirst, arbInput), step(sell, !loanFirst, 0n)] : [])],
      sniperWon: false, // Set by the worker for the winning route; it moves a share, never the surplus.
    };
  });
  const quotes = await Promise.all(routes.map(async (route, index) => {
    try {
      const { result } = await simulateModularPlan(context, route, block.number);
      if (context.aave) {
        assert.ok(result.debt > 0n && result.debt <= flashAmount && result.collateral > 0n && result.collateral <= seizedAssets,
          "Aave settlement is outside the discovered reserve balances");
      } else {
        assert.equal(result.debt, principal, "Modular repayment differs from the same-block Morpho estimate");
      }
      return { route: { ...route, minCollateral: context.aave ? result.collateral : route.minCollateral },
        debt: result.debt, cost: route.costReserve, state: block.hash,
        proceeds: result.netSurplus + result.debt + route.costReserve };
    } catch (error) {
      // A hint only ever adds a candidate, so its failure drops that candidate and leaves the baseline quote.
      if (index >= routeIds.length) return null;
      const name = revertName(error);
      if (["BelowMinimumSurplus", "InvalidFill"].includes(name) || (context.aave && aaveUnavailable.includes(name))) return null;
      throw error;
    }
  }));
  const { route, ...decision } = selectLiquidationRoute(quotes[0], quotes.slice(1), costs.minimumNet);
  if (!route) return decision;
  const index = quotes.findIndex((quote) => quote?.route === route);
  const selected = quotes[index];
  return { ...decision, agent: candidates[index].agent, expectedDebt: selected.debt,
    trade: { ...route, minNetSurplus: decision.minimumProceeds - selected.debt - route.costReserve } };
}

export async function reviewModularPlan(context, trade) {
  const { client } = context;
  const scoutBlock = await client.getBlock({ blockNumber: context.block.number });
  assert.equal(scoutBlock.hash, context.block.hash, "Scout snapshot changed");
  const block = await client.getBlock({ blockTag: "latest" });
  const state = { blockNumber: block.number, blockHash: block.hash };
  if (block.timestamp >= trade.deadline) return { ...state, status: "REJECTED", reason: "EXPIRED" };
  try {
    const { result } = await simulateModularPlan(context, trade, block.number);
    const pinned = await client.getBlock({ blockNumber: block.number });
    assert.equal(pinned.hash, block.hash, "Risk snapshot changed");
    assert.ok(result.netSurplus >= trade.minNetSurplus, "Simulation did not meet the signed surplus floor");
    return { ...state, status: "SIMULATED", netSurplus: result.netSurplus };
  } catch (error) {
    const name = revertName(error);
    if (!name) throw error;
    return { ...state, status: "REJECTED", reason: name };
  }
}
