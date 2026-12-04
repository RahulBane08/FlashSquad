# FlashSquad builder feedback

## Uniswap

- V4 flash accounting let us borrow the debt asset, apply the collateral sale to the balance owed, and rebate part of the remaining surplus in one callback. The executor checks full fills before settling.
- The same `take` method is used for a flash draw and for withdrawing a positive balance after settlement. A guide showing an external lending call between those two operations would make this integration easier to discover.
- We found it helpful to verify swap outputs and LP fee growth on pinned forks. A reference example that reconciles `take`, swap deltas, `donate`, and partial repayment would make it easier to spot accounting mistakes.

## Bloxchain

- The guard and RBAC SDKs let us authorize a Risk signer and a separate Executor broadcaster for one contract and selector. The local demo exercises both an accepted request and an unauthorized Scout submission.
- A complete example joining the two configuration batches, role grants, target allowlist, and signed tuple calldata in one small script would reduce setup time for new builders.
- We check inner settlement separately from the outer transaction receipt. A runbook showing how to distinguish a reverted request, an accepted request with a failed inner call, and completed settlement would help teams report outcomes accurately.
