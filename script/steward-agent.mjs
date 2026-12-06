// Steward: the squad's governance agent. It reads the live config, the worker feed and its own past outcomes, asks the
// model for at most one config change, signs that change with its own key, and the Setup key relays it to the governed
// account unfiltered. The chain decides: inside the Steward's role the change executes; outside it the transaction
// reverts with SignerNotAuthorized(steward). Each outcome is appended to ~/.flashsquad/steward.ndjson and shown to the
// model on its next run, so a rejected change is not proposed again.
// Dry run by default: it still asks the model and simulates the call, so it shows the chain's verdict without sending.
// Usage: node --env-file=.env.flashsquad.local --env-file=.env.workers-ai.local script/steward-agent.mjs [--send] [--allow-disable]
import assert from "node:assert/strict";
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeSync } from "node:fs";
import { readInnerOutcomes } from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, getAddress, http, keccak256, parseAbi, parseAbiParameters } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "./fee-cap.mjs";
import { assertOutboxClear } from "./governed-config-demo.mjs";
import { signModularAction } from "./modular-governance.mjs";
import { modularAbi } from "./modular-scout.mjs";
import { fileHold, heldOnchainEntry, onchainHoldEnabled } from "./steward-hold.mjs";
import { poolGapBps } from "./morpho-edge.mjs";
import { createWorkersAi } from "./scout-route-policy.mjs";
import {
  assertChangeReceipt, buildObservation, clean, decodeStewardRejection, sentTooRecently, encodeProposal, isNoOp, needsOperator, parseProposal, proposalSchema, settlementsFromFeed, squadRequest, stewardSystem,
} from "./steward-policy.mjs";

// RPC errors can carry signed calldata: print a viem error's short message only, and redact any 32-byte-or-longer hex.
process.on("uncaughtException", (error) => {
  const text = error instanceof assert.AssertionError ? error.message : `${error?.name ?? "Error"}: ${error?.shortMessage ?? error?.message ?? ""}`;
  console.error(`Steward stopped. ${text.replace(/0x[0-9a-fA-F]{64,}/g, "0x[redacted]").split("\n")[0]}`);
  process.exit(1);
});

const send = process.argv.includes("--send");
// --operator-approved=<change> clears exactly that change (the held message prints it), e.g. set_pool_approval:alternative:true.
const approved = process.argv.find((a) => a.startsWith("--operator-approved="))?.slice("--operator-approved=".length) ?? null;
assert.ok(!process.argv.includes("--operator-approved"), "Name the change: --operator-approved=<change>, as the held message prints it");
const flag = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const windowMinutes = flag("window-min") ?? "60";
assert.match(windowMinutes, /^\d+$/, "--window-min must be a whole number of minutes");
const windowMs = Number(windowMinutes) * 60_000;
// --request="..." --from=sniper: a message from another squad agent, shown to the model with the rest of its input.
const requests = flag("request") === undefined ? []
  : [squadRequest({ from: flag("from"), text: flag("request"), namespace: process.env.FLASHSQUAD_ENS_NAMESPACE ?? "flashsquad.eth" })];
const home = process.env.HOME;
const keys = JSON.parse(readFileSync(process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`, "utf8"));
assert.ok(/^0x[0-9a-fA-F]{64}$/.test(keys.steward ?? ""), "No steward key: run script/steward-setup.mjs --create-key first");
const historyFile = process.env.FLASHSQUAD_STEWARD_LOG ?? `${home}/.flashsquad/steward.ndjson`;
// One sending run at a time: two runs could both read a clear window and both send.
if (send) {
  const lock = `${historyFile}.lock`;
  const take = () => { const fd = openSync(lock, "wx", 0o600); writeSync(fd, String(process.pid)); closeSync(fd); };
  try { take(); } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const holder = Number(readFileSync(lock, "utf8"));
    let alive = false;
    try { process.kill(holder, 0); alive = true; } catch {}
    assert.ok(!alive, `Another Steward run (pid ${holder}) is sending`);
    // Never cleared automatically: two runs could both see the dead holder and race. One operator clears it.
    assert.ok(process.argv.includes("--clear-stale-lock"), `A stale lock from pid ${holder} remains: rerun with --clear-stale-lock`);
    unlinkSync(lock);
    take();
  }
  process.on("exit", () => { try { unlinkSync(lock); } catch {} });
}
const feedFile = process.env.FLASHSQUAD_TELEMETRY ?? `${home}/.flashsquad/telemetry.ndjson`;
const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const config = json("../demo/morpho-worker.json");
const executorAbi = json("../out/ModularLiquidationExecutor.sol/ModularLiquidationExecutor.json").abi;
const accountAbi = json("../node_modules/@bloxchain/contracts/artifacts/BasicAccount.json").abi;
const errorAbi = [...json("../node_modules/@bloxchain/contracts/abi/EngineBlox.abi.json"), ...json("../node_modules/@bloxchain/contracts/abi/BaseStateMachine.abi.json")]
  .filter((item) => item.type === "error");
const { executor: target, strategyId, salePool, alternativePool } = config.quotePolicy;
const executor = getAddress(target);
const maxFee = BigInt(config.submission.maxFeePerGasWei);

const transport = cappedTransport(http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000, retryCount: 2 }), maxFee);
const client = createPublicClient({ chain: baseSepolia, transport, ccipRead: false });
assert.equal(await client.getChainId(), baseSepolia.id);
const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport });
const [steward, relay] = [wallet(keys.steward), wallet(keys.setup)];

// Observe.
const poolKey = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const poolId = (pool) => keccak256(encodeAbiParameters(parseAbiParameters(poolKey), [pool]));
const read = (functionName, args = []) => client.readContract({ address: executor, abi: modularAbi, functionName, args });
const [governed, manager, policy, saleApproved, alternativeApproved] = await Promise.all([read("governedAccount"),
  client.readContract({ address: executor, abi: parseAbi(["function manager() view returns (address)"]), functionName: "manager" }),
  read("strategy", [strategyId]), read("approvedPools", [strategyId, poolId(salePool)]), read("approvedPools", [strategyId, poolId(alternativePool)])]);
const sqrtPrice = async (pool) => {
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId(pool), 6n]));
  const word = await client.readContract({ address: manager, abi: parseAbi(["function extsload(bytes32) view returns (bytes32)"]), functionName: "extsload", args: [slot] });
  return BigInt(word) & ((1n << 160n) - 1n);
};
const [saleSqrt, alternativeSqrt] = await Promise.all([sqrtPrice(salePool), sqrtPrice(alternativePool)]);
const gapBps = saleSqrt && alternativeSqrt ? poolGapBps({ saleSqrtPriceX96: saleSqrt, alternativeSqrtPriceX96: alternativeSqrt }) : null;
const tail = (path, bytes = 262_144) => {
  if (!existsSync(path)) return "";
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(Math.min(bytes, size));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8");
  } finally { closeSync(fd); }
};
const history = tail(historyFile).split("\n").flatMap((line) => {
  try {
    const { ts, action, change, outcome, error, hash } = JSON.parse(line);
    return action ? [{ ts, action, change, outcome, ...(error ? { error } : {}), ...(hash ? { hash } : {}) }] : [];
  } catch { return []; }
});
const approvals = { sale: saleApproved, alternative: alternativeApproved };
// The model sees the chain's verdicts only: it learns its mandate from them. Its own INVALID answers stay out (seen live:
// fed back, the model copied their empty fields), as do local holds and the SENT line written at broadcast.
const observation = buildObservation({ policy, approvals, gapBps, settlements: settlementsFromFeed(tail(feedFile)),
  history: history.filter(({ outcome }) => outcome === "REJECTED" || outcome === "ALLOWED"), requests });

// Decide.
// gpt-oss-120b, not the workers' Llama 3.3: on the live incident (a pulled pool) Llama 3.3 and Llama 4 Scout proposed a
// split change with a reason that contradicted it; gpt-oss-120b restored the pool. Steward is off the hot path, so its
// seconds of latency cost no liquidation.
const stewardModel = "@cf/openai/gpt-oss-120b";
const ai = createWorkersAi();

assert.ok(ai, "Workers AI is off: set FLASHSQUAD_SCOUT_AI=1 and the Cloudflare credentials");
const answer = await ai({ system: stewardSystem, user: observation, schema: proposalSchema, maxTokens: 2_000, timeoutMs: 60_000, model: stewardModel });
assert.ok(answer, "The model gave no answer (timeout, daily cap, or a malformed reply)");
// A malformed or incoherent answer is never sent; it is recorded, so the model sees its mistake on its next run.
let proposal;
try {
  proposal = parseProposal(answer.result, { strategyId, pools: { sale: salePool, alternative: alternativePool }, split: policy.split });
} catch (error) {
  const entry = { ts: new Date().toISOString(), mode: send ? "sent" : "dry-run", action: clean(answer.result?.action ?? "unknown").slice(0, 40),
    change: { proposed: clean(JSON.stringify({ pool: answer.result?.pool, enabled: answer.result?.enabled, agentsBps: answer.result?.agentsBps, fundedBy: answer.result?.fundedBy })) },
    outcome: "INVALID", error: error.message, ...(requests.length ? { requests } : {}) };
  if (send) appendFileSync(historyFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ observation, ...entry }));
  process.exit(0);
}
const change = proposal.functionName === null ? null
  : { function: proposal.functionName, ...(proposal.pool ? { pool: proposal.pool } : {}), ...(proposal.enabled === undefined ? {} : { enabled: proposal.enabled }),
    ...(proposal.split ? { split: proposal.split } : {}) };
const report = { ts: new Date().toISOString(), mode: send ? "sent" : "dry-run", steward: steward.account.address, version: String(policy.version),
  action: answer.result.action, change, reason: proposal.reason, model: "gpt-oss-120b · Workers AI", ...(requests.length ? { requests } : {}) };
const finish = (fields) => {
  Object.assign(report, fields);
  if (send) appendFileSync(historyFile, `${JSON.stringify(report)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ observation, ...report }));
};
const windowHeld = proposal.functionName === null ? null : send ? sentTooRecently(history, { now: Date.now(), windowMs }) : null;
const held = proposal.functionName === null ? null
  : windowHeld ?? (isNoOp(proposal, { policy, approvals }) ? null : needsOperator(proposal, { approved }));
// FLASHSQUAD_STEWARD_ONCHAIN_HOLD=1 with --send: a change held for the operator is filed on the governed account as a
// pending time-lock request (Steward key, request only) instead of waiting in this log. Only the recovery key can
// approve or cancel it (script/steward-hold-review.mjs). The change window still holds locally, as before.
const fileOnchain = Boolean(held) && !windowHeld && send && onchainHoldEnabled(process.env);
if (proposal.functionName === null) finish({ outcome: "NONE" });
else if (held && !fileOnchain) finish({ outcome: "HELD_LOCALLY", error: held });
else if (isNoOp(proposal, { policy, approvals })) finish({ outcome: "NONE", note: "The proposal matches the current config" });
else if (fileOnchain) {
  const data = encodeProposal(proposal, executorAbi);
  const outbox = process.env.FLASHSQUAD_TX_OUTBOX;
  assert.ok(outbox, "Set FLASHSQUAD_TX_OUTBOX to the workers' outbox before --send");
  await assertOutboxClear(outbox);
  assert.equal((await read("strategy", [strategyId])).version, policy.version, "The policy changed while the Steward was deciding; run it again");
  const { txId, hash } = await fileHold({ client, steward, governed, executor, data, operation: proposal.functionName,
    onBroadcast: (hash) => appendFileSync(historyFile, `${JSON.stringify({ ts: new Date().toISOString(), action: report.action, change, outcome: "SENT", hash })}\n`, { mode: 0o600 }) });
  finish({ ...heldOnchainEntry({ txId, requestTx: hash }), error: held.replace(/rerun with --operator-approved=.*$/, "approve or cancel it with script/steward-hold-review.mjs"),
    explorer: `https://sepolia.basescan.org/tx/${hash}` });
} else {
  // Act: the Steward signs, the relay submits whatever it signed.
  const data = encodeProposal(proposal, executorAbi);
  const envelope = await signModularAction({ context: { client, executor, account: governed }, chain: baseSepolia, wallet: steward,
    data, operation: proposal.functionName, gasLimit: 1_500_000n });
  const tx = { to: governed, data: encodeFunctionData({ abi: accountAbi, functionName: "requestAndApproveExecution", args: [envelope] }) };
  // The guard's verdict on the signed request. The outer call returns only a transaction id, so an allowed request is
  // also run as the executor call itself, from the governed account: a change the executor would refuse is no "allowed".
  const verdict = async (blockNumber) => {
    try {
      await client.call({ ...tx, account: relay.account.address, blockNumber });
    } catch (error) {
      const revert = error.walk?.((cause) => typeof cause?.data === "string")?.data;
      return { outcome: "REJECTED", ...decodeStewardRejection(revert, steward.account.address, errorAbi) };
    }
    try {
      await client.call({ to: executor, data, account: governed, blockNumber, gas: 1_500_000n }); // the envelope's gas limit
      return { outcome: "ALLOWED" };
    } catch {
      return { outcome: "INNER_FAILS" };
    }
  };
  const simulated = await verdict(await client.getBlockNumber()); // both simulations read one block
  if (!send) finish({ simulated: simulated.outcome, ...(simulated.error ? { error: simulated.error } : {}) });
  else if (simulated.outcome === "INNER_FAILS") finish({ outcome: "HELD_LOCALLY", error: "The guard allows it but the executor would refuse it" });
  else {
    const outbox = process.env.FLASHSQUAD_TX_OUTBOX;
    assert.ok(outbox, "Set FLASHSQUAD_TX_OUTBOX to the workers' outbox before --send");
    await assertOutboxClear(outbox); // a version bump under a pending worker plan would fail that plan
    // The model took seconds: if the policy moved meanwhile (an operator, another change), decide again on fresh state.
    assert.equal((await read("strategy", [strategyId])).version, policy.version, "The policy changed while the Steward was deciding; run it again");
    const gas = 2_300_000n;
    const hash = await relay.sendTransaction({ ...tx, gas });
    // Recorded at broadcast, so the window holds even if the receipt wait or a check below fails.
    appendFileSync(historyFile, `${JSON.stringify({ ts: new Date().toISOString(), action: report.action, change, outcome: "SENT", hash })}\n`, { mode: 0o600 });
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    assert.equal(receipt.transactionHash.toLowerCase(), hash.toLowerCase(), "The transaction was replaced");
    const explorer = `https://sepolia.basescan.org/tx/${hash}`;
    if (receipt.status === "success") {
      const inner = readInnerOutcomes(receipt, { abi: executorAbi, address: governed }).map(({ statusName }) => statusName);
      assert.deepEqual(inner, ["COMPLETED"], "The change was accepted but its inner execution did not complete");
      const version = assertChangeReceipt({ receipt, hash, executor, proposal, previousVersion: policy.version, strategyId,
        poolId: proposal.pool ? poolId(proposal.pool === "sale" ? salePool : alternativePool) : null });
      finish({ outcome: "ALLOWED", hash, explorer, versionAfter: String(version) });
    } else {
      assert.ok(receipt.gasUsed < gas, "The transaction ran out of gas, so its revert is not the guard's");
      // No trace API on public RPCs: replay it just before and at its block, both must give the guard's answer.
      const [before, at] = [await verdict(receipt.blockNumber - 1n), await verdict(receipt.blockNumber)];
      assert.ok(before.outcome === "REJECTED" && at.outcome === "REJECTED", "The revert was not the guard's");
      finish({ outcome: "REJECTED", error: before.error, signer: before.signer, hash, explorer });
    }
  }
}
