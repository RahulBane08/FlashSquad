# Local governed rebalancer

Working title **0xZeroCap**. Set `DEMO_NAME` to preview a different title. The title is a display label and does not trigger an ENS lookup or registration.

The local harness starts a disposable Anvil chain on a random loopback port, deploys the official Bloxchain v2 artifacts and a real Uniswap v4 PoolManager, seeds two fixture pools, and creates a controlled imbalance. It submits a trade through a governed account with distinct Risk and Executor keys. It also mines and validates separate refusals for an unauthorized submitter and an invalid Risk signature. The demonstration wallets are generated per run and funded entirely through Anvil.

## Run the local fixture

```bash
bash script/verify-local.sh
```

This builds and runs from a scratch copy. It requires Foundry, Solidity 0.8.26 and Node.js 22. Provisioned local dependencies sit under ignored `lib/` and `node_modules/`. JavaScript package versions are locked in `package-lock.json`. The Solidity snapshots use these upstream revisions:

| Dependency | Revision |
|---|---|
| Uniswap v4-core | `59d3ecf53afa9264a16bba0e38f4c5d2231f80bc` |
| forge-std, nested in v4-core | `1de6eecf821de7fe2c908cc48d3ab3dced20717f` |
| solmate, nested in v4-core | `4b47a19038b798b4a33d9749d25e570443520647` |
| OpenZeppelin Contracts | `5fd1781b1454fd1ef8e722282f86f9293cacf256` |

The harness prints the payout table, governed account address and transaction hashes. Those hashes refer to the disposable local chain. The harness uses a fixed Scout candidate and a deterministic simulation for Risk. Live inference, ENS configuration, and hosting are a later milestone.

## Per-strategy payout

Each executor deployment locks its LP, combined agent, and treasury shares in basis points. They must sum to 10,000 and leave a positive share on each side of the LP donation. Agents share their allocation equally. Treasury receives the amount left after rounding. The configured shares are readable through `surplusSplit()`.

The default is 40% LPs, 18% agents, and 42% treasury. To run the same fixture with a 60% LP, 15% agents, and 25% treasury policy:

```bash
SURPLUS_SPLIT_BPS=6000,1500,2500 bash script/verify-local.sh
```

`script/preflight.mjs` is a separate read-only Sepolia probe. The local verifier does not invoke it.

## Read-only profitability replay

```bash
node script/replay.mjs
```

The replay watches the real Ethereum v4 native ETH/USDC pools at 1 bp and 5 bp. It reconstructs block-close prices from swap logs, screens the marginal spread after pool fees, and requests size-aware historical quotes on only the candidates. It re-quotes the selected size and direction at the next block close. Inference cost is a configurable estimate. The replay makes zero inference calls.

Use `REPLAY_END_BLOCK` and `REPLAY_BLOCKS` to pin a window. The default covers 64 recent blocks. A longer window may require an archive RPC via `ETHEREUM_REPLAY_RPC_URL`. Gas defaults to 765,000 units per successful trade and 150,000 units per failed submission in the stress case. Adjust these with `REPLAY_TRADE_GAS` and `REPLAY_FAILED_GAS`. The default 1 gwei priority fee and $0.005 per reviewed opportunity are assumptions, configurable via `REPLAY_PRIORITY_GWEI` and `REPLAY_INFERENCE_MICRO_USDC`.

The result distinguishes conditional swap surplus, LP rebates, treasury receipts, consolidated desk net and stressed failed-submission gas. These are historical quotes on the observed chain path. They do not establish inclusion or capture, and executing trades would change subsequent pool state. Native ETH is used for the market study. The local executor uses the separate WETH fixture. The replay has no signer or transaction broadcast path.
