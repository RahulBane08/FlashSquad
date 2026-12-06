import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { readInnerOutcomes } from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, getAddress, http, parseAbiItem, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia, foundry, sepolia } from "viem/chains";
import { discoverMorphoBorrowers, scanMorphoMarket } from "./morpho-scout.mjs";
import { aaveBaseSepoliaPool, discoverAaveBorrowers, scanAaveMarket } from "./aave-scout.mjs";
import { executorSniper, loadModularMarket, quoteModularSize, readPoolSignal, modularAbi } from "./modular-scout.mjs";
import { signReviewedModularPlan } from "./modular-governance.mjs";
import { buildCapture, createTelemetry, isCaptureToken, recoveredEvent, safeOpportunityId, strategyMarkets } from "./telemetry.mjs";
import { hintBinding, opportunityKey } from "./agent-hints.mjs";
import { createBackgroundAgent, createScoutPriorityPolicy, createSniperPolicy, planCandidates, scoutHints, scoutInputKey,
  sniperHints, sniperInputKey } from "./swarm.mjs";
import { createWorkersAi, routeIds } from "./scout-route-policy.mjs";
import { meterAgent, usageRecorder } from "./inference-usage.mjs";
import { createLiveRiskExplainer, riskFacts } from "./risk-explanation.mjs";
import { openSubmissionOutbox, reconcileSubmission } from "./submission-outbox.mjs";
import { createTrackRecorder, recordPayout, recordSettlement, verifyAgentIdentity } from "./ens-directory.mjs";
import { checkTopupRoles, readTopupLimits, runAgentTopup, runFundingRules } from "./agent-topup.mjs";
import { runPayouts } from "./payout-forward.mjs";
import { acceptsPayment, readPreference } from "./ens-payment-preference.mjs";

const [filename, ...flags] = process.argv.slice(2);
const replayFlags = flags.filter((flag) => /^--at-block=\d+$/.test(flag));
assert.ok(filename && flags.every((flag) => ["--watch", "--submit"].includes(flag) || replayFlags.includes(flag))
  && new Set(flags).size === flags.length && replayFlags.length <= 1,
  "Pass a modular Scout config with optional --watch, --submit, or --at-block=<number>");
const submit = flags.includes("--submit");
const watch = flags.includes("--watch");
const replayBlock = replayFlags.length ? BigInt(replayFlags[0].slice("--at-block=".length)) : null;
assert.ok(replayBlock === null || (!submit && !watch), "Historical replay is read-only and single-shot");
const config = JSON.parse(await readFile(filename, "utf8"));
const { marketId, quotePolicy } = config;
assert.ok(Boolean(config.aave) !== Boolean(config.morpho), "Configure one lending market: Aave or Morpho");
const aave = config.aave ? { pool: aaveBaseSepoliaPool, loan: getAddress(config.aave.loan),
  collateral: getAddress(config.aave.collateral) } : null;
const pair = aave ? [aave.loan, aave.collateral] : null;
if (pair) assert.ok(pair[0] !== pair[1] && !pair.includes(zeroAddress), "Pass two distinct reserve assets");
const morpho = aave ? null : getAddress(config.morpho);
const executor = getAddress(quotePolicy.executor);
assert.match(config.fromBlock, /^\d+$/);
assert.match(quotePolicy.strategyId, /^0x[0-9a-f]{64}$/i, "Invalid strategy ID");
if (!aave) assert.match(marketId, /^0x[0-9a-f]{64}$/i, "Invalid Morpho market ID");
const fromBlock = BigInt(config.fromBlock);
assert.ok(replayBlock === null || replayBlock >= fromBlock, "Historical replay precedes the configured scan start");
const rpcUrl = aave ? process.env.BASE_SEPOLIA_RPC_URL : process.env.MORPHO_SCOUT_RPC_URL;
const url = new URL(rpcUrl ?? "http://127.0.0.1:8545");
const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
assert.ok(loopback || url.protocol === "https:", "Remote RPC must use HTTPS");
const transport = http(url.toString(), { timeout: 12_000, retryCount: 1 });
const client = createPublicClient({ transport });
const chainId = await client.getChainId();
const chain = chainId === baseSepolia.id ? baseSepolia : chainId === foundry.id && loopback ? foundry : null;
assert.ok(chain, "Use Base Sepolia or loopback Anvil");
if (aave) assert.equal(chainId, baseSepolia.id, "Aave requires Base Sepolia or a fork of Base Sepolia");
let ensClient;
let agentDirectory;
const ensTransport = http(process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com", { timeout: 20_000 });
if (config.ens) {
  // Opt-in: the agents' ENS names on Ethereum Sepolia must name the addresses this executor pays.
  ensClient = createPublicClient({ chain: sepolia, transport: ensTransport });
  assert.equal(await ensClient.getChainId(), sepolia.id, "ENS identity check requires an Ethereum Sepolia RPC");
  agentDirectory = await verifyAgentIdentity({ ensClient, client, executor, namespace: config.ens.namespace });
}

function amount(config, field) {
  const value = config[field];
  assert.ok(typeof value === "string" && /^\d{1,36}$/.test(value), `Invalid ${field}`);
  return BigInt(value);
}
const costs = {
  minimumNet: amount(quotePolicy, "minimumNet"), baseCost: amount(quotePolicy, "baseCost"),
  combinedCost: amount(quotePolicy, "combinedCost"), arbInput: amount(quotePolicy, "arbInput"),
  deadlineSeconds: 120n, loanBufferBps: 10n,
};
assert.ok(costs.minimumNet > 0n && costs.arbInput > 0n && costs.combinedCost >= costs.baseCost, "Invalid route budget");

const gas = 2_300_000n;
const workerToken = randomUUID();
let signer;
assert.ok(!config.payout?.recipients, "Payout recipients moved to the forward setting: rename payout to forward");
if (submit) {
  const keyFile = process.env.FLASHSQUAD_LOCAL_SIGNERS;
  const outboxFile = process.env.FLASHSQUAD_TX_OUTBOX;
  assert.ok(keyFile && outboxFile, "Configure owner-only signers and the submission outbox");
  const info = await stat(keyFile);
  assert.ok(info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0, "Signer file must be owner-only");
  const keys = JSON.parse(await readFile(keyFile, "utf8"));
  const wallet = (role) => createWalletClient({ account: privateKeyToAccount(keys[role]), chain, transport });
  const risk = wallet("risk");
  const exec = wallet("executor");
  assert.notEqual(risk.account.address, exec.account.address, "Risk and Executor keys must differ");
  const feeCap = amount(config.submission, "maxFeePerGasWei");
  const dailyLimit = amount(config.submission, "dailyGasBudgetWei");
  assert.ok(feeCap > 0n && gas * feeCap <= dailyLimit && dailyLimit <= 9_000_000_000_000_000_000n, "Invalid gas budget");
  const abi = JSON.parse(await readFile(new URL("../node_modules/@bloxchain/contracts/artifacts/BasicAccount.json", import.meta.url), "utf8")).abi;
  // Funding rules keep the agents running: e.g. the treasury refills Executor gas after failed attempts.
  // The Executor never donates here, because the outbox owns its nonce.
  const funding = (config.funding ?? []).map((rule) => {
    checkTopupRoles(rule.donorRole, rule.recipientRole);
    assert.ok(rule.donorRole !== "executor", "The worker's Executor cannot donate; its nonce belongs to the outbox");
    assert.ok(keys[rule.donorRole], `Add the ${rule.donorRole} key to fund agents`);
    return { donorRole: rule.donorRole, recipientRole: rule.recipientRole, asset: rule.asset, limits: readTopupLimits(rule) };
  });
  // Opt-in: after each settlement the ENS owner key adds it to the agents' text records on Ethereum Sepolia.
  assert.ok(!config.ens?.trackRecord || keys.owner, "Add the ENS owner key to write the track record");
  const ensWriter = config.ens?.trackRecord && createWalletClient({ account: privateKeyToAccount(keys.owner), chain: sepolia, transport: ensTransport });
  // Opt-in Option A payout: the Scout wallet forwards the winning agent's share after each final settlement.
  // The config key is `forward` because `payout` already names a settlement receipt in the demo records.
  let payout;
  // An executor with a Sniper payee pays the Sniper's share in the settlement itself; a forward on top would pay it twice.
  const onchainSniper = await executorSniper(client, executor);
  assert.ok(!(onchainSniper && config.forward), `This executor pays the Sniper on-chain at ${onchainSniper}: remove the forward setting`);
  if (config.forward) {
    const recipients = Object.fromEntries(Object.entries(config.forward.recipients ?? {}).map(([agent, address]) => {
      assert.ok(["sniper"].includes(agent), `Unknown payout agent ${agent}`);
      return [agent, getAddress(address)];
    }));
    assert.ok(Object.keys(recipients).length > 0 && keys.scout, "Add forward recipients and the Scout key to forward payouts");
    const account = privateKeyToAccount(keys.scout);
    assert.ok(![risk.account.address, exec.account.address].includes(account.address), "The Scout key must differ from Risk and Executor");
    // With ENS on, Sniper is paid only at the address its ENS name resolves to.
    if (agentDirectory && recipients.sniper) {
      const found = agentDirectory.sniper?.address;
      assert.ok(found && getAddress(found) === recipients.sniper,
        `${agentDirectory.sniper?.name ?? "sniper"} resolves to ${found ?? "nothing"}, but payouts go to ${recipients.sniper}`);
    }
    payout = { recipients, account };
  }
  signer = { onchainSniper, payout, funding, keys, ensWriter, risk, exec, abi, feeCap, dailyLimit, scope: `${chainId}:${exec.account.address.toLowerCase()}`, outbox: openSubmissionOutbox(outboxFile) };
}

// Each AI agent's model calls are metered for inference billing (script/inference-billing.mjs).
const ai = createWorkersAi(process.env, fetch, Date.now, usageRecorder({ market: aave ? "Aave v3" : "Morpho" }));
// Scout ranks liquidatable positions in the background; the tick never waits for it.
const scoutPolicy = createScoutPriorityPolicy(meterAgent(ai, "scout"));
const scout = scoutPolicy && createBackgroundAgent({ produce: scoutPolicy, keyOf: scoutInputKey,
  onError: (error) => report({ status: "SCOUT_AGENT_FAILED", error: error?.message ?? String(error) }) });
// Sniper sizes an extra arbitrage leg from the pool gap, also in the background.
const reportSniperFailure = (error) => report({ status: "SNIPER_AGENT_FAILED", error: error?.message ?? String(error) });
const sniperPolicy = createSniperPolicy(meterAgent(ai, "sniper"));
const sniper = sniperPolicy && createBackgroundAgent({ produce: sniperPolicy, keyOf: sniperInputKey,
  onError: reportSniperFailure });
// Risk explains each decision in one sentence, in the background: the settlement never waits for it.
const riskExplainer = createLiveRiskExplainer(meterAgent(ai, "risk"));
const explainRisk = (opportunity, facts, market) => {
  if (!riskExplainer) return;
  // Stamped with the decision time, so a slow explanation never displaces a newer decision's on the desk.
  const now = new Date();
  riskExplainer(riskFacts(facts)).then((summary) => { if (summary) emit("risk_explained", { opportunity, summary, now, ...(market && { market }) }); }).catch(() => {});
};
const report = (value) => console.log(JSON.stringify({ chainId, ...value }, (_, item) => typeof item === "bigint" ? String(item) : item));
let captureToken;
let payoutToken;
try {
  const [loan] = aave ? [aave.loan] : await client.readContract({
    address: morpho, args: [marketId], functionName: "idToMarketParams",
    abi: [parseAbiItem("function idToMarketParams(bytes32) view returns (address loanToken,address collateralToken,address oracle,address irm,uint256 lltv)")],
  });
  assert.ok(loan && loan !== zeroAddress, "Unknown loan token");
  payoutToken = loan;
  const [symbol, decimals] = await Promise.all(["symbol", "decimals"].map((functionName) =>
    client.readContract({ address: loan, abi: erc20Abi, functionName })));
  const token = { symbol, decimals };
  assert.ok(isCaptureToken(token), "Invalid loan token metadata");
  captureToken = token;
} catch {
  report({ status: "TELEMETRY_TOKEN_UNKNOWN" });
}
// ENSIP-31: the executor pays every agent in this market's loan token on this chain, so each agent's ENS
// payment-preference record must list exactly that token and chain before the worker settles anything.
if (ensClient && payoutToken) {
  const declined = [];
  for (const role of ["scout", "risk", "exec", "sniper"]) {
    if (!acceptsPayment(await readPreference(ensClient, `${role}.${config.ens.namespace}`), { chainId, token: payoutToken })) declined.push(role);
  }
  assert.equal(declined.length, 0, `ENS payment-preference does not accept ${payoutToken} on chain ${chainId}: ${declined.join(", ")}`);
  report({ status: "PAYMENT_PREFERENCE_OK", token: getAddress(payoutToken), roles: 4 });
}
const market = aave ? "Aave v3" : "Morpho";
const telemetry = createTelemetry();
const marketOf = strategyMarkets({ strategyId: quotePolicy.strategyId, market, configured: config.telemetry?.markets });
const emit = (kind, extra = {}) => telemetry.emit({ chainId, market, kind, ...extra });
const discoverBorrowers = aave ? discoverAaveBorrowers : discoverMorphoBorrowers;
const source = aave ? { client, pool: aave.pool, pair } : { client, morpho, marketId };
let cursor = fromBlock;
let finalized = new Map();
let last;
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { stopping = true; });

// One queue for every ENS write, so the owner wallet never sends two at once.
const recordTrack = signer?.ensWriter && createTrackRecorder(async ({ kind, hash }) => {
  const namespace = config.ens.namespace;
  if (kind === "payout") {
    return recordPayout({ ensClient, wallet: signer.ensWriter, namespace, chainId, payout: signer.outbox.payoutOf(hash) });
  }
  return recordSettlement({ ensClient, client, wallet: signer.ensWriter, namespace, winner: signer.outbox.payoutOf(hash)?.agent,
    receipt: await client.getTransactionReceipt({ hash }) });
}, report);

async function recover(entry, block) {
  const outcome = await reconcileSubmission({
    client, outbox: signer.outbox, entry, blockTimestamp: block.timestamp,
    confirmed: chain === baseSepolia ? async (receipt) => {
      const safe = await client.getBlock({ blockTag: "safe" });
      if (safe.number < receipt.blockNumber) return false;
      const canonical = await client.getBlock({ blockNumber: receipt.blockNumber });
      return canonical.hash === receipt.blockHash;
    } : undefined,
    verify: (receipt) => {
      const terminal = readInnerOutcomes(receipt, { abi: modularAbi, address: receipt.to });
      return terminal.length === 1 && terminal[0].statusName === "COMPLETED";
    },
  });
  // Best-effort and not awaited: the settlement is already final in the outbox.
  if (outcome.status === "SETTLED" && recordTrack) recordTrack({ kind: "settlement", hash: outcome.hash });
  return outcome;
}

async function tick() {
  const block = await client.getBlock(replayBlock === null ? { blockTag: "latest" } : { blockNumber: replayBlock });
  const pending = signer?.outbox.pending(signer.scope);
  if (signer?.payout) {
    await runPayouts({ client, outbox: signer.outbox,
      report: (value) => {
        report(value);
        if (value.status === "PAYOUT_PAID" && recordTrack) recordTrack({ kind: "payout", hash: value.settlement });
      },
      account: signer.payout.account, chainId: chain.id, feeCap: signer.feeCap,
      // ENSIP-31: the winner's own ENS record says which token and chain it accepts; read fresh for each payout.
      ...(ensClient ? { preference: (agent) => readPreference(ensClient, `${agent}.${config.ens.namespace}`) } : {}) });
  }
  if (pending) {
    const outcome = await recover(pending, block);
    report(outcome);
    emit("scan");
    const settled = recoveredEvent({ id: pending.id, outcome, marketOf });
    if (settled) {
      telemetry.emit(settled);
      // A settlement confirmed on a later tick (the usual path): Risk explains it here. The outbox keeps neither the route
      // nor the winner, so neither is claimed.
      if (settled.kind === "approved" && settled.opportunity) explainRisk(settled.opportunity, { decision: "approved" }, settled.market);
      if (settled.kind === "approved" && settled.transaction) {
        telemetry.settleCapture({ opportunity: settled.opportunity, transaction: settled.transaction });
      }
    }
    return;
  }
  if (block.hash === last || block.number < fromBlock) return;
  await runFundingRules(signer?.funding ?? [], (rule) => runAgentTopup({ client, transport, chainId, loopback, executor,
    strategyId: quotePolicy.strategyId, ...rule, keys: signer.keys, feeCap: signer.feeCap }), report);
  const stable = chain === foundry || replayBlock !== null ? block : await client.getBlock({ blockTag: "finalized" });
  if (stable.number >= cursor) {
    finalized = await discoverBorrowers({ ...source, fromBlock: cursor, block: stable, known: finalized });
    cursor = stable.number + 1n;
  }
  const anchors = stable.hash === block.hash ? finalized
    : await discoverBorrowers({ ...source, fromBlock: cursor, block, known: finalized });
  const opportunityOf = (borrower) => safeOpportunityId({
    chainId, market, strategyId: quotePolicy.strategyId, borrower, anchor: anchors.get(borrower),
  });
  const scanParams = { ...source, fromBlock, block, anchors };
  const scan = aave ? await scanAaveMarket(scanParams) : await scanMorphoMarket({ ...scanParams, includeSizes: true });
  emit("scan");
  const opportunityId = (borrower) => `${chainId}:${executor.toLowerCase()}:${quotePolicy.strategyId.toLowerCase()}:${borrower.toLowerCase()}:${anchors.get(borrower)}`;
  const opportunities = aave ? scan.positions.filter((position) => position.liquidatable)
    .map(({ borrower, debtInReserve, collateralInReserve }) => ({ borrower, debt: debtInReserve,
      sizes: [{ principal: debtInReserve, seizedAssets: collateralInReserve }] })) : scan.positions;
  const positionKey = (borrower) => opportunityKey({ lender: aave ? aave.pool : morpho,
    market: aave ? `${aave.loan}/${aave.collateral}` : marketId, borrower, state: anchors.get(borrower) });
  const eligible = opportunities.filter(({ borrower, sizes }) => sizes?.length && anchors.get(borrower)
    && !signer?.outbox.get(opportunityId(borrower)) && !signer?.outbox.claimed(positionKey(borrower)))
    .map((opportunity) => ({ ...opportunity, key: positionKey(opportunity.borrower) }));
  const loadContext = () => loadModularMarket({
    chainId, client, executor, strategyId: quotePolicy.strategyId, aave, morpho, marketId, salePool: quotePolicy.salePool,
    alternativePool: quotePolicy.alternativePool, block, marketCollateral: scan.collateralToken,
  });
  if (eligible.length === 0) {
    if (sniper) {
      // Warm the pool gap without delaying the next position scan.
      void loadContext().then(readPoolSignal).then((signal) => {
        if (signal) sniper.observe(signal);
      }).catch(reportSniperFailure);
    }
    last = block.hash;
    emit("no_opportunity");
    report({ status: "NO_CANDIDATE", blockNumber: block.number, discovered: scan.discovered });
    return;
  }
  for (const { borrower } of eligible) emit("eligible", { opportunity: opportunityOf(borrower) });
  const context = await loadContext();
  const current = hintBinding(context);
  const health = new Map(scan.positions.map(({ borrower, healthFactor, maxBorrow, debt }) => [borrower,
    healthFactor !== undefined ? healthFactor / 10n ** 14n : debt > 0n ? maxBorrow * 10_000n / debt : 0n]));
  const scoutInput = { binding: current, positions: [...eligible].sort((a, b) => (a.debt > b.debt ? -1 : a.debt < b.debt ? 1 : 0))
    .map(({ borrower, key, debt, sizes }) => ({ borrower, key, debt, collateral: sizes[0].seizedAssets,
      healthFactorBps: health.get(borrower) ?? 0n })) };
  scout?.observe(scoutInput);
  const candidates = planCandidates({ opportunities: eligible, current, partialSizes: Boolean(aave),
    hints: scoutHints(scout?.latest(scoutInput), scoutInput) });
  const signal = sniper ? await readPoolSignal(context) : null;
  if (signal) sniper.observe(signal);
  const proposal = signal && sniper.latest(signal);
  const hints = sniperHints(proposal, signal, costs.arbInput);
  const modelProposed = new Map();
  for (const { borrower, agent } of candidates) {
    modelProposed.set(borrower, hints.length > 0 || agent !== "baseline" || modelProposed.get(borrower) === true);
  }
  for (const [borrower, proposed] of modelProposed) {
    emit(proposed ? "model_proposed" : "model_skipped", { opportunity: opportunityOf(borrower) });
  }
  const search = { source: hints.length ? "sniper" : "rules", routes: routeIds, hints,
    ...(signal && { premiumBps: signal.premiumBps }) };
  let best;
  for (const { borrower, sizes, agent } of candidates) {
    for (const size of sizes) {
      let quote;
      try {
        quote = await quoteModularSize(context, { borrower, ...size }, costs, search);
      } catch (error) {
        // A Scout addition only ever adds a quote; its failure leaves the baseline candidates.
        if (agent === "baseline") throw error;
        report({ status: "SCOUT_QUOTE_FAILED", borrower, error: error?.shortMessage ?? error?.message });
        continue;
      }
      if (quote.trade && (!best || quote.expectedNet > best.expectedNet)) {
        best = { ...quote, agent: quote.agent === "baseline" ? agent : quote.agent };
      }
    }
  }
  if (!best || !signer) {
    assert.equal((await client.getBlock({ blockNumber: block.number })).hash, block.hash, "Quote snapshot changed");
    last = block.hash;
    report({ status: best ? "QUOTED" : "BELOW_FLOOR", blockNumber: block.number, discovery: search, quote: best });
    return;
  }
  // Claim the position before Risk signs, so two workers, strategies or agents sharing this outbox never both sign it.
  // The claim names this process, so even an identical worker cannot renew or release it.
  const claimId = `${opportunityId(best.trade.borrower)}#${workerToken}`;
  const claimKey = positionKey(best.trade.borrower);
  if (!signer.outbox.claim(claimKey, claimId)) {
    last = block.hash;
    report({ status: "POSITION_CLAIMED", borrower: best.trade.borrower });
    return;
  }
  let entry;
  try {
    // On an executor with a Sniper payee, a Sniper win is part of the plan Risk signs: the executor pays the Sniper directly.
    assert.equal(context.sniper ?? null, signer.onchainSniper ?? null, "The executor's Sniper payee changed since startup");
    const trade = context.sniper && best.agent === "sniper" ? { ...best.trade, sniperWon: true } : best.trade;
    const { review, envelope } = await signReviewedModularPlan({ context, trade, chain, riskWallet: signer.risk });
    if (!envelope) {
      last = block.hash;
      emit("rejected", { opportunity: opportunityOf(best.trade.borrower) });
      explainRisk(opportunityOf(best.trade.borrower), { decision: "rejected", review, mode: best.mode, winner: best.agent });
      report({ status: "RISK_REJECTED", review });
      return;
    }
    const fees = await client.estimateFeesPerGas();
    if (fees.maxFeePerGas > signer.feeCap) {
      last = block.hash;
      report({ status: "FEE_CAP" });
      return;
    }
    const nonce = await client.getTransactionCount({ address: signer.exec.account.address, blockTag: "pending" });
    const data = encodeFunctionData({ abi: signer.abi, functionName: "requestAndApproveExecution", args: [envelope] });
    const raw = await signer.exec.signTransaction({ to: context.account, data, nonce, gas,
      maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, type: "eip1559" });
    entry = signer.outbox.enqueue({
      id: opportunityId(best.trade.borrower), opportunity: claimKey, claim: claimId, winner: best.agent, scope: signer.scope, raw,
      deadline: best.trade.deadline,
      day: new Date(Number(block.timestamp) * 1_000).toISOString().slice(0, 10),
      gasCap: gas * fees.maxFeePerGas, dailyLimit: signer.dailyLimit,
      payout: signer.payout && { payer: signer.payout.account.address, recipient: signer.payout.recipients[best.agent] ?? null },
    });
    if (entry) {
      const opportunity = opportunityOf(best.trade.borrower);
      try {
        if (captureToken) {
          const buy = best.trade.steps[1];
          const routeId = !buy ? "direct" : buy.pool === context.keys[0] ? "sale-first" : "alternative-first";
          const capture = buildCapture({ healthFactorBps: health.get(best.trade.borrower), token: captureToken,
            best: { ...best, trade: { ...best.trade, routeId } }, hints, candidates, proposal });
          emit("capture", { opportunity, capture });
        }
      } catch {}
      const outcome = await recover(entry, block);
      report({ ...outcome, borrower: best.trade.borrower, strategyId: best.trade.strategyId,
        route: best.mode, expectedNet: best.expectedNet, winner: best.agent, discovery: search, review });
      if ((outcome.status === "SETTLED" || outcome.status === "REJECTED") && outcome.finalized) {
        emit(outcome.status === "SETTLED" ? "approved" : "rejected", { opportunity, transaction: outcome.hash });
        if (outcome.status === "SETTLED" && outcome.hash) telemetry.settleCapture({ opportunity, transaction: outcome.hash });
        if (outcome.status === "SETTLED") explainRisk(opportunity, { decision: "approved", review, mode: best.mode, winner: best.agent });
      } else if (outcome.status !== "SETTLED" && outcome.status !== "REJECTED") {
        emit("approved", { opportunity });
      }
    } else {
      last = block.hash;
      report({ status: "OUTBOX_OR_BUDGET_LIMIT" });
    }
  } finally {
    if (!entry) signer.outbox.release(claimKey, claimId);
  }
}

try {
  do {
    try {
      await tick();
    } catch (error) {
      if (!watch) throw error;
      console.error("Worker step failed; pending transactions remain journaled.", error.shortMessage ?? error.name);
    }
    if (watch && !stopping) await delay(4_000);
  } while (watch && !stopping);
} finally {
  signer?.outbox.close();
}
