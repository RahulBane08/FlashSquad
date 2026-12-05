import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { createPublicClient, createWalletClient, getAddress, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { GuardController } from "@bloxchain/sdk";
import { baseSepolia, foundry } from "viem/chains";
import { quoteMorphoOpportunities } from "./morpho-opportunities.mjs";
import { scanMorphoMarket } from "./morpho-scout.mjs";
import { loadModularMarket, modularAbi, quoteModularSize, reviewModularPlan, selectModularSearch } from "./modular-scout.mjs";
import { signReviewedModularPlan } from "./modular-governance.mjs";
import { createScoutRoutePolicy } from "./scout-route-policy.mjs";

const submit = process.argv[3] === "--submit-local";
assert.ok(process.argv.length === 3 || (process.argv.length === 4 && submit),
  "Pass a JSON config containing morpho, marketId and fromBlock with optional --submit-local");
const { morpho, marketId, fromBlock, quotePolicy } = JSON.parse(await readFile(process.argv[2], "utf8"));
assert.ok(typeof marketId === "string" && /^0x[0-9a-f]{64}$/i.test(marketId), "Invalid market ID");
assert.ok(typeof fromBlock === "string" && /^\d+$/.test(fromBlock), "fromBlock must be a decimal string");
const url = process.env.MORPHO_SCOUT_RPC_URL ?? "http://127.0.0.1:8545";
const transport = http(url, { timeout: 15_000, retryCount: 1 });
const client = createPublicClient({ transport });
const chainId = await client.getChainId();
assert.ok([foundry.id, baseSepolia.id].includes(chainId), "Use Anvil or Base Sepolia");
const modular = Boolean(quotePolicy?.strategyId);
if (submit) {
  assert.ok(modular && chainId === foundry.id && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname),
    "Submission requires a modular strategy on loopback Anvil");
}
const blockTag = quotePolicy || chainId === foundry.id ? "latest" : "finalized";
const block = await client.getBlock({ blockTag });
const morphoAddress = getAddress(morpho);
const result = await scanMorphoMarket({
  client, morpho: morphoAddress, marketId, fromBlock: BigInt(fromBlock), block, includeSizes: Boolean(quotePolicy),
});
let outcome = {};
if (modular) {
  const { strategyId, executor, salePool, alternativePool } = quotePolicy;
  assert.match(strategyId, /^0x[0-9a-f]{64}$/i, "Invalid strategy ID");
  const context = await loadModularMarket({ chainId,
    client, executor: getAddress(executor), strategyId, morpho: morphoAddress, marketId, salePool, alternativePool, block, marketCollateral: result.collateralToken,
  });
  const costs = Object.fromEntries(["minimumNet", "baseCost", "combinedCost", "arbInput"].map((name) => {
    const value = quotePolicy[name];
    assert.ok(typeof value === "string" && /^\d{1,36}$/.test(value), `Invalid ${name}`);
    return [name, BigInt(value)];
  }));
  assert.ok(costs.minimumNet > 0n && costs.arbInput > 0n && costs.combinedCost >= costs.baseCost, "Invalid quote policy");
  const candidates = result.positions.filter(({ sizes }) => sizes?.length).sort((a, b) => a.debt > b.debt ? -1 : a.debt < b.debt ? 1 : 0);
  if (candidates.length) {
    const search = await selectModularSearch(context, createScoutRoutePolicy());
    let best;
    for (const { borrower, sizes } of candidates.slice(0, 8)) {
      for (const size of sizes) {
        const choice = await quoteModularSize(context, { borrower, ...size }, { ...costs, deadlineSeconds: 120n, loanBufferBps: 10n }, search);
        if (choice.trade && (!best || choice.expectedNet > best.expectedNet)) best = choice;
      }
    }
    outcome = { discovery: search, checkedBorrowers: Math.min(candidates.length, 8), quote: best ?? null };
    if (best && submit) {
      const keyFile = process.env.FLASHSQUAD_LOCAL_SIGNERS;
      assert.ok(keyFile, "Set FLASHSQUAD_LOCAL_SIGNERS to an owner-only local signer file");
      assert.equal((await stat(keyFile)).mode & 0o077, 0, "Signer file must be owner-only");
      const keys = JSON.parse(await readFile(keyFile, "utf8"));
      const riskWallet = createWalletClient({ account: privateKeyToAccount(keys.risk), chain: foundry, transport });
      const executorWallet = createWalletClient({ account: privateKeyToAccount(keys.executor), chain: foundry, transport });
      assert.notEqual(riskWallet.account.address, executorWallet.account.address, "Risk and Executor keys must differ");
      const { review, envelope } = await signReviewedModularPlan({ context, trade: best.trade, chain: foundry, riskWallet });
      outcome.review = review;
      if (envelope) {
        const guard = new GuardController(client, executorWallet, context.account, foundry);
        const submitted = await guard.requestAndApproveExecution(envelope, { from: executorWallet.account.address, gas: 2_300_000n });
        const receipt = await guard.waitForTransactionAndAssertInner(submitted, { abi: modularAbi });
        outcome.settlement = { hash: receipt.transactionHash, gasUsed: receipt.gasUsed };
      }
    } else if (best) {
      outcome.review = await reviewModularPlan(context, best.trade);
    }
  }
} else if (quotePolicy) {
  outcome.quotes = await quoteMorphoOpportunities({
    client, morpho: morphoAddress, marketId, positions: result.positions, block, policy: quotePolicy,
  });
}
console.log(JSON.stringify({ chainId, ...result, ...outcome }, (_, value) => typeof value === "bigint" ? String(value) : value));
