// The Bloxchain review-before-settle flow for the Steward, read from the governed account's TransactionEvent log (Base Sepolia).
// A Steward request is PENDING until the operator cancels or approves it. Rows reuse the Steward activity kinds.
import { createPublicClient, http, parseAbiItem } from "viem";
import { baseSepolia } from "viem/chains";

export const governedAccount = "0xFFf7977538331AF5fFDDd65cA99dC6B3bc3c0234";
export const stewardAddress = "0xa24EB36e339F9547e92dd6b2B0484c2fffF4d721";
// The request of txId 62 is in block 68,145,706; start 1,000 blocks earlier.
export const holdsFirstBlock = 68_144_706n;
const chunk = 10_000n;
const event = parseAbiItem("event TransactionEvent(uint256 indexed txId, bytes4 indexed functionHash, uint8 status, address indexed requester, address target, bytes32 operationType, bytes32 resultHash)");
// EngineBlox.TxStatus: UNDEFINED, PENDING, EXECUTING, PROCESSING_PAYMENT, CANCELLED, COMPLETED, FAILED.
const pending = 1, cancelled = 4, completed = 5;
const rowLimit = 40;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const order = (a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex;

export const emptyHolds = () => ({ cursor: null, ids: [], rows: [] });

// state: { ids: txIds the Steward requested, rows }. logs: decoded TransactionEvent logs with a `timestamp` (unix seconds).
// Only the Steward's requests start a hold; a later cancel or approval is shown only for a request already held.
// The two config calls the Steward may request: setPoolPermission and setStrategyEnabled on the executor.
export const heldSelectors = Object.freeze(["0xbd8fdac4", "0x04868df0"]);

export function applyHoldLogs(state, logs, steward = stewardAddress) {
  const ids = new Set(state.ids);
  const rows = new Map(state.rows.map((row) => [row.id, row]));
  for (const log of [...logs].sort(order)) {
    const { txId, status, requester } = log.args;
    const id = `${log.transactionHash}-${log.logIndex}`;
    const key = String(txId);
    const at = new Date(Number(log.timestamp) * 1000).toISOString();
    if (status === pending && same(requester, steward) && heldSelectors.includes(String(log.args.functionHash).toLowerCase())) {
      ids.add(key);
      rows.set(id, { id, ts: at, agent: "steward", kind: "steward_held", message: `Steward change held on chain for review (#${key})`, tx_hash: log.transactionHash });
    } else if (ids.has(key) && status === cancelled) {
      rows.set(id, { id, ts: at, agent: "steward", kind: "steward_held", message: `Operator cancelled held change #${key}`, tx_hash: log.transactionHash });
    } else if (ids.has(key) && status === completed) {
      rows.set(id, { id, ts: at, agent: "steward", kind: "steward_allowed", message: `Operator approved held change #${key}`, tx_hash: log.transactionHash });
    }
  }
  return { ...state, ids: [...ids], rows: [...rows.values()].sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, rowLimit) };
}

// Activity rows for the feed (without the internal id).
export const holdActivity = (state) => (state?.rows ?? []).map(({ id, ...row }) => row);

// Returns (state) => next state, scanning up to `budget` chunks from the state's cursor to the safe head.
// It throws on any RPC failure; the caller keeps the previous state.
export function createHoldReader(rpc = "https://base-sepolia-rpc.publicnode.com", { firstBlock = holdsFirstBlock, budget = 20, client = null } = {}) {
  const chain = client ?? createPublicClient({ chain: baseSepolia, transport: http(rpc, { timeout: 10_000, retryCount: 0 }) });
  return async (previous = emptyHolds()) => {
    let state = { ...emptyHolds(), ...previous };
    let cursor = state.cursor === null ? firstBlock : BigInt(state.cursor);
    const safe = (await chain.getBlock({ blockTag: "safe", includeTransactions: false })).number;
    for (let batch = 0; cursor <= safe && batch < budget; batch++) {
      const to = cursor + chunk - 1n < safe ? cursor + chunk - 1n : safe;
      const logs = await chain.getLogs({ address: governedAccount, event, fromBlock: cursor, toBlock: to });
      // A request and its outcome can share a chunk, so the Steward's pending requests in this chunk count as known.
      const known = new Set([...state.ids, ...logs.filter((log) => log.args.status === pending && same(log.args.requester, stewardAddress)).map((log) => String(log.args.txId))]);
      const relevant = logs.filter((log) => (log.args.status === pending && same(log.args.requester, stewardAddress)) || known.has(String(log.args.txId)));
      const times = new Map();
      for (const number of new Set(relevant.map((log) => log.blockNumber))) times.set(number, (await chain.getBlock({ blockNumber: number })).timestamp);
      state = { ...applyHoldLogs(state, relevant.map((log) => ({ ...log, timestamp: times.get(log.blockNumber) }))), cursor: String(to + 1n) };
      cursor = to + 1n;
    }
    return state;
  };
}
