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
