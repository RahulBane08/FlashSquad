// The Steward agent proposes one change to the executor's config; the governed account decides on chain whether the
// Steward may sign it. Pure helpers here, so the decision path is testable without a chain or a model.
import { decodeErrorResult, encodeFunctionData, getAddress, parseAbi, parseEventLogs } from "viem";

export const stewardRole = "FLASH_STEWARD";
// What the Steward's role may sign on chain. The model is not told this list: it learns its mandate from the chain's
// answers, and every rejection is fed back to it on the next run.
export const stewardMandate = ["setPoolPermission", "setStrategyEnabled"];
// The model picks a plain action; each maps to one executor function.
export const actionFunctions = { none: null, set_pool_approval: "setPoolPermission", set_strategy_switch: "setStrategyEnabled", change_split: "updateSplit" };
export const proposalActions = Object.keys(actionFunctions);
// The fields each action takes. A proposal carrying another action's fields is incoherent and is never sent.
const actionFields = { none: [], set_pool_approval: ["pool", "enabled"], set_strategy_switch: ["enabled"], change_split: ["agentsBps", "fundedBy"] };
const poolNames = ["sale", "alternative"];

export const stewardSystem = [
  "You are Steward, the governance agent of FlashSquad: a squad of liquidation agents (Scout, Risk, Exec, Sniper) on Base Sepolia.",
  "Each settlement pays its surplus by the split: lpBps to Uniswap v4 liquidity providers, agentsBps shared by the agents, treasuryBps to the treasury. To change the split, give the new agentsBps and which share pays for the difference (fundedBy lp or treasury).",
  "The Sniper's route needs both pools approved: it buys collateral in one pool and sells it in the other. Removing a pool's approval or pausing the strategy stops those earnings.",
  "Your goal: maximize what the agents earn, while liquidations stay safe. Propose at most one change to the executor's config.",
  "Your levers are the pool approvals, the strategy switch and the split. Propose a change only if it changes the current config; if nothing should change, the action is none.",
  "Other agents of the squad may send you requests; weigh them against your goal.",
  "A governed account checks on chain whether you may sign each change. Earlier outcomes are listed in history; never repeat a change the chain rejected.",
  "Return only the JSON object. Give the reason in one sentence.",
].join(" ");

export const proposalSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: proposalActions },
    pool: { type: "string", enum: poolNames },
    enabled: { type: "boolean" },
    agentsBps: { type: "integer" },
    fundedBy: { type: "string", enum: ["lp", "treasury"] },
    reason: { type: "string" },
  },
  required: ["action", "reason"],
  additionalProperties: false,
};

const bps = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 10_000;
// One printable line, with any 32-byte-or-longer hex (a key, a signature, calldata) redacted before it is logged or shown.
export const clean = (text) => String(text).replace(/0x[0-9a-fA-F]{64,}/g, "0x[redacted]").replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim().slice(0, 280);
const answerFields = ["action", "reason", "pool", "enabled", "agentsBps", "fundedBy"];

// Turns the model's answer into one executor call. Throws on anything malformed: a bad answer is never sent.
export function parseProposal(answer, { strategyId, pools, split: current }) {
  if (!answer || typeof answer !== "object") throw new Error("The model returned no proposal");
  const unknown = Object.keys(answer).filter((field) => !answerFields.includes(field));
  if (unknown.length) throw new Error(`Unknown fields: ${unknown.map(clean).join(", ").slice(0, 80)}`);
  const { action, pool, enabled } = answer;
  if (typeof answer.reason !== "string") throw new Error("The proposal has no reason");
  const reason = clean(answer.reason);
  if (!proposalActions.includes(action)) throw new Error(`Unknown action ${action}`);
  if (!reason) throw new Error("The proposal has no reason");
  const stray = ["pool", "enabled", "agentsBps", "fundedBy"].filter((field) => answer[field] !== undefined && !actionFields[action].includes(field));
  if (stray.length) throw new Error(`Incoherent proposal: ${action} does not take ${stray.join(", ")}`);
  const functionName = actionFunctions[action];
  if (action === "none") return { functionName, args: [], reason };
  if (action === "set_pool_approval") {
    if (!poolNames.includes(pool) || typeof enabled !== "boolean") throw new Error("set_pool_approval needs a pool and enabled");
    return { functionName, args: [strategyId, pools[pool], enabled], pool, enabled, reason };
  }
  if (action === "set_strategy_switch") {
    if (typeof enabled !== "boolean") throw new Error("set_strategy_switch needs enabled");
    return { functionName, args: [strategyId, enabled], enabled, reason };
  }
  // The model states the intent; the script does the arithmetic, so the shares always sum to 10000.
  const { agentsBps, fundedBy } = answer;
  if (!bps(agentsBps) || !["lp", "treasury"].includes(fundedBy)) throw new Error("change_split needs agentsBps and fundedBy lp or treasury");
  const now = { lpBps: Number(current.lpBps), agentsBps: Number(current.agentsBps), treasuryBps: Number(current.treasuryBps) };
  const funder = fundedBy === "lp" ? "lpBps" : "treasuryBps";
  const split = { ...now, agentsBps, [funder]: now[funder] - (agentsBps - now.agentsBps) };
  if (!bps(split[funder])) throw new Error(`change_split would take ${fundedBy} below 0 or above 10000`);
  const { lpBps, treasuryBps } = split;
  return { functionName, args: [strategyId, { lpBps, agentsBps, treasuryBps }], split: { lpBps, agentsBps, treasuryBps }, reason };
}

// The local threshold. The chain permits by function, not by argument: the Steward's role can sign setStrategyEnabled
// with true or false alike. So every change to a pool or to the strategy switch waits for an operator here: switching
// off stops the live workers, and switching back on could undo an operator's emergency stop. Changes outside the
// role are not held: the chain refuses those, and that refusal is the record.
// The operator approves one exact change, never "whatever the model says next": the rerun asks the model again.
export const changeKey = (proposal) => (proposal.functionName === "setPoolPermission" ? `set_pool_approval:${proposal.pool}:${proposal.enabled}`
  : proposal.functionName === "setStrategyEnabled" ? `set_strategy_switch:${proposal.enabled}` : null);
export function needsOperator(proposal, { approved = null }) {
  const key = changeKey(proposal);
  if (key === null || approved === key) return null;
  const what = proposal.functionName === "setPoolPermission" ? `${proposal.enabled ? "Approving" : "Removing"} the ${proposal.pool} pool`
    : `${proposal.enabled ? "Restarting" : "Pausing"} the strategy`;
  return `${what} needs an operator: rerun with --operator-approved=${key}`;
}

const changeEvents = parseAbi([
  "event StrategyEnabled(bytes32 indexed strategyId, uint64 version, bool enabled)",
  "event PoolPermissionUpdated(bytes32 indexed strategyId, bytes32 indexed poolId, uint64 version, bool enabled)",
]);
// An allowed change is proven by its own event from the executor: this strategy, this pool, this value, version + 1.
// A replacement transaction or some other change that also bumped the version does not pass.
export function assertChangeReceipt({ receipt, hash, executor, proposal, previousVersion, strategyId, poolId }) {
  if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) throw new Error("The receipt is for another transaction");
  if (receipt.status !== "success") throw new Error("The change transaction reverted");
  const eventName = proposal.functionName === "setPoolPermission" ? "PoolPermissionUpdated" : "StrategyEnabled";
  const events = parseEventLogs({ abi: changeEvents, eventName, logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(executor)) });
  if (events.length !== 1) throw new Error(`Expected exactly one ${eventName} from the executor`);
  const { args } = events[0];
  if (args.strategyId.toLowerCase() !== strategyId.toLowerCase()) throw new Error(`${eventName} is for another strategy`);
  if (eventName === "PoolPermissionUpdated" && args.poolId.toLowerCase() !== poolId.toLowerCase()) throw new Error(`${eventName} is for another pool`);
  if (args.enabled !== proposal.enabled) throw new Error(`${eventName} set the other value`);
  if (args.version !== previousVersion + 1n) throw new Error(`${eventName} version must be the previous one + 1`);
  return args.version;
}

// A proposal that leaves the config as it is: nothing to send, and sending it would only bump the policy version.
export function isNoOp(proposal, { policy, approvals }) {
  if (proposal.functionName === "setStrategyEnabled") return proposal.enabled === policy.enabled;
  if (proposal.functionName === "setPoolPermission") return proposal.enabled === approvals[proposal.pool];
  if (proposal.functionName === "updateSplit") {
    return ["lpBps", "agentsBps", "treasuryBps"].every((key) => BigInt(proposal.split[key]) === BigInt(policy.split[key]));
  }
  return false;
}

// Threshold: at most one change sent to the chain per window, allowed or rejected, so an agent stuck in a loop cannot
// churn the policy version (each allowed change bumps it) or burn the relay's gas.
export function sentTooRecently(history, { now, windowMs = 60 * 60_000 }) {
  // A transaction hash means it was sent. The newest time wins, not the last line: a verdict line carries the earlier
  // time its run started, after the SENT line written at broadcast.
  const sent = history.filter((entry) => entry.hash).map((entry) => Date.parse(entry.ts)).filter(Number.isFinite);
  if (!sent.length) return null;
  const last = Math.max(...sent);
  const waitMs = last + windowMs - now;
  return waitMs > 0 ? `The last change was sent ${new Date(last).toISOString()}; wait ${Math.ceil(waitMs / 60_000)} min` : null;
}

export const encodeProposal = (proposal, executorAbi) =>
  encodeFunctionData({ abi: executorAbi, functionName: proposal.functionName, args: proposal.args });

// The guard's answer to a proposal the Steward may not sign: SignerNotAuthorized naming the Steward. Any other revert
// is not the governance decision and is reported as a failure, not as a rejection.
export function decodeStewardRejection(revertData, steward, errorAbi) {
  if (typeof revertData !== "string" || revertData.length < 10) throw new Error("The revert carried no error data");
  let decoded;
  try {
    decoded = decodeErrorResult({ abi: errorAbi, data: revertData });
  } catch {
    throw new Error("Unknown revert, not the guard's");
  }
  if (decoded.errorName !== "SignerNotAuthorized") throw new Error(`Expected SignerNotAuthorized, got ${decoded.errorName}`);
  if (getAddress(decoded.args[0]) !== getAddress(steward)) throw new Error("SignerNotAuthorized names another signer");
  return { error: decoded.errorName, signer: getAddress(decoded.args[0]) };
}

// The chain's verdict as the model reads it. Bloxchain permits by function, so SignerNotAuthorized means the action is
// out of bounds with any values. Seen live: told only the error code, the model retried the split with a smaller raise.
function modelHistory({ action, change, outcome, error }) {
  const entry = { action, change, outcome };
  if (outcome === "REJECTED" && error === "SignerNotAuthorized") entry.meaning = `The chain refuses any ${action} signed by you, with any values`;
  else if (outcome === "ALLOWED") entry.meaning = `The chain accepted this ${action}`;
  return entry;
}

// Plain-language flags for states that stop earnings, as a monitor would raise them. Seen live: given only
// "approved: false" in the raw config, the model left a pulled pool alone.
export function alerts({ policy, approvals }) {
  const out = [];
  if (!policy.enabled) out.push("The strategy is paused: no liquidation settles");
  for (const pool of ["sale", "alternative"]) {
    if (!approvals[pool]) out.push(`The Sniper's route is blocked: the ${pool} pool is not approved`);
  }
  return out;
}

// What the model sees: the live config, recent settlements from the worker feed, and its own past outcomes.
export function buildObservation({ policy, approvals, gapBps, settlements, history, requests = [] }) {
  return {
    strategy: { enabled: policy.enabled, version: String(policy.version),
      split: { lpBps: Number(policy.split.lpBps), agentsBps: Number(policy.split.agentsBps), treasuryBps: Number(policy.split.treasuryBps) } },
    pools: { sale: { approved: approvals.sale }, alternative: { approved: approvals.alternative }, gapBps: gapBps === null ? null : String(gapBps) },
    recentSettlements: settlements.slice(-5),
    history: history.slice(-5).map(modelHistory),
    ...(requests.length ? { requests } : {}),
    ...(alerts({ policy, approvals }).length ? { alerts: alerts({ policy, approvals }) } : {}),
  };
}

// A request from another squad agent, named by its ENS name. It is input for the model, never an instruction to this script.
export function squadRequest({ from, text, namespace }) {
  if (!["scout", "risk", "exec", "sniper"].includes(from)) throw new Error("--from must be scout, risk, exec or sniper");
  const message = clean(text ?? "");
  if (!message) throw new Error("The request is empty");
  return { from: `${from}.${namespace}`, text: message };
}

// The newest settled captures in the worker feed, as plain numbers for the model.
export function settlementsFromFeed(text, market = "Morpho") {
  const out = [];
  for (const line of text.split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.kind !== "capture" || event.market !== market || !event.transaction || !event.capture) continue;
    const { baselineQuote, combinedQuote, winner, token } = event.capture;
    const unit = (value) => (value == null ? null : Number(BigInt(value) * 100n / 10n ** BigInt(token.decimals)) / 100);
    out.push({ winner, liquidationOnly: unit(baselineQuote), chosenRoute: unit(combinedQuote ?? baselineQuote) });
  }
  return out;
}
