// Gives the Steward agent its own key and a narrow role on the governed account: it may sign setPoolPermission and
// setStrategyEnabled on the executor, and nothing else. Every other config change it signs (updateSplit, the payout
// split that pays the agents) is refused on chain with SignerNotAuthorized. The Steward only signs; the Setup key relays.
// Dry run by default; --send writes. --create-key adds a fresh `steward` key to the key file (owner-only) and prints
// only its address. Progress is saved after each step, so a rerun resumes.
// Usage: node script/steward-setup.mjs [--create-key] [--send]
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import {
  GuardController, GUARD_CONTROLLER_FUNCTION_SELECTORS as guardSelectors, MetaTransactionSigner, RoleConfigActionType,
  RuntimeRBAC, RUNTIME_RBAC_FUNCTION_SELECTORS as roleSelectors, RUNTIME_RBAC_OPERATION_TYPES as roleOperations, TxAction,
  encodeAddFunctionToRole, encodeAddWallet, encodeCreateRole, roleConfigBatchExecutionParams,
} from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, getAddress, http, keccak256, stringToHex, toFunctionSelector, toFunctionSignature } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "./fee-cap.mjs";
import { modularAbi } from "./modular-scout.mjs";
import { stewardMandate, stewardRole } from "./steward-policy.mjs";

// RPC errors can carry the owner-signed role grant and the RPC URL: print a viem error's short message only, and
// redact any 32-byte-or-longer hex.
process.on("uncaughtException", (error) => {
  const text = error instanceof assert.AssertionError ? error.message : `${error?.name ?? "Error"}: ${error?.shortMessage ?? error?.message ?? ""}`;
  console.error(`Steward setup stopped. ${text.replace(/0x[0-9a-fA-F]{64,}/g, "0x[redacted]").split("\n")[0]}`);
  process.exit(1);
});

const send = process.argv.includes("--send");
const home = process.env.HOME;
const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`;
const stateFile = process.env.FLASHSQUAD_STEWARD_STATE ?? `${home}/.flashsquad/steward-setup-state.json`;
const rpc = process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org";
const maxFeePerGas = BigInt(process.env.FLASHSQUAD_STEWARD_MAX_FEE_WEI ?? 50_000_000n); // 0.05 gwei

const info = statSync(keyFile);
assert.ok(info.uid === process.getuid() && (info.mode & 0o077) === 0, "The key file must be owner-only");
let keys = JSON.parse(readFileSync(keyFile, "utf8"));
if (!keys.steward && process.argv.includes("--create-key")) {
  keys = { ...keys, steward: generatePrivateKey() };
  const next = `${keyFile}.next`;
  writeFileSync(next, JSON.stringify(keys, null, 2), { mode: 0o600 });
  renameSync(next, keyFile);
}
assert.ok(/^0x[0-9a-fA-F]{64}$/.test(keys.steward ?? ""), "No steward key: rerun with --create-key");
const steward = privateKeyToAccount(keys.steward).address;

const transport = cappedTransport(http(rpc, { timeout: 30_000 }), maxFeePerGas);
const client = createPublicClient({ chain: baseSepolia, transport });
assert.equal(await client.getChainId(), baseSepolia.id);
const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport });
const [owner, setup] = [wallet(keys.owner), wallet(keys.setup)];
const config = JSON.parse(readFileSync(new URL("../demo/morpho-worker.json", import.meta.url), "utf8"));
const executor = getAddress(config.quotePolicy.executor);
const governed = await client.readContract({ address: executor, abi: modularAbi, functionName: "governedAccount" });
const executorAbi = JSON.parse(readFileSync(new URL("../out/ModularLiquidationExecutor.sol/ModularLiquidationExecutor.json", import.meta.url), "utf8")).abi;
const selectors = stewardMandate.map((name) => toFunctionSelector(toFunctionSignature(executorAbi.find((item) => item.type === "function" && item.name === name))));
const catalog = JSON.parse(readFileSync(new URL("../node_modules/@bloxchain/contracts/official-deployed-addresses.json", import.meta.url), "utf8")).catalog.contracts;
const definitions = catalog.RuntimeRBACDefinitions.address;
const roleHash = keccak256(stringToHex(stewardRole));

const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
if (state.steward && getAddress(state.steward) !== steward) throw new Error("The saved setup is for another steward key");
state.steward = steward;

// Owner signs the role change, Setup submits it: the same path every other role on this account was granted by.
const actions = [
  { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(client, definitions, stewardRole, 1n) },
  { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(client, definitions, roleHash, steward) },
  ...[guardSelectors.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, ...selectors].map((functionSelector) => ({
    actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
    data: encodeAddFunctionToRole(client, definitions, roleHash, { functionSelector, grantedActionsBitmap: 1 << TxAction.SIGN_META_REQUEST_AND_APPROVE }),
  })),
];
if (!state.role && send) {
  const fees = await client.estimateFeesPerGas();
  assert.ok(fees.maxFeePerGas <= maxFeePerGas, `Gas price ${fees.maxFeePerGas} wei is above the ${maxFeePerGas} cap`);
  const guard = new GuardController(client, setup, governed, baseSepolia);
  const params = await guard.createMetaTxParams(governed, roleSelectors.ROLE_CONFIG_BATCH_META_SELECTOR,
    TxAction.SIGN_META_REQUEST_AND_APPROVE, 900n, 0n, owner.account.address);
  const signer = new MetaTransactionSigner(client, owner, governed, baseSepolia);
  const unsigned = await signer.createUnsignedMetaTransactionForNew({ requester: owner.account.address, target: governed, value: 0n,
    gasLimit: 6_000_000n, operationType: roleOperations.ROLE_CONFIG_BATCH, executionSelector: roleSelectors.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR,
    executionParams: roleConfigBatchExecutionParams(client, definitions, actions) }, params);
  const rbac = new RuntimeRBAC(client, setup, governed, baseSepolia);
  const sent = await rbac.roleConfigBatchRequestAndApprove(await signer.signMetaTransactionWithWallet(unsigned),
    { from: setup.account.address, gas: 7_000_000n });
  const receipt = await rbac.waitForTransactionAndAssertInner(sent);
  state.role = receipt?.transactionHash ?? sent.hash ?? sent;
  writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
}
console.log(JSON.stringify({ mode: send ? "sent" : "dry-run", governed, executor, steward, role: stewardRole,
  mandate: stewardMandate, roleTx: state.role ?? null }));
