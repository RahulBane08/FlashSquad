// Moves the Morpho strategy onto the executor that pays the Sniper: a fresh MorphoLiquidationAdapter bound to it, the
// same market, rebate pool, permitted pools and split as on the earlier executor. Recovery signs, Setup submits
// through the governed account (the guard and roles for the new executor were set up by sniper-redeploy).
// Dry run by default; --send writes and saves progress, so a rerun resumes.
// FLASHSQUAD_ADAPTER_OUT points at a fresh forge build output (the repo out/ can be stale).
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { GuardController } from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, parseAbi, toFunctionSelector } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "./fee-cap.mjs";
import { signModularAction } from "./modular-governance.mjs";

const send = process.argv.includes("--send");
const home = process.env.HOME;
const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`;
const stateFile = process.env.FLASHSQUAD_MORPHO_MOVE_STATE ?? `${home}/.flashsquad/morpho-move-state.json`;
const outDir = process.env.FLASHSQUAD_ADAPTER_OUT ?? new URL("../out", import.meta.url).pathname;
const previous = getAddress("0x27ed5ca81808249e3061cd739b0e0a6095c0f905");
const executor = getAddress(JSON.parse(readFileSync(new URL("../demo/aave-worker.json", import.meta.url), "utf8")).quotePolicy.executor);
const fixture = JSON.parse(readFileSync(new URL("../demo/worker.json", import.meta.url), "utf8"));
const strategyId = fixture.quotePolicy.strategyId;
const morpho = getAddress(fixture.morpho);
const pools = [fixture.quotePolicy.salePool, fixture.quotePolicy.alternativePool];
const maxFeePerGas = BigInt(process.env.FLASHSQUAD_MORPHO_MOVE_MAX_FEE_WEI ?? 50_000_000n); // 0.05 gwei; a fork rehearsal may raise it

const transport = cappedTransport(http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000 }), maxFeePerGas);
const client = createPublicClient({ chain: baseSepolia, transport });
const keys = JSON.parse(readFileSync(keyFile, "utf8"));
const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport });
const [owner, setup, recovery] = [wallet(keys.owner), wallet(keys.setup), wallet(keys.recovery)];
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
const adapterArtifact = JSON.parse(readFileSync(`${outDir}/LiquidationAdapter.sol/MorphoLiquidationAdapter.json`, "utf8"));

const poolKey = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const executorAbi = parseAbi([
  `function registerStrategy(bytes32 id,address adapter,${poolKey} rebatePool)`,
  `function setPoolPermission(bytes32 id,${poolKey} pool,bool enabled)`,
  "function updateSplit(bytes32 id,(uint16 lpBps,uint16 agentsBps,uint16 treasuryBps) split)",
  `function strategy(bytes32 id) view returns ((address adapter,address loan,address collateral,${poolKey} rebatePool,(uint16 lpBps,uint16 agentsBps,uint16 treasuryBps) split,uint64 version,bool enabled))`,
  "function governedAccount() view returns (address)",
]);
const morphoAbi = parseAbi(["function idToMarketParams(bytes32) view returns (address loanToken,address collateralToken,address oracle,address irm,uint256 lltv)"]);
const read = (address, functionName, args = []) => client.readContract({ address, abi: executorAbi, functionName, args });

// Every function this script calls must exist on the live executor, or the governed call would revert after signing.
const code = (await client.getCode({ address: executor })).toLowerCase();
for (const name of ["registerStrategy", "setPoolPermission", "updateSplit"]) {
  const selector = toFunctionSelector(executorAbi.find((item) => item.name === name)).slice(2);
  assert.ok(code.includes(`63${selector}`), `${name} (0x${selector}) is not in the executor's code: wrong ABI`);
}

const old = await read(previous, "strategy", [strategyId]);
assert.ok(old.enabled, "The Morpho strategy is not live on the earlier executor");
const [loanToken, collateralToken, oracle, irm, lltv] = await client.readContract({ address: morpho, abi: morphoAbi, functionName: "idToMarketParams", args: [fixture.marketId] });
const market = { loanToken, collateralToken, oracle, irm, lltv };
const governed = await read(executor, "governedAccount");

const plan = [];
async function step(name, action) {
  if (state[name]) return state[name];
  plan.push(name);
  if (!send) return null;
  state[name] = (await action()) ?? true;
  save();
  console.log(`${name}: ${JSON.stringify(state[name])}`);
  return state[name];
}
async function configure(name, args) {
  const data = encodeFunctionData({ abi: executorAbi, functionName: name, args });
  const envelope = await signModularAction({ context: { client, account: governed, executor }, chain: baseSepolia,
    wallet: recovery, data, operation: name, gasLimit: 1_500_000n });
  const guard = new GuardController(client, setup, governed, baseSepolia);
  const sent = await guard.requestAndApproveExecution(envelope, { from: setup.account.address, gas: 2_300_000n });
  return (await guard.waitForTransactionAndAssertInner(sent)).transactionHash ?? sent.hash ?? true;
}

const adapter = await step("adapter", async () => {
  const hash = await owner.deployContract({ abi: adapterArtifact.abi, bytecode: adapterArtifact.bytecode.object, args: [executor, morpho, market] });
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  assert.equal(receipt.status, "success", hash);
  return receipt.contractAddress;
});
await step("register", () => configure("registerStrategy", [strategyId, adapter, old.rebatePool]));
for (const [index, pool] of pools.entries()) {
  await step(`permit-${index === 0 ? "sale" : "alternative"}`, () => configure("setPoolPermission", [strategyId, pool, true]));
}
await step("split", () => configure("updateSplit", [strategyId, old.split]));

const live = await read(executor, "strategy", [strategyId]);
if (send) {
  assert.ok(live.enabled && getAddress(live.adapter) === getAddress(adapter), "Strategy is not live on the new executor");
  assert.deepEqual([live.split.lpBps, live.split.agentsBps, live.split.treasuryBps], [old.split.lpBps, old.split.agentsBps, old.split.treasuryBps]);
}
console.log(JSON.stringify({ mode: send ? "sent" : "dry-run", executor, strategyId, market, adapter, enabled: live.enabled,
  version: String(live.version), split: old.split, pending: plan }, (_, v) => typeof v === "bigint" ? String(v) : v, 2));
