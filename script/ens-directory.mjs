import { encodeFunctionData, getAddress, parseAbi, parseEventLogs, toHex } from "viem";
import { normalize, packetToBytes } from "viem/ens";
import { executorSniper, modularAbi } from "./modular-scout.mjs";

export const agentRoles = Object.freeze({
  scout: "Compares liquidation routes on the same starting state.",
  risk: "Reviews the selected route and signs its minimum surplus.",
  exec: "Submits the signed liquidation through a governed account.",
  sniper: "Sizes an extra arbitrage leg from the pool gap; it is paid the Scout share when that leg wins.",
});
// The roles every executor pays on-chain. Sniper is paid on-chain only by an executor with a Sniper payee;
// on an older executor Scout forwards its share instead.
export const paidRoles = Object.freeze(["scout", "risk", "exec"]);

export async function resolveAgentDirectory(client, namespace) {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  return Object.fromEntries(await Promise.all(Object.keys(agentRoles).map(async (role) => {
    const name = normalize(`${role}.${namespace}`);
    const [address, context, web] = await Promise.all([
      client.getEnsAddress({ name, blockNumber }),
      client.getEnsText({ name, key: "agent-context", blockNumber }),
      client.getEnsText({ name, key: "agent-endpoint[web]", blockNumber }),
    ]);
    return [role, { name, address, context, web }];
  })));
}

const recipientsAbi = parseAbi(["function recipients() view returns (address scout, address risk, address executor, address treasury)"]);

// Refuse to run unless each agent's ENS name resolves to the address the executor pays.
export async function verifyAgentIdentity({ ensClient, client, executor, namespace }) {
  const [directory, [scout, risk, exec]] = await Promise.all([
    resolveAgentDirectory(ensClient, namespace),
    client.readContract({ address: executor, abi: recipientsAbi, functionName: "recipients" }),
  ]);
  const sniper = await executorSniper(client, executor);
  const paid = { scout, risk, exec, ...(sniper && { sniper }) };
  for (const role of Object.keys(paid)) {
    const { name, address } = directory[role];
    if (!address || getAddress(address) !== getAddress(paid[role])) {
      throw new Error(`${name} resolves to ${address ?? "nothing"}, but the executor pays ${role} at ${paid[role]}`);
    }
  }
  return directory;
}

const settledAbi = parseAbi([
  "event PlanSettled(bytes32 indexed strategyId,uint64 version,address indexed borrower,uint256 principal,uint256 debt,uint256 donation,uint256 netSurplus,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)",
]);
const sniperPaidAbi = parseAbi(["event SniperPaid(bytes32 indexed strategyId,address indexed sniper,uint256 amount)"]);
// The executor's SniperPaid event in a settlement, if it paid the Sniper there.
const sniperPaidIn = (receipt, executor) => parseEventLogs({ abi: sniperPaidAbi, eventName: "SniperPaid",
  logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(executor)) });
const resolverAbi = parseAbi(["function setText(bytes name,string key,string value)", "function multicall(bytes[] data) returns(bytes[])"]);
// Amounts are keyed by chain and payout token, so totals in different assets never mix (and legacy unkeyed totals are not reused).
export const trackRecordKeys = (chainId, token) => ["flashsquad.last-settlement", "flashsquad.settlements",
  `flashsquad.earned:${chainId}:${token.toLowerCase()}`, `flashsquad.lp-donated:${chainId}:${token.toLowerCase()}`];

export const winnerKey = (chainId, settlement) => `flashsquad.winner:${chainId}:${settlement.toLowerCase()}`;
export const payoutKey = (chainId, settlement) => `flashsquad.payout:${chainId}:${settlement.toLowerCase()}`;
const setText = (name, key, value) => encodeFunctionData({
  abi: resolverAbi, functionName: "setText", args: [toHex(packetToBytes(name)), key, String(value)] });
const total = (text) => /^\d+$/.test(text ?? "") ? BigInt(text) : 0n;
// The agent credited with a win: the deterministic baseline is Scout's own path.
const creditedRole = (winner) => (winner === "sniper" ? "sniper" : "scout");

// Adds one settlement to each paid agent's ENS track record and, when the winner is known, names it: the settlement's
// winner record on Scout's name, and a win on the credited agent's name. Totals are read back from ENS, so a missed write
// is not retried. A Sniper win is written on sniper.<namespace> only if that name resolves.
export async function recordSettlement({ ensClient, wallet, namespace, receipt, client, winner }) {
  const [settled] = parseEventLogs({ abi: settledAbi, eventName: "PlanSettled", logs: receipt.logs });
  if (!settled) throw new Error("No PlanSettled event in the settlement receipt");
  const { eachAgent, donation, strategyId } = settled.args;
  const [chainId, { loan }] = await Promise.all([client.getChainId(), client.readContract({ address: settled.address,
    abi: modularAbi, functionName: "strategy", args: [strategyId], blockNumber: receipt.blockNumber })]);
  const keys = trackRecordKeys(chainId, loan);
  // When the executor paid the Sniper in this settlement, the Sniper earned the Scout share and Scout earned nothing.
  const sniperPaid = sniperPaidIn(receipt, settled.address).length > 0;
  const roles = sniperPaid ? [...paidRoles, "sniper"] : paidRoles;
  const calls = await Promise.all(roles.map(async (role) => {
    const name = normalize(`${role}.${namespace}`);
    const [, count, earned, donated] = await Promise.all(keys.map((key) => ensClient.getEnsText({ name, key })));
    const share = sniperPaid && role === "scout" ? 0n : eachAgent;
    const values = [receipt.transactionHash, total(count) + 1n, total(earned) + share, total(donated) + donation];
    return keys.map((key, index) => encodeFunctionData({
      abi: resolverAbi, functionName: "setText", args: [toHex(packetToBytes(name)), key, String(values[index])],
    }));
  }));
  if (winner) {
    const scoutName = normalize(`scout.${namespace}`);
    const credited = normalize(`${creditedRole(winner)}.${namespace}`);
    const discoverable = creditedRole(winner) === "scout" || await ensClient.getEnsAddress({ name: credited });
    calls.push([setText(scoutName, winnerKey(chainId, receipt.transactionHash), winner)]);
    if (discoverable) {
      const wins = await ensClient.getEnsText({ name: credited, key: "flashsquad.wins" });
      calls.push([setText(credited, "flashsquad.last-win", receipt.transactionHash), setText(credited, "flashsquad.wins", total(wins) + 1n)]);
    }
  }
  return writeRecords({ ensClient, wallet, namespace, calls: calls.flat() });
}

async function writeRecords({ ensClient, wallet, namespace, calls }) {
  const resolver = await ensClient.getEnsResolver({ name: normalize(`scout.${namespace}`) });
  const hash = await wallet.writeContract({ address: resolver, abi: resolverAbi, functionName: "multicall", args: [calls] });
  const written = await ensClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (written.status !== "success") throw new Error(`ENS track-record write reverted (${hash})`);
  return hash;
}

// Records a paid forward: its transaction on the Sniper's name (keyed by the settlement), the amount Sniper received,
// and the amount Scout forwarded, both per chain and payout token.
export async function recordPayout({ ensClient, wallet, namespace, chainId, payout }) {
  const sniper = normalize(`sniper.${namespace}`);
  const scout = normalize(`scout.${namespace}`);
  const token = payout.token.toLowerCase();
  const [received, forwarded] = await Promise.all([
    ensClient.getEnsText({ name: sniper, key: `flashsquad.received:${chainId}:${token}` }),
    ensClient.getEnsText({ name: scout, key: `flashsquad.forwarded:${chainId}:${token}` }),
  ]);
  return writeRecords({ ensClient, wallet, namespace, calls: [
    setText(sniper, payoutKey(chainId, payout.settlement), payout.hash),
    setText(sniper, `flashsquad.received:${chainId}:${token}`, total(received) + BigInt(payout.amount)),
    setText(scout, `flashsquad.forwarded:${chainId}:${token}`, total(forwarded) + BigInt(payout.amount)),
  ] });
}

const transferAbi = parseAbi(["event Transfer(address indexed from,address indexed to,uint256 value)"]);


// Traces one settlement from public data: both agents' ENS names, the winner named in ENS, that the executor paid the
// ENS Scout address, and for a Sniper win that the forward recorded in ENS moved exactly eachAgent from Scout to Sniper.
export async function traceSettlement({ ensClient, client, namespace, settlement }) {
  const [directory, chainId, receipt] = await Promise.all([resolveAgentDirectory(ensClient, namespace), client.getChainId(),
    client.getTransactionReceipt({ hash: settlement })]);
  const [settled] = parseEventLogs({ abi: settledAbi, eventName: "PlanSettled", logs: receipt.logs });
  if (receipt.status !== "success" || !settled) throw new Error("The transaction is not a successful settlement");
  const [{ loan }, [paidScout]] = await Promise.all([
    client.readContract({ address: settled.address, abi: modularAbi, functionName: "strategy", args: [settled.args.strategyId], blockNumber: receipt.blockNumber }),
    client.readContract({ address: settled.address, abi: recipientsAbi, functionName: "recipients", blockNumber: receipt.blockNumber }),
  ]);
  const winner = await ensClient.getEnsText({ name: directory.scout.name, key: winnerKey(chainId, settlement) });
  const scoutPaid = Boolean(directory.scout.address) && getAddress(directory.scout.address) === getAddress(paidScout);
  const trace = { settlement, chainId, winner, agents: directory, eachAgent: settled.args.eachAgent, token: loan, scoutPaid };
  const [sniperPaid, ...extra] = sniperPaidIn(receipt, settled.address);
  if (sniperPaid) {
    // Paid in the settlement itself: the Sniper won, the event names its ENS address and eachAgent, and the executor
    // moved exactly that amount of the payout token to it.
    const sniper = directory.sniper.address && getAddress(directory.sniper.address);
    const moved = parseEventLogs({ abi: transferAbi, eventName: "Transfer",
      logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(loan)) })
      .filter(({ args }) => args.from === getAddress(settled.address) && args.to === sniper);
    const verified = winner === "sniper" && scoutPaid && extra.length === 0 && Boolean(sniper)
      && sniperPaid.args.sniper === sniper && sniperPaid.args.amount === settled.args.eachAgent
      && moved.length === 1 && moved[0].args.value === settled.args.eachAgent;
    return { ...trace, payout: { hash: settlement, onchain: true, verified }, verified };
  }
  if (winner !== "sniper") return { ...trace, verified: ["baseline", "scout"].includes(winner) && scoutPaid };
  // An executor with a Sniper payee pays a Sniper win itself: a Scout forward never stands in for that payment.
  if (await executorSniper(client, settled.address, receipt.blockNumber)) return { ...trace, verified: false, payout: null };
  const forward = directory.sniper.address && await ensClient.getEnsText({ name: directory.sniper.name, key: payoutKey(chainId, settlement) });
  if (!forward) return { ...trace, verified: false, payout: null };
  const paid = await client.getTransactionReceipt({ hash: forward });
  // The forward must come after the settlement and move exactly one eachAgent from Scout, all of it to Sniper.
  const after = paid.blockNumber > receipt.blockNumber
    || (paid.blockNumber === receipt.blockNumber && paid.transactionIndex > receipt.transactionIndex);
  const fromScout = parseEventLogs({ abi: transferAbi, eventName: "Transfer",
    logs: paid.logs.filter((log) => getAddress(log.address) === getAddress(loan)) })
    .filter(({ args }) => args.from === getAddress(paidScout));
  const moved = paid.status === "success" && after && fromScout.length === 1
    && fromScout[0].args.to === getAddress(directory.sniper.address) && fromScout[0].args.value === settled.args.eachAgent;
  return { ...trace, payout: { hash: forward, verified: moved }, verified: scoutPaid && moved };
}

// Runs writes one at a time without making the caller wait; a failed write is reported, never thrown.
export function createTrackRecorder(write, report) {
  let queue = Promise.resolve();
  return (hash) => {
    queue = queue.then(() => write(hash))
      .then((hash) => report({ status: "ENS_TRACK_RECORD", hash }))
      .catch((error) => report({ status: "ENS_TRACK_RECORD_FAILED", error: error.shortMessage ?? error.message }));
    return queue;
  };
}
