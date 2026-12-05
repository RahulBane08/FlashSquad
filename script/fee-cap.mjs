import { parseTransaction } from "viem";

// Wraps a viem transport so nothing above a gas-price cap leaves this process. It checks the transaction at the
// moment it is broadcast: the signed bytes for a local account, the request for a node-signed one. So it holds
// however the fee was chosen (viem's estimate, the node filling it in, explicit fee fields, or a Bloxchain SDK
// call), and it leaves fee estimation itself untouched. A check before a step does not give that guarantee.
const rawSends = new Set(["eth_sendRawTransaction", "eth_sendRawTransactionSync"]);
const nodeSignedSends = new Set(["eth_sendTransaction", "wallet_sendTransaction", "eth_sendUnsignedTransaction"]);

// Signed bytes always carry a fee; viem parses a zero fee as absent, so absent there means 0.
const signedFee = (raw) => {
  const parsed = parseTransaction(raw);
  return BigInt(parsed.maxFeePerGas ?? parsed.gasPrice ?? 0n);
};
// A node-signed request without a fee would let the node choose one, so it is refused.
export function feeOf(transaction) {
  const fee = transaction.maxFeePerGas ?? transaction.gasPrice;
  if (fee === undefined) throw new Error("Transaction has no fee set: refusing to let the node choose one above the cap");
  return BigInt(fee);
}

export function cappedTransport(transport, maxFeePerGasCap) {
  return (config) => {
    const inner = transport(config);
    const guard = (send) => async (args, options) => {
      const { method, params } = args;
      let fee = null;
      if (rawSends.has(method)) fee = signedFee(params[0]);
      else if (nodeSignedSends.has(method)) fee = feeOf(params[0]);
      else if (/^(eth|wallet)_send/.test(method)) throw new Error(`${method} is not checked against the fee cap: refusing it`);
      if (fee !== null && fee > maxFeePerGasCap) throw new Error(`Gas price ${fee} wei is above the ${maxFeePerGasCap} cap`);
      return send(args, options);
    };
    // Both entry points: viem actions use `request`; `config.request` is also reachable as client.transport.request.
    return { ...inner, config: { ...inner.config, request: guard(inner.config.request) }, request: guard(inner.request) };
  };
}
