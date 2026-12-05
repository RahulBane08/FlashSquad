import assert from "node:assert/strict";
import { GuardController, GUARD_CONTROLLER_FUNCTION_SELECTORS, MetaTransactionSigner, TxAction } from "@bloxchain/sdk";
import { encodeFunctionData, keccak256, stringToHex } from "viem";
import { modularAbi, reviewModularPlan } from "./modular-scout.mjs";

export async function signReviewedModularPlan({ context, trade, chain, riskWallet, gasLimit = 1_500_000n }) {
  const review = await reviewModularPlan(context, trade);
  if (review.status !== "SIMULATED") return { review };
  const data = encodeFunctionData({ abi: context.abi ?? modularAbi, functionName: "executePlan", args: [trade] });
  return { review, envelope: await signModularAction({ context, chain, wallet: riskWallet, data, operation: "ZeroCapTrade", gasLimit }) };
}

export async function signModularAction({ context, chain, wallet, data, operation, gasLimit }) {
  const { client, account, executor } = context;
  const signer = wallet.account.address;
  const guard = new GuardController(client, wallet, account, chain);
  const handler = GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR;
  const params = await guard.createMetaTxParams(account, handler, TxAction.SIGN_META_REQUEST_AND_APPROVE, 120n, 0n, signer);
  const sdk = new MetaTransactionSigner(client, wallet, account, chain);
  const unsigned = await sdk.createUnsignedMetaTransactionForNew({
    requester: signer, target: executor, value: 0n, gasLimit, operationType: keccak256(stringToHex(operation)),
    executionSelector: data.slice(0, 10), executionParams: `0x${data.slice(10)}`,
  }, params);
  const envelope = await sdk.signMetaTransactionWithWallet(unsigned);
  const signed = envelope.txRecord.params;
  assert.equal(signed.target.toLowerCase(), executor.toLowerCase());
  assert.equal(signed.executionSelector + signed.executionParams.slice(2), data);
  return envelope;
}
