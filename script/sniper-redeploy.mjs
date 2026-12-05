// Deploys the modular executor with a Sniper payee on Base Sepolia, next to the current one, and moves Aave strategy A onto it.
// The governed account, recipients, pools and split stay the same. Dry run by default; --send writes.
// Progress is saved after each step, so a rerun resumes instead of repeating transactions.
// FLASHSQUAD_REDEPLOY_RPC and FLASHSQUAD_REDEPLOY_STATE point a rehearsal at a fork with its own progress file;
// FLASHSQUAD_REDEPLOY_MAX_FEE_WEI raises the gas-price cap for a fork's default fees.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  GuardController, GuardConfigActionType, GUARD_CONTROLLER_FUNCTION_SELECTORS as guardSelectors,
  GUARD_CONTROLLER_OPERATION_TYPES as guardOperations, MetaTransactionSigner, RoleConfigActionType, RuntimeRBAC,
  RUNTIME_RBAC_FUNCTION_SELECTORS as roleSelectors, RUNTIME_RBAC_OPERATION_TYPES as roleOperations, TxAction,
  encodeAddFunctionToRole, encodeAddTargetToWhitelist, encodeRegisterFunction, guardConfigBatchExecutionParams,
  roleConfigBatchExecutionParams,
} from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, keccak256, stringToHex, toFunctionSelector, toFunctionSignature } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "./fee-cap.mjs";
import { signModularAction } from "./modular-governance.mjs";
import { modularAbi } from "./modular-scout.mjs";

const send = process.argv.includes("--send");
const home = process.env.HOME;
const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`;
const stateFile = process.env.FLASHSQUAD_REDEPLOY_STATE ?? `${home}/.flashsquad/sniper-redeploy-state.json`;
const rpc = process.env.FLASHSQUAD_REDEPLOY_RPC ?? process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org";
const previous = getAddress("0x27ed5ca81808249e3061cd739b0e0a6095c0f905");
const aavePool = getAddress("0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27");
const usdc = getAddress("0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f");
const weth = getAddress("0x4200000000000000000000000000000000000006");
const strategyId = keccak256(stringToHex("FlashSquad Aave A: USDC debt, WETH collateral"));
const maxFeePerGas = BigInt(process.env.FLASHSQUAD_REDEPLOY_MAX_FEE_WEI ?? 50_000_000n); // 0.05 gwei; a fork rehearsal may raise it
const configSelectors = ["registerStrategy", "setPoolPermission", "updateSplit", "setStrategyEnabled", "updateRebatePool"];

// Nothing above the cap is broadcast, whoever set the fee (viem, the node, or a Bloxchain SDK call).
const transport = cappedTransport(http(rpc, { timeout: 30_000 }), maxFeePerGas);
const client = createPublicClient({ chain: baseSepolia, transport });
assert.equal(await client.getChainId(), baseSepolia.id, "The RPC must serve Base Sepolia or a fork of it");
const keys = JSON.parse(readFileSync(keyFile, "utf8"));
assert.ok(/^0x[0-9a-fA-F]{64}$/.test(keys.sniper ?? ""), "Add a sniper key to the key file");
const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport });
const [owner, setup, recovery] = [wallet(keys.owner), wallet(keys.setup), wallet(keys.recovery)];
const sniper = privateKeyToAccount(keys.sniper).address;
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
const artifact = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const compiled = (name) => artifact(`../out/${name}.sol/${name}.json`);
const executorArtifact = compiled("ModularLiquidationExecutor");
const worker = artifact("../demo/aave-worker.json");
const pools = [worker.quotePolicy.salePool, worker.quotePolicy.alternativePool];

const plan = [];
async function step(name, action) {
  if (state[name]) return state[name];
  plan.push(name);
  if (!send) return null;
  const fees = await client.estimateFeesPerGas();
  assert.ok(fees.maxFeePerGas <= maxFeePerGas, `Gas price ${fees.maxFeePerGas} wei is above the ${maxFeePerGas} cap`);
  const result = await action();
  state[name] = result ?? true;
  save();
  console.log(`${name}: ${JSON.stringify(state[name])}`);
  return state[name];
}
async function deploy(abi, bytecode, args) {
  const receipt = await client.waitForTransactionReceipt({ hash: await owner.deployContract({ abi, bytecode, args }), timeout: 180_000 });
  assert.equal(receipt.status, "success");
  return receipt.contractAddress;
}

// The current executor supplies everything that stays the same.
const read = (functionName, args) => client.readContract({ address: previous, abi: [...modularAbi, ...executorArtifact.abi.filter(
  (item) => item.name === "recipients")], functionName, args });
const [manager, governed, recipients, current] = await Promise.all([read("manager"), read("governedAccount"), read("recipients"), read("strategy", [strategyId])]);
assert.ok(current.enabled, "Strategy A is not live on the current executor");
assert.ok(!recipients.includes(sniper), "The Sniper key is already one of the executor's recipients");
const [scout, risk, executorAgent, treasury] = recipients;

const executor = await step("deploy-executor", () => deploy(executorArtifact.abi, executorArtifact.bytecode.object,
  [manager, governed, { scout, risk, executor: executorAgent, treasury }, sniper]));

// Guard and role changes on the governed account: Owner signs, Setup submits.
const catalog = artifact("../node_modules/@bloxchain/contracts/official-deployed-addresses.json").catalog.contracts;
const library = { GuardControllerDefinitions: catalog.GuardControllerDefinitions.address, RuntimeRBACDefinitions: catalog.RuntimeRBACDefinitions.address };
const signatures = Object.fromEntries(["executePlan", ...configSelectors].map((name) =>
  [name, toFunctionSignature(executorArtifact.abi.find((item) => item.type === "function" && item.name === name))]));
const tradeSelector = toFunctionSelector(signatures.executePlan);
assert.notEqual(tradeSelector, toFunctionSelector(modularAbi.find((item) => item.name === "executePlan")), "The plan selector should change");
async function ownerSigned(handler, selector, executionParams, operationType, gasLimit) {
  const guard = new GuardController(client, setup, governed, baseSepolia);
  const params = await guard.createMetaTxParams(governed, handler, TxAction.SIGN_META_REQUEST_AND_APPROVE, 900n, 0n, owner.account.address);
  const signer = new MetaTransactionSigner(client, owner, governed, baseSepolia);
  const unsigned = await signer.createUnsignedMetaTransactionForNew({ requester: owner.account.address, target: governed, value: 0n,
    gasLimit, operationType, executionSelector: selector, executionParams }, params);
  return signer.signMetaTransactionWithWallet(unsigned);
}
async function guardBatch(actions) {
  const guard = new GuardController(client, setup, governed, baseSepolia);
  const signed = await ownerSigned(guardSelectors.GUARD_CONFIG_BATCH_META_SELECTOR, guardSelectors.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR,
    guardConfigBatchExecutionParams(client, library.GuardControllerDefinitions, actions), guardOperations.CONTROLLER_CONFIG_BATCH, 4_000_000n);
  const sent = await guard.guardConfigBatchRequestAndApprove(signed, { from: setup.account.address, gas: 5_000_000n });
  return (await guard.waitForTransactionAndAssertInner(sent)).transactionHash ?? sent.hash ?? true;
}
async function roleBatch(actions) {
  const rbac = new RuntimeRBAC(client, setup, governed, baseSepolia);
  const signed = await ownerSigned(roleSelectors.ROLE_CONFIG_BATCH_META_SELECTOR, roleSelectors.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR,
    roleConfigBatchExecutionParams(client, library.RuntimeRBACDefinitions, actions), roleOperations.ROLE_CONFIG_BATCH, 6_000_000n);
  const sent = await rbac.roleConfigBatchRequestAndApprove(signed, { from: setup.account.address, gas: 7_000_000n });
  return (await rbac.waitForTransactionAndAssertInner(sent)).transactionHash ?? sent.hash ?? true;
}
const whitelist = (name) => ({ actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST,
  data: encodeAddTargetToWhitelist(client, library.GuardControllerDefinitions, toFunctionSelector(signatures[name]), executor) });

// The new plan carries sniperWon, so its executePlan is a new function for the guard: register it under the trade operation.
await step("guard-trade", () => guardBatch([
  { actionType: GuardConfigActionType.REGISTER_FUNCTION, data: encodeRegisterFunction(client, library.GuardControllerDefinitions,
    signatures.executePlan, "ZeroCapTrade", [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE]) },
  whitelist("executePlan"),
]));
await step("guard-config-1", () => guardBatch(configSelectors.slice(0, 3).map(whitelist)));
await step("guard-config-2", () => guardBatch(configSelectors.slice(3).map(whitelist)));
// Risk signs and Executor submits the new plan function, as they do the old one.
for (const [name, action] of [["ZEROCAP_RISK", TxAction.SIGN_META_REQUEST_AND_APPROVE], ["ZEROCAP_EXECUTOR", TxAction.EXECUTE_META_REQUEST_AND_APPROVE]]) {
  await step(`role-${name}`, () => roleBatch([{ actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
    data: encodeAddFunctionToRole(client, library.RuntimeRBACDefinitions, keccak256(stringToHex(name)),
      { functionSelector: tradeSelector, grantedActionsBitmap: 1 << action }) }]));
}

// Strategy A on the new executor: a fresh adapter bound to it, the same pools, and the current split.
async function configure(name, args) {
  const data = encodeFunctionData({ abi: executorArtifact.abi, functionName: name, args });
  const envelope = await signModularAction({ context: { client, account: governed, executor }, chain: baseSepolia,
    wallet: recovery, data, operation: name, gasLimit: 1_500_000n });
  const guard = new GuardController(client, setup, governed, baseSepolia);
  const sent = await guard.requestAndApproveExecution(envelope, { from: setup.account.address, gas: 2_300_000n });
  return (await guard.waitForTransactionAndAssertInner(sent)).transactionHash ?? sent.hash ?? true;
}
const adapterArtifact = compiled("AaveV3LiquidationAdapter");
const adapter = await step("adapter-A", () => deploy(adapterArtifact.abi, adapterArtifact.bytecode.object, [executor, aavePool, usdc, weth]));
await step("register-A", () => configure("registerStrategy", [strategyId, adapter, current.rebatePool]));
for (const [index, pool] of pools.entries()) {
  await step(`permit-A-${index === 0 ? "sale" : "alternative"}`, () => configure("setPoolPermission", [strategyId, pool, true]));
}
await step("split-A", () => configure("updateSplit", [strategyId, current.split]));

if (!send) {
  console.log(JSON.stringify({ dryRun: true, governed, sniper, pending: plan }, null, 2));
} else {
  const live = await client.readContract({ address: executor, abi: executorArtifact.abi, functionName: "strategy", args: [strategyId] });
  const payee = await client.readContract({ address: executor, abi: executorArtifact.abi, functionName: "sniper" });
  assert.ok(live.enabled && getAddress(live.adapter) === getAddress(adapter) && getAddress(payee) === sniper);
  assert.deepEqual([live.split.lpBps, live.split.agentsBps, live.split.treasuryBps], [current.split.lpBps, current.split.agentsBps, current.split.treasuryBps]);
  console.log(JSON.stringify({ executor, adapter, sniper, strategyId, version: String(live.version) }, null, 2));
}
