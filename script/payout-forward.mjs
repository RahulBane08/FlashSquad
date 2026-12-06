import { encodeFunctionData, erc20Abi, getAddress, keccak256, parseAbi, parseEventLogs,
  TransactionNotFoundError, TransactionReceiptNotFoundError } from "viem";
import { acceptsPayment } from "./ens-payment-preference.mjs";
import { modularAbi } from "./modular-scout.mjs";

// Option A payout: the executor pays the agents' share to the on-chain Scout wallet. When another agent's proposal won
// the settlement, the Scout wallet forwards that share to it in one ERC-20 transfer. Each forward is journaled against
// the settlement hash before it is broadcast, so a retry rebroadcasts the same signed bytes and never pays twice.
const settledAbi = parseAbi([
  "event PlanSettled(bytes32 indexed strategyId,uint64 version,address indexed borrower,uint256 principal,uint256 debt,uint256 donation,uint256 netSurplus,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)",
]);
const recipientsAbi = parseAbi(["function recipients() view returns (address scout, address risk, address executor, address treasury)"]);
export const payoutGas = 100_000n;

async function present(action, Missing) {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof Missing)) throw error;
    return null;
  }
}

async function broadcast(client, raw, hash) {
  try {
    const sent = await client.sendRawTransaction({ serializedTransaction: raw });
    if (sent !== hash) throw new Error("RPC returned an unexpected payout hash");
  } catch (error) {
    // An ambiguous reply: the bytes stay journaled and the next tick checks again.
    if (!await present(() => client.getTransaction({ hash }), TransactionNotFoundError)) throw error;
  }
}

// Advances one payout by at most one step. The payer (Scout wallet) and recipient were journaled with the settlement by
// the worker that won it, so another worker sharing the outbox can never redirect the share.
// preference(agent), when given, returns the recipient agent's ENSIP-31 payment preference from ENS: a payout in a
// token or on a chain the record does not list is held (nothing signed) until the record accepts it.
export async function forwardPayout({ client, outbox, row, account, chainId, feeCap, preference }) {
  const { settlement, recipient } = row;
  if (getAddress(row.payer) !== getAddress(account.address)) throw new Error("This payout belongs to another Scout wallet");
  if (row.status === "SIGNED") return reconcilePayout({ client, outbox, row });
  const receipt = await client.getTransactionReceipt({ hash: settlement });
  const [settled] = parseEventLogs({ abi: settledAbi, eventName: "PlanSettled", logs: receipt.logs });
  if (!settled) throw new Error("No PlanSettled event in the settlement receipt");
  const [{ loan: token }, [scout]] = await Promise.all([
    client.readContract({ address: settled.address, abi: modularAbi, functionName: "strategy", args: [settled.args.strategyId],
      blockNumber: receipt.blockNumber }),
    client.readContract({ address: settled.address, abi: recipientsAbi, functionName: "recipients", blockNumber: receipt.blockNumber }),
  ]);
  // Only the wallet the executor actually paid can forward the share.
  if (getAddress(scout) !== getAddress(account.address)) throw new Error("The payout key is not the executor's Scout wallet");
  if (getAddress(recipient) === getAddress(scout)) throw new Error(`The ${row.agent} payout address is the Scout wallet`);
  if (preference && !acceptsPayment(await preference(row.agent), { chainId, token })) {
    return { status: "PAYOUT_PREFERENCE_MISMATCH", settlement, agent: row.agent, chainId, token: getAddress(token) };
  }
  const amount = settled.args.eachAgent;
  if (amount === 0n) {
    outbox.closePayout(settlement, "NONE", "AWAITING");
    return { status: "PAYOUT_NONE", settlement, agent: row.agent };
  }
  // A Scout transaction still in flight (a top-up, say) owns the next nonce: wait for it.
  const [nonce, confirmed] = await Promise.all(["pending", "latest"].map((blockTag) =>
    client.getTransactionCount({ address: scout, blockTag })));
  if (nonce !== confirmed) return { status: "PAYOUT_WAIT", settlement, nonce, confirmed };
  const balance = await client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [scout] });
  if (balance < amount) return { status: "PAYOUT_FUNDS_SHORT", settlement, balance, amount };
  const fees = await client.estimateFeesPerGas();
  if (fees.maxFeePerGas > feeCap) return { status: "FEE_CAP", settlement, maxFeePerGas: fees.maxFeePerGas };
  const raw = await account.signTransaction({
    chainId, type: "eip1559", nonce, to: token, gas: payoutGas, value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [getAddress(recipient), amount] }),
    // The cap, not the quote, so the journaled bytes stay valid while the base fee moves.
    maxFeePerGas: feeCap, maxPriorityFeePerGas: fees.maxPriorityFeePerGas < feeCap ? fees.maxPriorityFeePerGas : feeCap,
  });
  const hash = keccak256(raw);
  if (!outbox.signPayout(settlement, { token: getAddress(token), amount, nonce, hash, raw })) {
    return { status: "PAYOUT_TAKEN", settlement };
  }
  await broadcast(client, raw, hash);
  return { status: "PAYOUT_SENT", settlement, agent: row.agent, recipient: getAddress(recipient), amount, hash };
}

export async function reconcilePayout({ client, outbox, row }) {
  const { settlement, hash, raw } = row;
  const receipt = await present(() => client.getTransactionReceipt({ hash }), TransactionReceiptNotFoundError);
  if (receipt) {
    const paid = receipt.status === "success" && parseEventLogs({ abi: erc20Abi, eventName: "Transfer",
      logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(row.token)) })
      .some(({ args }) => args.from === getAddress(row.payer) && args.to === getAddress(row.recipient) && args.value === BigInt(row.amount));
    const status = paid ? "PAID" : "FAILED";
    // Only the worker that closes the row reports it, so a shared outbox records each payout in ENS once.
    if (!outbox.closePayout(settlement, status, "SIGNED")) return { status: "PAYOUT_CLOSED_ELSEWHERE", settlement, hash };
    return { status: `PAYOUT_${status}`, settlement, agent: row.agent, hash };
  }
  if (await present(() => client.getTransaction({ hash }), TransactionNotFoundError)) {
    return { status: "PAYOUT_PENDING", settlement, hash };
  }
  // Another transaction used this nonce, so these bytes can never be mined. Re-signing is left to an operator.
  const confirmed = await client.getTransactionCount({ address: row.payer, blockTag: "latest" });
  if (confirmed > row.nonce) {
    // Our own transaction may have been mined after the first receipt check.
    if (await present(() => client.getTransactionReceipt({ hash }), TransactionReceiptNotFoundError)) {
      return reconcilePayout({ client, outbox, row });
    }
    outbox.closePayout(settlement, "STUCK", "SIGNED");
    return { status: "PAYOUT_STUCK", settlement, hash, nonce: row.nonce };
  }
  if (keccak256(raw) !== hash) throw new Error("Stored payout hash differs from the signed bytes");
  await broadcast(client, raw, hash);
  return { status: "PAYOUT_PENDING", settlement, hash };
}

// Runs every due payout once; a failure is reported and never stops the worker.
export async function runPayouts({ outbox, report, ...parameters }) {
  for (const row of outbox.payoutsDue(parameters.account.address)) {
    try {
      report(await forwardPayout({ outbox, row, ...parameters }));
    } catch (error) {
      report({ status: "PAYOUT_FAILED_STEP", settlement: row.settlement,
        error: (error?.shortMessage ?? error?.message ?? String(error)).replace(/\b(?:https?|wss?):\/\/\S+/gi, "<rpc-url>") });
    }
  }
}
