# FlashSquad builder feedback

## Uniswap

- V4 flash accounting let us borrow the debt asset, apply the collateral sale to the balance owed, and rebate part of the remaining surplus in one callback. The executor checks full fills before settling.
- The same `take` method is used for a flash draw and for withdrawing a positive balance after settlement. A guide showing an external lending call between those two operations would make this integration easier to discover.
- We found it helpful to verify swap outputs and LP fee growth on pinned forks. A reference example that reconciles `take`, swap deltas, `donate`, and partial repayment would make it easier to spot accounting mistakes.
- Pools that only our liquidations trade drift away from the oracle, since every liquidation sells into them. We re-peg with a price-limited exact-input swap whose limit is the oracle price itself, so it can never overshoot. A short note in the docs on `sqrtPriceLimitX96` as a "stop at this price" tool, instead of only as slippage protection, would have saved us time.
- Reading pool state with `extsload` (slot0 and liquidity from the pool's state slot) works well for off-chain agents. A published helper for the slot layout would remove a source of off-by-one mistakes.

## Bloxchain

- The guard and RBAC SDKs let us authorize a Risk signer and a separate Executor broadcaster for one contract and selector. The local demo exercises both an accepted request and an unauthorized Scout submission.
- A complete example joining the two configuration batches, role grants, target allowlist, and signed tuple calldata in one small script would reduce setup time for new builders.
- We check inner settlement separately from the outer transaction receipt. A runbook showing how to distinguish a reverted request, an accepted request with a failed inner call, and completed settlement would help teams report outcomes accurately.
- Review-before-settle worked well for an AI agent: the Steward files pool and strategy changes with `executeWithTimeLock`, and the operator approves or cancels them from a separate key. Payout-split changes are rejected outright because the Steward holds no role for them.
- To add the time-lock action to existing function schemas, we had to re-register each schema with the union of its live and new action bitmaps. Re-registering with only the new action would have dropped the live one. An SDK helper that adds an action to an existing schema would prevent this.
- With a 24-hour time-lock, approving early needs the meta-transaction path (`approveTimeLockExecutionWithMetaTx`), signed by one role and relayed by another. A worked example of that early-approval flow would help.
- `TransactionEvent` carries `status`, `requester` and `functionHash`, which made building a desk view of pending, cancelled and completed holds straightforward.
