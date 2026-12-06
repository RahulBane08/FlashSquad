import { formatUnits } from "viem";
import { agentList, displayToken, executor } from "./base-source.mjs";
import { notableSettlements } from "./notable.mjs";
import { preferenceView } from "./payment-preference.mjs";

const chain = "Base Sepolia";
const format = (value, token) => formatUnits(BigInt(value), token.decimals);
const recentLimit = 40;

const routeReasons = {
  direct: "The worker selected the liquidation alone: no arbitrage leg beat it after costs.",
  "sale-first": "The worker added an arbitrage leg that buys in the sale pool and sells in the alternative pool.",
  "alternative-first": "The worker added an arbitrage leg that buys in the alternative pool and sells in the sale pool.",
};
const inferenceSuggestions = {
  sniper: ["Sniper inference kept the selected route.", "Sniper inference changed the selected route."],
  scout: ["The Scout proposal kept the selected route.", "The Scout proposal changed the selected route."],
  rules: ["The routing rules kept the selected route.", "The routing rules changed the selected route."],
};

const ensApp = "https://sepolia.app.ens.domains";
const brief = (value, token) => Number(formatUnits(BigInt(value), token.decimals)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const shortAddress = (value) => `${value.slice(0, 6)}…${value.slice(-4)}`;
const poolLabel = (protocol, market, fee) => `${protocol} · ${market} ${fee == null ? "" : `${Number(fee) / 10_000}%`}`.trim();

function captureView(record, workerCapture) {
  const { amounts, loan, collateral, id, protocol, timestamp, winner, block, hash } = record;
  const token = displayToken(loan);
  const collateralToken = displayToken(collateral);
  const market = `${collateralToken}/${token}`;
  const steps = record.plan?.steps ?? record.swaps;
  const route = steps === 1 ? "liquidation_only" : steps > 1 ? "combined" : null;
  const routeDescription = record.plan ? `The Risk-approved plan contained ${steps} Uniswap v4 swap ${steps === 1 ? "leg" : "legs"}.`
    : route === "combined" ? "The receipt contains multiple executor swaps in Uniswap v4."
    : route === "liquidation_only" ? "The receipt contains one executor swap in Uniswap v4." : "The route breakdown is unavailable.";
  const split = [
    ["lp", amounts.donation], [winner, amounts.eachAgent], ["risk", amounts.eachAgent],
    ["executor", amounts.eachAgent], ["treasury", amounts.treasuryPayout],
  ].filter(([, amount]) => BigInt(amount) > 0n)
    .map(([recipient, amount]) => ({ recipient, token, amount: format(amount, loan) }));
  const proof = record.proof;
  const amount = (value, side) => ({ amount: format(value, side === "loan" ? loan : collateral), token: side === "loan" ? token : collateralToken });
  const governance = record.governance;
  const timeline = [
    { agent: "scout", kind: "found", message: `Borrower ${shortAddress(record.borrower)} on ${protocol} ${market} was liquidatable.` },
    ...(governance ? [{ agent: "risk", kind: "signed", message: `Risk ${shortAddress(governance.risk)} signed the plan (${steps} swap ${steps === 1 ? "leg" : "legs"}, min surplus ${brief(record.plan.minimum, loan)} ${token}) under policy v${record.version}.` }] : []),
    { agent: "executor", kind: "confirmed", message: `${protocol} liquidation confirmed at block ${block}.` },
    ...(winner === "sniper" ? [{ agent: "sniper", kind: "paid", message: "The executor paid the Sniper share on-chain." }] : []),
    { agent: "split", kind: "payout", message: `${brief(amounts.donation, loan)} ${token} rebated to active LPs.` },
  ].map((entry) => ({ ...entry, ts: timestamp, source: "onchain", capture_id: id }));
  const view = {
    id, source: "onchain", status: "confirmed", chain, protocol, market, settled_at: timestamp,
    borrower: { address: record.borrower },
    collateral: { token: collateralToken, ...(proof?.liquidation && { amount: format(proof.liquidation.seized, collateral) }) },
    ...(proof?.liquidation && { liquidation: { venue: protocol, repaid: amount(proof.liquidation.repaid, "loan"), seized: amount(proof.liquidation.seized, "collateral") } }),
    proof: {
      uniswap: proof ? {
        flash: proof.flash && { drawn: amount(proof.flash.drawn, "loan"), repaid: amount(proof.flash.repaid, "loan") },
        legs: proof.legs.map((leg) => ({ pool: leg.pool, fee: leg.fee, pool_label: poolLabel(protocol, market, leg.fee),
          paid: amount(leg.paid.amount, leg.paid.side), received: amount(leg.received.amount, leg.received.side) })),
        donation: record.pool ? { pool: record.pool, pool_label: poolLabel(protocol, market, record.rebateFee), ...amount(amounts.donation, "loan") } : null,
      } : null,
      particlecs: governance ? { governed_account: governance.account, risk_signer: governance.risk, broadcaster: governance.broadcaster,
        policy_version: record.version, min_surplus: { amount: format(record.plan.minimum, loan), token }, steps } : null,
      ens: {
        names: Object.fromEntries(agentList.map((agent) => [agent.id, agent.ens])),
        record: record.ens ? { name: record.ens.name, key: record.ens.key, value: record.ens.value } : null,
        url: `${ensApp}/${record.ens?.name ?? "scout.flashsquad.eth"}?tab=records`,
      },
    },
    debt: { amount: format(amounts.debt, loan), token },
    selected_route: route,
    selection_reason: routeDescription,
    routes: {},
    ...(record.pool ? { rebate_pool: record.pool } : {}),
    ...(record.plan ? { min_surplus: { amount: format(record.plan.minimum, loan), token } } : {}),
    sniper: { outcome: winner === "sniper" ? "proposed_better" : null, summary: "Inference and rejected quotes come from the worker feed, which has no record of this capture." },
    risk: { decision: "approved", reason: "The governed executor settled the approved plan." },
    executor: {
      state: "confirmed", block, tx_hash: hash,
      execution_gas_eth: formatUnits(BigInt(record.executionGasWei), 18),
      network_fee_eth: record.networkFeeWei == null ? null : formatUnits(BigInt(record.networkFeeWei), 18),
      cost_reserve: { amount: format(amounts.costReserve, loan), token },
      summary: "The transaction and payout were verified at a safe block.",
    },
    surplus: { amount: format(amounts.netSurplus, loan), token }, split, timeline,
  };
  // Quotes are base units: enrich only when the worker's decimals are the receipt token's decimals.
  if (!workerCapture || workerCapture.token.decimals !== loan.decimals) return view;

  const { healthFactorBps, baselineQuote, combinedQuote, route: workerRoute, inference, considered, proposal, reason } = workerCapture;
  const routeQuote = (quote) => ({ surplus: Number(format(quote, loan)), legs: null, gas_eth: null });
  view.borrower.health_factor = Number(healthFactorBps) / 10_000;
  view.routes = {
    liquidation_only: routeQuote(baselineQuote),
    combined: combinedQuote === null ? undefined : routeQuote(combinedQuote),
  };
  view.selected_route = workerRoute.mode === "LIQUIDATION_PLUS_ARB" ? "combined" : "liquidation_only";
  view.selection_reason = routeReasons[workerRoute.routeId];
  view.sniper = {
    outcome: inference.changedRoute ? "proposed_better" : null,
    summary: "The worker recorded the route estimates and selection.",
    inference: inference.ran ? {
      ran: true, changed_route: inference.changedRoute, model: "Llama 3.3 70B · Workers AI",
      suggestion: inferenceSuggestions[inference.source][inference.changedRoute ? 1 : 0],
    } : undefined,
    ...(considered && {
      considered: considered.map(({ route, quote, selected }) => ({ route, amount: format(quote, loan), selected })),
      proposal,
      reason,
    }),
  };
  return view;
}

export function buildDeskSnapshot(records, balances, telemetry, checkpoint, preferences = {}, holds = []) {
  const ordered = [...records].sort((a, b) => Number(b.block) - Number(a.block) || (b.transactionIndex ?? 0) - (a.transactionIndex ?? 0) || (b.logIndex ?? 0) - (a.logIndex ?? 0));
  const captures = ordered.slice(0, recentLimit)
    .map((record) => captureView(record, telemetry.captures?.[record.hash.toLowerCase()]?.capture));
  const pools = new Map();
  for (const record of ordered) {
    if (record.pool && !pools.has(record.pool)) {
      pools.set(record.pool, { id: record.pool, label: poolLabel(record.protocol, `${displayToken(record.collateral)}/${displayToken(record.loan)}`, record.rebateFee) });
    }
  }
  const poolCount = pools.size;
  const identityByToken = new Map();
  const earnings = new Map();
  let gas = 0n;
  let networkFee = 0n;
  let missingNetworkFees = 0;
  for (const record of ordered) {
    const { loan, amounts, winner } = record;
    identityByToken.set(loan.address, loan);
    const totals = earnings.get(loan.address) ?? new Map();
    for (const [role, amount] of [
      ["lp", amounts.donation], ["treasury", amounts.treasuryPayout], [winner, amounts.eachAgent],
      ["risk", amounts.eachAgent], ["executor", amounts.eachAgent],
    ]) totals.set(role, (totals.get(role) ?? 0n) + BigInt(amount));
    earnings.set(loan.address, totals);
    gas += BigInt(record.executionGasWei);
    if (record.networkFeeWei == null) missingNetworkFees++;
    else networkFee += BigInt(record.networkFeeWei);
  }
  const tokens = Object.fromEntries(identityByToken.entries());
  const counts = {};
  for (const token of Object.values(tokens)) {
    const name = displayToken(token);
    counts[name] = (counts[name] ?? 0) + 1;
  }
  const tokenLabel = (token) => {
    const name = displayToken(token);
    return counts[name] > 1 ? `${name} · ${token.address.slice(0, 8)}…${token.address.slice(-4)}` : name;
  };
  const totalsFor = (role) => Object.fromEntries([...earnings]
    .filter(([, totals]) => totals.has(role))
    .map(([address, totals]) => [tokenLabel(tokens[address]), format(totals.get(role), tokens[address])]));
  const walletBalances = (role) => Object.fromEntries(Object.entries(balances[role]?.balances ?? {})
    .filter(([address]) => tokens[address])
    .map(([address, value]) => [tokenLabel(tokens[address]), value.value]));
  const idsByHash = new Map(captures.map((capture) => [capture.executor.tx_hash, capture.id]));
  const workerActivity = telemetry.activity.map(({ transaction, ...item }) => ({
    ...item, ...(idsByHash.has(transaction) && { capture_id: idsByHash.get(transaction) }),
    ...(item.agent === "steward" && transaction && { tx_hash: transaction }),
  }));
  const activity = [...captures.flatMap((capture) => capture.timeline), ...workerActivity, ...holds]
    .sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 60);
  const agents = agentList.map((agent) => ({ ...agent, address: balances[agent.id]?.address, payment_preference: preferenceView(preferences[agent.id]) }));
  return {
    config: { chain, explorer: "https://sepolia.basescan.org", contract: { address: executor }, agents, protocol: "ParticleCS", rebate_pool_count: poolCount, rebate_pools: [...pools.values()] },
    desk: { mode: "live", latest_capture: captures[0] ?? null, last_scan: telemetry.last_scan },
    captures, activity, notable: notableSettlements(ordered, holds),
    ledger: {
      lp: { label: "Active liquidity in the configured rebate pools", rebates: totalsFor("lp"), pool_count: poolCount },
      agents: agents.map((agent) => ({ ...agent, earnings: totalsFor(agent.id),
        gas_balance_eth: balances[agent.id]?.gas_balance_eth, balances: walletBalances(agent.id) })),
      treasury: { label: "FlashSquad treasury", address: balances.treasury?.address,
        receipts: totalsFor("treasury"), balances: walletBalances("treasury"), gas_balance_eth: balances.treasury?.gas_balance_eth },
      captures_settled: ordered.length, execution_gas_spent_eth: formatUnits(gas, 18),
      network_fee_eth: missingNetworkFees ? null : formatUnits(networkFee, 18),
    },
    sources: checkpoint,
  };
}
