import { encodeFunctionData, getAddress, parseAbi, parseEventLogs, toHex } from "viem";
import { normalize, packetToBytes } from "viem/ens";
import { modularAbi } from "./modular-scout.mjs";

export const agentRoles = Object.freeze({
  scout: "Compares liquidation routes on the same starting state.",
  risk: "Reviews the selected route and signs its minimum surplus.",
  exec: "Submits the signed liquidation through a governed account.",
});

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
  const paid = { scout, risk, exec };
  for (const role of Object.keys(agentRoles)) {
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
const resolverAbi = parseAbi(["function setText(bytes name,string key,string value)", "function multicall(bytes[] data) returns(bytes[])"]);
// Amounts are keyed by chain and payout token, so totals in different assets never mix (and legacy unkeyed totals are not reused).
export const trackRecordKeys = (chainId, token) => ["flashsquad.last-settlement", "flashsquad.settlements",
  `flashsquad.earned:${chainId}:${token.toLowerCase()}`, `flashsquad.lp-donated:${chainId}:${token.toLowerCase()}`];

// Adds one settlement to each agent's ENS track record. Totals are read back from ENS, so a missed write is not retried.
export async function recordSettlement({ ensClient, wallet, namespace, receipt, client }) {
  const [settled] = parseEventLogs({ abi: settledAbi, eventName: "PlanSettled", logs: receipt.logs });
  if (!settled) throw new Error("No PlanSettled event in the settlement receipt");
  const { eachAgent, donation, strategyId } = settled.args;
  const [chainId, { loan }] = await Promise.all([client.getChainId(), client.readContract({ address: settled.address,
    abi: modularAbi, functionName: "strategy", args: [strategyId], blockNumber: receipt.blockNumber })]);
  const keys = trackRecordKeys(chainId, loan);
  const total = (text) => /^\d+$/.test(text ?? "") ? BigInt(text) : 0n;
  const calls = await Promise.all(Object.keys(agentRoles).map(async (role) => {
    const name = normalize(`${role}.${namespace}`);
    const [, count, earned, donated] = await Promise.all(keys.map((key) => ensClient.getEnsText({ name, key })));
    const values = [receipt.transactionHash, total(count) + 1n, total(earned) + eachAgent, total(donated) + donation];
    return keys.map((key, index) => encodeFunctionData({
      abi: resolverAbi, functionName: "setText", args: [toHex(packetToBytes(name)), key, String(values[index])],
    }));
  }));
  const resolver = await ensClient.getEnsResolver({ name: normalize(`scout.${namespace}`) });
  const hash = await wallet.writeContract({ address: resolver, abi: resolverAbi, functionName: "multicall", args: [calls.flat()] });
  const written = await ensClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (written.status !== "success") throw new Error(`ENS track-record write reverted (${hash})`);
  return hash;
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
