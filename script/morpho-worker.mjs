import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { readInnerOutcomes } from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia, foundry } from "viem/chains";
import { discoverMorphoBorrowers, scanMorphoMarket } from "./morpho-scout.mjs";
import { loadModularMarket, quoteModularSize, selectModularSearch, modularAbi } from "./modular-scout.mjs";
import { signReviewedModularPlan } from "./modular-governance.mjs";
import { createScoutRoutePolicy } from "./scout-route-policy.mjs";
import { openSubmissionOutbox, reconcileSubmission } from "./submission-outbox.mjs";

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
const morpho = getAddress(config.morpho);
const executor = getAddress(quotePolicy.executor);
assert.match(config.fromBlock, /^\d+$/);
for (const id of [marketId, quotePolicy.strategyId]) assert.match(id, /^0x[0-9a-f]{64}$/i);
const fromBlock = BigInt(config.fromBlock);
assert.ok(replayBlock === null || replayBlock >= fromBlock, "Historical replay precedes the configured scan start");
const url = new URL(process.env.MORPHO_SCOUT_RPC_URL ?? "http://127.0.0.1:8545");
const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
assert.ok(loopback || url.protocol === "https:", "Remote RPC must use HTTPS");
const transport = http(url.toString(), { timeout: 12_000, retryCount: 1 });
const client = createPublicClient({ transport });
const chainId = await client.getChainId();
const chain = chainId === baseSepolia.id ? baseSepolia : chainId === foundry.id && loopback ? foundry : null;
assert.ok(chain, "Use Base Sepolia or loopback Anvil");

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
let signer;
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
  signer = { risk, exec, abi, feeCap, dailyLimit, scope: `${chainId}:${exec.account.address.toLowerCase()}`, outbox: openSubmissionOutbox(outboxFile) };
}

const model = createScoutRoutePolicy();
let lastModelChoice;
const chooseRoute = model && (async (signal) => {
  const premium = signal.alternativeCollateralPremiumBps;
  if (lastModelChoice?.premium === premium && Date.now() - lastModelChoice.at < 30_000) {
    return lastModelChoice.choice;
  }
  const choice = await model(signal);
  lastModelChoice = { premium, choice, at: Date.now() };
  return choice;
});
const report = (value) => console.log(JSON.stringify({ chainId, ...value }, (_, item) => typeof item === "bigint" ? String(item) : item));
let cursor = fromBlock;
let finalized = new Map();
let last;
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { stopping = true; });

function recover(entry, block) {
  return reconcileSubmission({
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
}

async function tick() {
  const block = await client.getBlock(replayBlock === null ? { blockTag: "latest" } : { blockNumber: replayBlock });
  const pending = signer?.outbox.pending(signer.scope);
  if (pending) {
    report(await recover(pending, block));
    return;
  }
  if (block.hash === last || block.number < fromBlock) return;
  const stable = chain === foundry || replayBlock !== null ? block : await client.getBlock({ blockTag: "finalized" });
  if (stable.number >= cursor) {
    finalized = await discoverMorphoBorrowers({ client, morpho, marketId, fromBlock: cursor, block: stable, known: finalized });
    cursor = stable.number + 1n;
  }
  const anchors = stable.hash === block.hash ? finalized
    : await discoverMorphoBorrowers({ client, morpho, marketId, fromBlock: cursor, block, known: finalized });
  const scan = await scanMorphoMarket({ client, morpho, marketId, fromBlock, block, includeSizes: true, anchors });
  const opportunityId = (borrower) => `${chainId}:${executor.toLowerCase()}:${quotePolicy.strategyId.toLowerCase()}:${borrower.toLowerCase()}:${anchors.get(borrower)}`;
  const candidates = scan.positions.filter(({ borrower, sizes }) =>
    sizes?.length && anchors.get(borrower) && !signer?.outbox.get(opportunityId(borrower)))
    .sort((a, b) => a.debt > b.debt ? -1 : a.debt < b.debt ? 1 : 0).slice(0, 8);
  if (candidates.length === 0) {
    last = block.hash;
    report({ status: "NO_CANDIDATE", blockNumber: block.number, discovered: scan.discovered });
    return;
  }
  const context = await loadModularMarket({
    client, executor, strategyId: quotePolicy.strategyId, morpho, marketId, salePool: quotePolicy.salePool,
    alternativePool: quotePolicy.alternativePool, block, marketCollateral: scan.collateralToken,
  });
  const search = await selectModularSearch(context, chooseRoute);
  let best;
  for (const { borrower, sizes } of candidates) {
    for (const size of sizes) {
      const quote = await quoteModularSize(context, { borrower, ...size }, costs, search);
      if (quote.trade && (!best || quote.expectedNet > best.expectedNet)) best = quote;
    }
  }
  if (!best || !signer) {
    assert.equal((await client.getBlock({ blockNumber: block.number })).hash, block.hash, "Quote snapshot changed");
    last = block.hash;
    report({ status: best ? "QUOTED" : "BELOW_FLOOR", blockNumber: block.number, discovery: search, quote: best });
    return;
  }
  const { review, envelope } = await signReviewedModularPlan({ context, trade: best.trade, chain, riskWallet: signer.risk });
  if (!envelope) {
    last = block.hash;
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
  const entry = signer.outbox.enqueue({
    id: opportunityId(best.trade.borrower), scope: signer.scope, raw, deadline: best.trade.deadline,
    day: new Date(Number(block.timestamp) * 1_000).toISOString().slice(0, 10),
    gasCap: gas * fees.maxFeePerGas, dailyLimit: signer.dailyLimit,
  });
  if (entry) {
    const outcome = await recover(entry, block);
    report({ ...outcome, borrower: best.trade.borrower, strategyId: best.trade.strategyId,
      route: best.mode, expectedNet: best.expectedNet, discovery: search, review });
  } else {
    last = block.hash;
    report({ status: "OUTBOX_OR_BUDGET_LIMIT" });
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
