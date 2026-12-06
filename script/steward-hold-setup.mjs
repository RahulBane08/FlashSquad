// Puts the Steward's sensitive changes (setPoolPermission, setStrategyEnabled) on an on-chain hold: the Steward key may
// file them as pending time-lock requests, and only the operator (the recovery key) may approve or cancel them.
// Two batches, both Owner-signed and Setup-relayed, like steward-setup.mjs:
//   1. guard: re-register the two selectors with the time-lock actions added to their schema (the schema registered
//      them for the signed path only). Same signature, same operation name; the target whitelist and existing role
//      grants are kept, so today's FLASH_STEWARD signed path keeps working.
//   2. roles: a new FLASH_STEWARD_HOLD role (the Steward key, request only) and a new FLASH_HOLD_REVIEWER role (the
//      recovery key, approve and cancel; plus a signed early approval when the time-lock is over 15 min, which the
//      Setup key submits from a third new role, FLASH_HOLD_RELAY, that can do nothing else).
//      FLASH_STEWARD, Risk, Executor and every other role are not touched.
// Dry run by default; --send writes. Progress is saved after each batch, so a rerun resumes.
// Usage: node --env-file=.env.flashsquad.local script/steward-hold-setup.mjs [--send]
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import {
  GuardConfigActionType, GuardController, GUARD_CONTROLLER_FUNCTION_SELECTORS as guardSelectors,
  GUARD_CONTROLLER_OPERATION_TYPES as guardOperations, MetaTransactionSigner, RoleConfigActionType, RuntimeRBAC,
  RUNTIME_RBAC_FUNCTION_SELECTORS as roleSelectors, RUNTIME_RBAC_OPERATION_TYPES as roleOperations, TxAction,
  encodeAddFunctionToRole, encodeAddWallet, encodeCreateRole, encodeRegisterFunction, encodeUnregisterFunction,
  guardConfigBatchExecutionParams, roleConfigBatchExecutionParams,
} from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, getAddress, http, keccak256, stringToHex, toFunctionSelector, toFunctionSignature } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "./fee-cap.mjs";
import { modularAbi } from "./modular-scout.mjs";
import { heldSchemaActions, unionActions, holdGrants, holdRelayRole, holdRequesterRole, holdReviewerRole, metaApproveAboveSec } from "./steward-hold.mjs";
import { stewardMandate } from "./steward-policy.mjs";

process.on("uncaughtException", (error) => {
  const text = error instanceof assert.AssertionError ? error.message : `${error?.name ?? "Error"}: ${error?.shortMessage ?? error?.message ?? ""}`;
  console.error(`Steward hold setup stopped. ${text.replace(/0x[0-9a-fA-F]{64,}/g, "0x[redacted]").split("\n")[0]}`);
  process.exit(1);
});

const send = process.argv.includes("--send");
const home = process.env.HOME;
const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`;
const stateFile = process.env.FLASHSQUAD_STEWARD_HOLD_STATE ?? `${home}/.flashsquad/steward-hold-setup-state.json`;
const rpc = process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org";
const maxFeePerGas = BigInt(process.env.FLASHSQUAD_STEWARD_MAX_FEE_WEI ?? 50_000_000n); // 0.05 gwei

const info = statSync(keyFile);
assert.ok(info.uid === process.getuid() && (info.mode & 0o077) === 0, "The key file must be owner-only");
const keys = JSON.parse(readFileSync(keyFile, "utf8"));
for (const name of ["owner", "setup", "recovery", "steward"]) assert.ok(/^0x[0-9a-fA-F]{64}$/.test(keys[name] ?? ""), `No ${name} key in the key file`);

const transport = cappedTransport(http(rpc, { timeout: 30_000 }), maxFeePerGas);
const client = createPublicClient({ chain: baseSepolia, transport });
assert.equal(await client.getChainId(), baseSepolia.id, "The RPC must serve Base Sepolia or a fork of it");
const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport });
const [owner, setup] = [wallet(keys.owner), wallet(keys.setup)];
const steward = privateKeyToAccount(keys.steward).address;
const recovery = privateKeyToAccount(keys.recovery).address;
const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const executor = getAddress(json("../demo/morpho-worker.json").quotePolicy.executor);
const governed = await client.readContract({ address: executor, abi: modularAbi, functionName: "governedAccount" });
const accountAbi = json("../node_modules/@bloxchain/contracts/artifacts/BasicAccount.json").abi;
const executorAbi = json("../out/ModularLiquidationExecutor.sol/ModularLiquidationExecutor.json").abi;
const catalog = json("../node_modules/@bloxchain/contracts/official-deployed-addresses.json").catalog.contracts;
const library = { guard: catalog.GuardControllerDefinitions.address, roles: catalog.RuntimeRBACDefinitions.address };
const account = (functionName, args = []) => client.readContract({ address: governed, abi: accountAbi, functionName, args, account: owner.account.address });

// The operator is the account's recovery address, and it must be the key on this Mac.
assert.equal(await account("getRecovery"), recovery, "The recovery key in the key file is not the account's recovery address");
const timeLockSec = await account("getTimeLockPeriodSec");
const signatures = stewardMandate.map((name) => toFunctionSignature(executorAbi.find((item) => item.type === "function" && item.name === name)));
const heldSelectors = signatures.map((signature) => toFunctionSelector(signature));
const schemas = await Promise.all(heldSelectors.map((selector) => account("getFunctionSchema", [selector])));
const whitelists = await Promise.all(heldSelectors.map((selector) => account("getFunctionWhitelistTargets", [selector])));
heldSelectors.forEach((selector, i) => assert.ok(whitelists[i].map((t) => getAddress(t)).includes(executor), `${selector} is not whitelisted for the executor`));
const wanted = heldSchemaActions(timeLockSec);
const schemaReady = schemas.every((schema) => wanted.every((action) => (Number(schema.supportedActionsBitmap) >> action) & 1));

const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });

async function ownerSigned(handler, selector, executionParams, operationType, gasLimit) {
  const guard = new GuardController(client, setup, governed, baseSepolia);
  const params = await guard.createMetaTxParams(governed, handler, TxAction.SIGN_META_REQUEST_AND_APPROVE, 900n, 0n, owner.account.address);
  const signer = new MetaTransactionSigner(client, owner, governed, baseSepolia);
  const unsigned = await signer.createUnsignedMetaTransactionForNew({ requester: owner.account.address, target: governed, value: 0n,
    gasLimit, operationType, executionSelector: selector, executionParams }, params);
  return signer.signMetaTransactionWithWallet(unsigned);
}
const feeCheck = async () => {
  const fees = await client.estimateFeesPerGas();
  assert.ok(fees.maxFeePerGas <= maxFeePerGas, `Gas price ${fees.maxFeePerGas} wei is above the ${maxFeePerGas} cap`);
};

// 1. Guard: same signature and operation name, the time-lock actions added. Unregister without safe removal keeps the
// role grants (FLASH_STEWARD's signed path) and the target whitelist, which live outside the schema.
const guardActions = signatures.flatMap((signature, i) => [
  { actionType: GuardConfigActionType.UNREGISTER_FUNCTION, data: encodeUnregisterFunction(client, library.guard, heldSelectors[i], false) },
  { actionType: GuardConfigActionType.REGISTER_FUNCTION, data: encodeRegisterFunction(client, library.guard, signature, schemas[i].operationName, unionActions(schemas[i].supportedActionsBitmap, wanted)) },
]);
if (!state.guard && schemaReady) state.guard = "already-registered";
if (!state.guard && send) {
  await feeCheck();
  const guard = new GuardController(client, setup, governed, baseSepolia);
  const signed = await ownerSigned(guardSelectors.GUARD_CONFIG_BATCH_META_SELECTOR, guardSelectors.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR,
    guardConfigBatchExecutionParams(client, library.guard, guardActions), guardOperations.CONTROLLER_CONFIG_BATCH, 4_000_000n);
  const sent = await guard.guardConfigBatchRequestAndApprove(signed, { from: setup.account.address, gas: 5_000_000n });
  state.guard = (await guard.waitForTransactionAndAssertInner(sent))?.transactionHash ?? sent.hash ?? sent;
  save();
  const after = await Promise.all(heldSelectors.map((selector) => account("getFunctionWhitelistTargets", [selector])));
  after.forEach((targets) => assert.ok(targets.map((t) => getAddress(t)).includes(executor), "The whitelist did not survive re-registration"));
}

// 2. Roles: two new single-wallet roles.
const grants = holdGrants({ heldSelectors, timeLockSec });
const roleHash = (name) => keccak256(stringToHex(name));
const roleActions = [
  ...[[holdRequesterRole, steward], [holdReviewerRole, recovery], ...(grants.some(({ role }) => role === holdRelayRole) ? [[holdRelayRole, setup.account.address]] : [])].flatMap(([name, member]) => [
    { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(client, library.roles, name, 1n) },
    { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(client, library.roles, roleHash(name), member) },
  ]),
  ...grants.map(({ role, selector, actions }) => ({ actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
    data: encodeAddFunctionToRole(client, library.roles, roleHash(role), { functionSelector: selector, grantedActionsBitmap: actions.reduce((b, a) => b | (1 << a), 0) }) })),
];
if (!state.roles && state.guard && send) {
  await feeCheck();
  const rbac = new RuntimeRBAC(client, setup, governed, baseSepolia);
  const signed = await ownerSigned(roleSelectors.ROLE_CONFIG_BATCH_META_SELECTOR, roleSelectors.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR,
    roleConfigBatchExecutionParams(client, library.roles, roleActions), roleOperations.ROLE_CONFIG_BATCH, 6_000_000n);
  const sent = await rbac.roleConfigBatchRequestAndApprove(signed, { from: setup.account.address, gas: 7_000_000n });
  state.roles = (await rbac.waitForTransactionAndAssertInner(sent))?.transactionHash ?? sent.hash ?? sent;
  save();
}

const named = Object.fromEntries([...Object.entries(guardSelectors), ...stewardMandate.map((name, i) => [name, heldSelectors[i]])].map(([k, v]) => [v, k]));
console.log(JSON.stringify({ mode: send ? "sent" : "dry-run", governed, executor, timeLockSec: String(timeLockSec),
  earlyApproval: timeLockSec > metaApproveAboveSec ? "signed meta-tx approve granted (time-lock is over 15 min)" : "none (time-lock is 15 min or less)",
  steward, operator: recovery, schemaActions: wanted, schemaReady,
  grants: grants.map(({ role, selector, actions }) => ({ role, function: named[selector] ?? selector, actions })),
  guardTx: state.guard ?? null, roleTx: state.roles ?? null }, null, 1));
