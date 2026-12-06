// On-chain hold for the Steward's sensitive changes (Bloxchain time-lock): pure helpers shared by
// steward-hold-setup.mjs, steward-agent.mjs and steward-hold-review.mjs.
// A change the Steward's thresholds would hold for an operator is filed on the governed account as a pending
// time-lock request (executeWithTimeLock, Steward key). Only the operator (the recovery key, on the Mac) can approve
// or cancel it. Routine changes keep today's path: the Steward signs, the relay submits requestAndApproveExecution.
import { readFileSync } from "node:fs";
import { GUARD_CONTROLLER_FUNCTION_SELECTORS as g, TxAction, TxStatus } from "@bloxchain/sdk";
import { getAddress, keccak256, parseEventLogs, stringToHex } from "viem";

export const holdRequesterRole = "FLASH_STEWARD_HOLD"; // the Steward key, request only
export const holdReviewerRole = "FLASH_HOLD_REVIEWER"; // the recovery key, approve or cancel
// The chain refuses one role holding both the signer and the broadcaster side of a meta-tx (ConflictingMetaTxPermissions),
// so a signed early approval is submitted by the Setup key from its own role, which can do nothing else.
export const holdRelayRole = "FLASH_HOLD_RELAY";
export const metaApproveAboveSec = 15n * 60n; // a longer time-lock also gets a signed early approval

export const bitmap = (actions) => actions.reduce((bits, action) => bits | (1 << action), 0);

// The actions a held selector's schema must support: today's signed path plus the time-lock path.
export const heldSchemaActions = (timeLockSec) => [
  TxAction.EXECUTE_TIME_DELAY_REQUEST, TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL,
  TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE,
  ...(BigInt(timeLockSec) > metaApproveAboveSec ? [TxAction.SIGN_META_APPROVE, TxAction.EXECUTE_META_APPROVE] : []),
];

// Every grant the hold needs, as { role, selector, actions }. The Steward may only request; the operator may only
// approve and cancel; the relay may only submit an approval the operator signed. No existing role is touched.
export function holdGrants({ heldSelectors, timeLockSec }) {
  const meta = BigInt(timeLockSec) > metaApproveAboveSec;
  const request = [TxAction.EXECUTE_TIME_DELAY_REQUEST];
  const review = [TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL,
    ...(meta ? [TxAction.SIGN_META_APPROVE] : [])];
  const relay = [TxAction.EXECUTE_META_APPROVE];
  return [
    { role: holdRequesterRole, selector: g.EXECUTE_WITH_TIMELOCK_SELECTOR, actions: request },
    ...heldSelectors.map((selector) => ({ role: holdRequesterRole, selector, actions: request })),
    { role: holdReviewerRole, selector: g.APPROVE_TIMELOCK_EXECUTION_SELECTOR, actions: [TxAction.EXECUTE_TIME_DELAY_APPROVE] },
    { role: holdReviewerRole, selector: g.CANCEL_TIMELOCK_EXECUTION_SELECTOR, actions: [TxAction.EXECUTE_TIME_DELAY_CANCEL] },
    ...(meta ? [{ role: holdReviewerRole, selector: g.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR, actions: [TxAction.SIGN_META_APPROVE] }] : []),
    ...heldSelectors.map((selector) => ({ role: holdReviewerRole, selector, actions: review })),
    ...(meta ? [g.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR, ...heldSelectors].map((selector) => ({ role: holdRelayRole, selector, actions: relay })) : []),
  ];
}

// Approve directly once the time-lock has passed; before that only a signed early approval can, and only if granted.
export function approvePath({ releaseTime, now, timeLockSec }) {
  if (BigInt(now) >= BigInt(releaseTime)) return "direct";
  if (BigInt(timeLockSec) > metaApproveAboveSec) return "meta";
  return null;
}

const statusNames = Object.fromEntries(Object.entries(TxStatus).map(([name, value]) => [value, name]));
export const statusName = (status) => statusNames[Number(status)] ?? `UNKNOWN(${status})`;

// The pending requests that are the Steward's: on this executor, for a held selector. Others are listed apart.
export function pendingHolds(records, { executor, heldSelectors, requester }) {
  const held = new Set(heldSelectors.map((selector) => selector.toLowerCase()));
  return records.filter((record) => Number(record.status) === TxStatus.PENDING
    && (requester === undefined || record.params.requester.toLowerCase() === requester.toLowerCase())
    && record.params.target.toLowerCase() === executor.toLowerCase()
    && held.has(record.params.executionSelector.toLowerCase()));
}

// The line the agent prints and logs when it files a hold. A requestTx hash counts as "sent" for the change window.
export const heldOnchainEntry = ({ txId, requestTx }) => ({ outcome: "HELD_ONCHAIN", txId: String(txId), requestTx, hash: requestTx });

export const onchainHoldEnabled = (env) => env.FLASHSQUAD_STEWARD_ONCHAIN_HOLD === "1";

const artifact = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const accountAbi = artifact("../node_modules/@bloxchain/contracts/artifacts/BasicAccount.json").abi;
export const transactionEventAbi = artifact("../node_modules/@bloxchain/contracts/abi/EngineBlox.abi.json").filter((item) => item.name === "TransactionEvent");

// Files one change as a pending time-lock request, sent by the Steward key itself (the guard checks the sender's role).
// The executor must accept the change as the governed account would run it now, and the guard must accept the request,
// before anything is broadcast. Returns the request's txId once its TransactionEvent says PENDING.
export async function fileHold({ client, steward, governed, executor, data, operation, gasLimit = 1_500_000n, onBroadcast = () => {} }) {
  await client.call({ to: executor, data, account: governed, gas: gasLimit });
  const request = { address: governed, abi: accountAbi, functionName: "executeWithTimeLock", account: steward.account,
    args: [executor, 0n, data.slice(0, 10), `0x${data.slice(10)}`, gasLimit, keccak256(stringToHex(operation))] };
  await client.simulateContract(request);
  const hash = await steward.writeContract({ ...request, gas: 1_200_000n });
  onBroadcast(hash); // recorded at broadcast, so the change window holds even if the wait below fails
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== "success") throw new Error("The hold request reverted");
  const events = parseEventLogs({ abi: transactionEventAbi, eventName: "TransactionEvent",
    logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(governed)) });
  if (events.length !== 1 || Number(events[0].args.status) !== TxStatus.PENDING) throw new Error("The hold request did not leave one PENDING transaction");
  return { txId: events[0].args.txId, hash };
}

// The schema keeps every action it supports today and gains the hold actions: never narrowed.
export function unionActions(bitmap, wanted) {
  const live = Array.from({ length: 32 }, (_, action) => action).filter((action) => (BigInt(bitmap) >> BigInt(action)) & 1n);
  return [...new Set([...live, ...wanted])].sort((a, b) => a - b);
}
