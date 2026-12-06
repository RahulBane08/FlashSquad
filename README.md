# FlashSquad

FlashSquad is a governed liquidation desk that borrows from Uniswap v4 and shares liquidation surplus with LPs. Scout compares a collateral sale alone with a sale followed by arbitrage. Risk rechecks the result and signs the minimum surplus and exact route. Executor submits the signed call through Bloxchain. One transaction liquidates, settles the original draw, and distributes the surplus.

**Live desk:** [flashsquad.vercel.app](https://flashsquad.vercel.app) · feed [`/api/desk`](https://flashsquad.vercel.app/api/desk). Cloud workers run around the clock on Base Sepolia across two markets:

- **Aave V3**: the real Base Sepolia Aave market and its Chainlink ETH feed. A borrower is parked just above health factor 1, and the agents liquidate it on their own when ETH ticks down.
- **Morpho Blue**: a demo market on a mock oracle, so a fresh liquidation arrives every few minutes. Every third round is set up so that liquidation alone wins; the other rounds let Sniper's liquidation-plus-arbitrage route win. The desk shows both route types side by side.

Set `DEMO_NAME` to change the display title independently of ENS.

The liquidation demo runs on a disposable Anvil chain with Uniswap v4 core, Bloxchain v2, a seeded lending position, and fixture tokens. It compares three routes, verifies a rejected Scout transaction, then executes the approved liquidation and reconciles the LP, agent and treasury payments. The [liquidation executor](src/FlashLiquidationExecutor.sol) uses the Morpho Blue liquidation interface. A separate historical Base fork verifies actual Morpho settlement and compares arbitrage routes. Both demos identify their simulation environment in the output.

## Deployed contracts (Base Sepolia)

| Contract | Address |
|---|---|
| Liquidation executor (pays Scout, Risk, Exec and Sniper) | [`0x53cd…c2d2`](https://sepolia.basescan.org/address/0x53cd1e3cf7c3bb613a7a31eba84f602de596c2d2) |
| Bloxchain governed account | [`0xFFf7…0234`](https://sepolia.basescan.org/address/0xFFf7977538331AF5fFDDd65cA99dC6B3bc3c0234) |
| Aave V3 adapter, strategy A (USDC debt, WETH collateral) | [`0xc56d…cdc45`](https://sepolia.basescan.org/address/0xc56d3bec7addd854e2fc34f5c51d03d44f6cdc45) |
| Uniswap v4 PoolManager | [`0x05E7…3408`](https://sepolia.basescan.org/address/0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408) |
| Aave V3 Pool | [`0x8bAB…aE27`](https://sepolia.basescan.org/address/0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27) |
| Earlier executor (Morpho fixture, Scout forwards Sniper's share) | [`0x27ed…f905`](https://sepolia.basescan.org/address/0x27ed5ca81808249e3061cd739b0e0a6095c0f905) |

Agent names live on Ethereum Sepolia under `flashsquad.eth`: [scout](https://sepolia.app.ens.domains/scout.flashsquad.eth), [risk](https://sepolia.app.ens.domains/risk.flashsquad.eth), [exec](https://sepolia.app.ens.domains/exec.flashsquad.eth), [sniper](https://sepolia.app.ens.domains/sniper.flashsquad.eth). Gas top-ups for the agents come from the treasury's ETH.

## Run the local fixture

For the browser demo, run `npm run demo:desk` and open `http://127.0.0.1:4318`. Select either recorded route, then click **Run local demo** to verify that scenario on a disposable local chain.

```bash
bash script/verify-local.sh
```

This builds in a scratch copy and runs the liquidation demo and the two original arbitrage fixtures. It requires Foundry, Solidity 0.8.26 and Node.js 22. From a clean clone, install the pinned dependencies:

```bash
npm ci
mkdir -p lib
git clone https://github.com/Uniswap/v4-core.git lib/v4-core
git -C lib/v4-core checkout --detach 59d3ecf53afa9264a16bba0e38f4c5d2231f80bc
git -C lib/v4-core submodule update --init lib/forge-std lib/solmate
git clone https://github.com/OpenZeppelin/openzeppelin-contracts.git lib/openzeppelin-contracts
git -C lib/openzeppelin-contracts checkout --detach 5fd1781b1454fd1ef8e722282f86f9293cacf256
forge build
```

The Solidity snapshots use these upstream revisions:

| Dependency | Revision |
|---|---|
| Uniswap v4-core | `59d3ecf53afa9264a16bba0e38f4c5d2231f80bc` |
| forge-std, nested in v4-core | `1de6eecf821de7fe2c908cc48d3ab3dced20717f` |
| solmate, nested in v4-core | `4b47a19038b798b4a33d9749d25e570443520647` |
| OpenZeppelin Contracts | `5fd1781b1454fd1ef8e722282f86f9293cacf256` |

Scout simulates three trade sizes against a single block. It finds no eligible trade on balanced pools and picks the largest post-donation surplus after the simulated skew. Risk re-simulates the chosen trade with a minimum surplus and signs the reviewed calldata. Executor checks those bytes in the signed request before submitting. The harness prints the reviewed surplus, signed digest, settled payouts, and transaction hashes from the disposable chain. Settlement and signing run without model calls. Live ENS verification is part of the public demo.

## Optional Risk explanations

The local desk can explain either demo route after settlement. Run it without credentials for a deterministic explanation. With a supported model connected, click **Explain route** for a labeled AI explanation. The desk sends a short description of the fixture outcome, with a cap of 100 output tokens and one attempt per scenario per desk process. The route and payout shown in the desk come from the receipt. The desk displays measured token usage when the provider reports it.

- **Local inference.** Start a [llama.cpp server](https://github.com/ggml-org/llama.cpp/tree/master/tools/server) with a local GGUF model, for example [Qwen2.5 0.5B Instruct](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF), then enable it in the desk.

  ```bash
  export FLASHSQUAD_LOCAL_AI_TOKEN="$(openssl rand -hex 32)"
  LLAMA_API_KEY="$FLASHSQUAD_LOCAL_AI_TOKEN" llama-server --model /path/to/model.gguf \
    --alias flashsquad-risk --host 127.0.0.1 --port 18081 --ctx-size 1024 &
  FLASHSQUAD_LOCAL_AI=1 npm run demo:desk
  ```

- **Cloudflare Workers AI.** Export `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in your shell, then run `npm run demo:desk`. For a Git-ignored `.env.workers-ai.local`, start the desk with `node --env-file=.env.workers-ai.local script/demo-server.mjs`. FlashSquad uses Llama 3.3 70B FP8 Fast. The free allowance is 10,000 Neurons per day and resets at midnight UTC. [REST API](https://developers.cloudflare.com/workers-ai/get-started/rest-api/) · [Pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)

## Per-strategy payout

Each executor deployment locks its LP, combined agent, and treasury shares in basis points. They must sum to 10,000 and leave a positive share on each side of the LP donation. Agents share their allocation equally. Treasury receives the amount left after rounding. The configured shares are readable through `surplusSplit()`.

The default is 72% LPs, 18% agents, and 10% treasury. To run the same fixture with a 60% LP, 15% agents, and 25% treasury policy:

```bash
SURPLUS_SPLIT_BPS=6000,1500,2500 bash script/verify-local.sh
```

`script/preflight.mjs` is a separate read-only Sepolia probe. The local verifier does not invoke it.

## Modular settlement

The modular executor runs typed Uniswap v4 swaps through one flash draw. Each market enters through an approved lender adapter. The Morpho adapter uses the native liquidation interface. For ERC-4626 collateral, the vault adapter redeems seized shares into the underlying before any swap, on the same executor and within the same transaction. The signed collateral floor is in underlying units. Test coverage uses an OpenZeppelin vault with a non-1:1 share price. Each strategy starts with a 72/18/10 LP, agent, and treasury split. Bloxchain's configuration roles can change a split or rebate pool, permit individual swap pools, or suspend a strategy. Each change increments that strategy's policy version. A plan signed against the previous version is rejected.

Use `npm run strategy:split -- /path/to/change.json` to preview an existing strategy's split. The file takes `executor`, `strategyId`, `expectedVersion` (a decimal string), and `split` with integer `lpBps`, `agentsBps`, and `treasuryBps`. It returns the current split and proposed calldata without loading keys. Set `FLASHSQUAD_CONFIG_RPC_URL` to the target Base Sepolia RPC or loopback Anvil.

To apply the preview, include `maxFeePerGasWei` as a decimal string, set `FLASHSQUAD_CONFIG_SIGNERS` to an owner-only file with the authorized `recovery` and `setup` keys, and append `--apply`. The command checks the version again immediately before broadcast and verifies the version and payout event after inclusion. Coordinate with other configuration operators, since a version check in the client cannot prevent another administrative update from landing first.

Run the local governed scenarios after compiling in a disposable checkout.

```bash
DEMO_STRATEGY=modular SURPLUS_SPLIT_BPS=8000,1500,500 npm run demo:local
DEMO_STRATEGY=modular DEMO_LIQUIDATION_SKEW=1 npm run demo:local
```

The harness checks a successful configuration update, an unauthorized configuration attempt, a stale signed plan that fails, and an authorized settlement that leaves the adapter and executor with zero fixture inventory. The older local modes and recorded receipts use the original executor. With the optional Scout policy enabled, Workers AI chooses which approved cycle to simulate. Quotes, Risk review, signing, and settlement use deterministic checks.

The modular executor also settled on Base Sepolia after a governed change to 80/15/5. The pool received 140.15 demo USDC. The old signed version failed, Executor's attempt to change the split reverted, and Scout's attempt to submit the fresh signed plan reverted. Verify this fixture with `FLASHSQUAD_ENS_NAMESPACE=flashsquad.eth npm run verify:receipt -- --modular`. [Split change](https://sepolia.basescan.org/tx/0xae97a85912af05c7fe05ef32221dc0b13de0868277cb4ff5f7d685000b2ca84b) · [Stale plan](https://sepolia.basescan.org/tx/0x0c3fa4c5151d9c52660114cd03c6bcd71389a8f93e2c6369a40655e696f7c141) · [Settlement](https://sepolia.basescan.org/tx/0x8a3808fb8613b6dfd6d8a6f0980543dcb267bcd077f973a5daf9187eb2b42128)

The Aave V3 adapter requests underlying collateral and uses actual balance changes to measure partial repayment. A local pool fixture verifies registration and settlement through the same executor. A fork of Base Sepolia at block 67681898 verified the adapter against the official Aave pool after a local oracle price change. Aave rejected the partial repayment under its dust rule. Full repayment succeeded and the adapter swept the collateral and cleared its allowance. No transaction was broadcast to Aave on public testnet. [Aave V3 Pool reference](https://aave.com/docs/aave-v3/smart-contracts/pool?language=en)

## Public testnet demonstration

The Base Sepolia demo liquidated a seeded position, ran the selected route through Bloxchain, and donated 126.13 demo USDC to the v4 pool. The same account rejected Scout's unauthorized submission. [Governed account](https://sepolia.basescan.org/address/0x470982F9D4D767D156a865aeE57DADE430Dc6545) · [Accepted liquidation](https://sepolia.basescan.org/tx/0x774fc4466097400a3d5d19a803d59e8f5c2d05e73f9c919b4e18c2319408b746) · [Rejected submission](https://sepolia.basescan.org/tx/0x53877259ad4ddb1cd65ec6d45a66ab5dc89a271864f568e783404d9218dcaf13)

The second Base Sepolia demo seeded a price skew. The selector added a 23.16 demo USDC arbitrage gain before the extra cost reserve and donated 141.37 demo USDC to LPs. The arbitrage leg and liquidation repaid the same draw. [Combined transaction](https://sepolia.basescan.org/tx/0xc6e9b203df6b7e6b7721e11e1335fe926eee501a4522591775cd35ea83f12045) · [Rejected submission](https://sepolia.basescan.org/tx/0x1b017241c96d9cd826c4bc38e374782dc9362d43c5e55b7b4df0e5bb0db65dc0)

The current governed account also enforces who may change configuration. Both transactions below carry the same Recovery-signed `setPoolPermission` call for the Morpho strategy. The Scout key holds no Bloxchain role, and the guard reverted its submission with `NoPermission(scout)`. The Setup key submitted the identical payload, and the change completed at policy version 5. [Governed account](https://sepolia.basescan.org/address/0xFFf7977538331AF5fFDDd65cA99dC6B3bc3c0234) · [Rejected configuration change](https://sepolia.basescan.org/tx/0x372fd586a261d30d4f99bc5e1a6f4e7a6ab50a75a1db529c6e14de7fc29f3b97) · [Allowed configuration change](https://sepolia.basescan.org/tx/0xf98ee99e2283dbd1c4cc8bf1075b14641348d598499bfb0a9a0298df9be671e6)

```bash
# Dry run simulates both submissions; --send broadcasts them in order and decodes the guard's error.
FLASHSQUAD_CONFIG_RPC_URL=https://base-sepolia-rpc.publicnode.com FLASHSQUAD_TX_OUTBOX=~/.flashsquad/outbox.sqlite \
  node script/governed-config-demo.mjs demo/morpho-worker.json --send
```

Run `npm run verify:receipt` to independently retrieve both transactions, verify that both actors submitted the same signed payload, and reconcile the on-chain donation with the recorded payout.

The deployment harness supports Base Sepolia and Ethereum Sepolia. It uses the official Uniswap v4 PoolManager and Bloxchain catalog. It deploys a seeded lender and fixture tokens and prints hashes for the accepted and rejected transactions. Prepare the build with `forge build` before running it. Keep the owner-only test keys file outside this repository. The JSON file uses owner, setup, recovery, risk, executor, scout, lp, and treasury keys. Fund the owner on the target testnet, and use a fresh set for a fresh deployment.

```bash
DEMO_NETWORK=base-sepolia FLASHSQUAD_TEST_KEY_FILE=/path/to/test-keys.json npm run demo:local
```

The four `flashsquad.eth` agent records (scout, risk, exec, sniper) are live on Ethereum Sepolia. The names use wildcard resolution under the ENSv2 parent. [ENS registration](https://sepolia.etherscan.io/tx/0x5115d92fc8823438fff86b354fb7f7bfba2a3924e9984c12074c42151b3ed08c)

```bash
node script/ens-agents.mjs
FLASHSQUAD_ENS_NAMESPACE=flashsquad.eth npm run verify:receipt
FLASHSQUAD_ENS_NAMESPACE=flashsquad.eth npm run verify:receipt -- --combined
```

The verifier resolves each name and matches it to the actual Scout, Risk, or Executor address in the Base Sepolia transactions. The local desk can run the same live check. Opt-in registration uses test ETH, `ENS_PUBLISH=1`, the test keys file, and an approved HTTPS URL for the agent profiles. A `sniper` key in that file adds `sniper.<namespace>`. `node script/ens-agents.mjs --trace <settlement hash>` traces one Base Sepolia settlement (`BASE_SEPOLIA_RPC_URL`): both agents' names, the winner recorded in ENS, that the executor paid the ENS Scout address, and for a Sniper win that the recorded forward moved exactly the settlement's `eachAgent` from Scout to Sniper.

## Steward: review before settle (Bloxchain time-lock)

The Steward (`gpt-oss-120b` on Workers AI) watches recent settlements and proposes changes to the strategy. Each proposal is enforced on chain by the Bloxchain governed account:

| Steward action | What the chain does |
|---|---|
| Change the payout split | **Rejected.** The Steward holds no role for `updateSplit`, so the guard refuses it |
| Approve or disable a pool, enable or disable the strategy | **Held.** Filed with `executeWithTimeLock`; it waits on chain until the operator approves or cancels it |

The operator reviews holds from a separate key on their own machine (`script/steward-hold-review.mjs`), never in the cloud. The desk lists each hold with its request and outcome.

| Hold | Request | Outcome |
|---|---|---|
| #62 | [`0x505a…6d79`](https://sepolia.basescan.org/tx/0x505a8011eba120a5c7600c35a88059746ede3d81eb54e8f009548aa698066d79) | Cancelled [`0xfee6…2d58`](https://sepolia.basescan.org/tx/0xfee61b056fae416731ae72e225b5d0f07ff5a9e001e22c5fe00df39e04242d58) |
| #63 | [`0x5e14…9b74`](https://sepolia.basescan.org/tx/0x5e148adfa0f975999553068d653d34f3ced62ffefb54e08273ac4017c51e9b74) | Approved [`0x139d…ec8f`](https://sepolia.basescan.org/tx/0x139dcbb12a4a5de7a545f25517d6c4eeea1821fc8be706d70bab68bbb951ec8f) |
| #66 | [`0xe757…b0da`](https://sepolia.basescan.org/tx/0xe7578af9c5abb7f1aa411b1e3e46c72cacd925b8356a2dbe4bd1b64b45f9b0da) | Approved [`0x4342…98f2`](https://sepolia.basescan.org/tx/0x434211acd258d18f0a4567bf224ffb41fb47e70cc1fa02772b6a09c7f68798f2) |

Hold setup: [guard schemas](https://sepolia.basescan.org/tx/0x72fcc103e2ea20eeb12229ef7a8241933083af05b4f5fa758a6d1061ec8b4ee4) · [hold roles](https://sepolia.basescan.org/tx/0x3d1a4ac947df494f42aa52d880d532fd6ee1e17e0615c1e4e78b8e7e2dd62256). Code: [`script/steward-hold.mjs`](script/steward-hold.mjs), [`script/steward-agent.mjs`](script/steward-agent.mjs).

## ENS: names agents can find, verify and pay

Each agent has a name under `flashsquad.eth` on Ethereum Sepolia (ENSv2). The workers and the desk read these records from ENS at runtime.

| Record | What it does |
|---|---|
| address, `agent-context`, `agent-endpoint[web]` | Who the agent is and where to reach it. `ens-agents.mjs --trace` checks that the executor paid the address the name resolves to |
| `payment-preference` (ENSIP-31) | ERC-7930 list of the tokens and chains the agent accepts. Both workers check it at start (`PAYMENT_PREFERENCE_OK`), and a payout the record does not accept is held unsigned. [Records](https://sepolia.etherscan.io/tx/0x2931de6cbc2f92a359338ebe7155de37e7180975d5757e2136c9da35e0cfa343) · [`script/ens-payment-preference.mjs`](script/ens-payment-preference.mjs) |
| `agent-registration[…][id]` (ENSIP-25) | Links the name to its entry in the ERC-8004 AgentIdentity registry ([`0x8004A818…BD9e`](https://sepolia.etherscan.io/address/0x8004A818BFB912233c491871b3d84c89A494BD9e)). Each entry stores an on-chain registration file naming the ENS name back, so the link verifies from either side. Ids: scout 12020, risk 12021, exec 12022, sniper 12023. [Records](https://sepolia.etherscan.io/tx/0x83f7173b3caa1df3912b2a724162fd2e14ec654bdf9f8ef7a7727f0e7d8d7a17) · [`script/ens-agent-registry.mjs`](script/ens-agent-registry.mjs) |
| Settlement track record | After each settlement the winning agent is written to ENS; the desk reads it back |

```bash
node script/ens-payment-preference.mjs    # reads all four records (dry run)
node script/ens-agent-registry.mjs        # verifies both halves of each registry link (dry run)
```

## Inside one settlement

Each step of a settlement is one line of [`ModularLiquidationExecutor.sol`](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol). The links are pinned to a commit so the line numbers stay exact.

| Step | Code |
|---|---|
| The governed account calls the executor; a plan signed for an older policy version reverts | [L191](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L191) · [L193](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L193) |
| Uniswap v4 `unlock` opens the flash accounting session | [L202](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L202) |
| The flash draw takes the loan token from the PoolManager | [L251](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L251) |
| The lender adapter liquidates the borrower with the drawn funds | [L256](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L256) |
| Each approved swap step runs in a v4 pool: the collateral sale, then the optional arbitrage leg | [L265](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L265) · [L296](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L296) |
| No token other than the loan token may be left over | [L268](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L268) |
| The surplus must clear the minimum that Risk signed | [L272](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L272) |
| The LP share is donated to the rebate pool's in-range liquidity | [L277](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L277) |
| The draw and the donation are repaid with `sync` and `settle` | [L279](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L279) · [L307](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L307) |
| Agent and treasury payouts, with `SniperPaid` when Sniper's route won | [L208](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L208) · [L212](https://github.com/RahulBane08/FlashSquad/blob/c455ff979af15a4d0f4f3e3d1ffbe1f434a073e2/src/ModularLiquidationExecutor.sol#L212) |

### Sniper wins on Base Sepolia

In each settlement below, the live Morpho worker chose Sniper's route, a liquidation plus an arbitrage leg between the two v4 pools, over the liquidation-only route. `node script/ens-agents.mjs --trace <hash>` reads the winner from ENS and checks the payout on chain. The first settlement came before the worker feed, which now records the liquidation-only quote.

| Settlement | Liquidation only | Sniper's route | Paid to each agent |
|---|---|---|---|
| [`0x0d1a…65b5`](https://sepolia.basescan.org/tx/0x0d1ac86c381106e36732a621705d5fcf2a345c1ab1fb97f761e1bc069e0c65b5) | — | 273.64 mUSDC | 13.68 mUSDC |
| [`0x4823…9ff4`](https://sepolia.basescan.org/tx/0x482309ad8daab6fb7c93c7674de26d1ce4e43e6e0729dc6c81b4f568dcdb9ff4) | 151.06 mUSDC | 281.23 mUSDC | 14.06 mUSDC |
| [`0x06cc…c216`](https://sepolia.basescan.org/tx/0x06cceda95b6b044e74786b22e1f5c331120867c7dedcdcbbdd597caeca60c216) | 132.55 mUSDC | 201.85 mUSDC | 10.09 mUSDC |
| [`0xad85…feed`](https://sepolia.basescan.org/tx/0xad85ff011ce1972f1af8a07e57bd1005e5fba29a8f8411a4ed56883638e6feed) | 128.84 mUSDC | 204.56 mUSDC | 10.23 mUSDC |
| [`0xc7a8…b06f`](https://sepolia.basescan.org/tx/0xc7a8e1e5a7dcf76538dfdb377eab4ddebf60602e8b52588c8e9aa88871fdb06f) | 122.42 mUSDC | 292.97 mUSDC | 14.65 mUSDC |
| [`0x50ea…2bb0`](https://sepolia.basescan.org/tx/0x50eabaa047292b55e6cc561b8b53d8168928fbab20eb56d6136de1515c962bb0) | 119.67 mUSDC | 297.01 mUSDC | 14.85 mUSDC |
| [`0x0af3…01d5`](https://sepolia.basescan.org/tx/0x0af350e9488760da60ef3337787addeede06b76567274dc14e3a8a14a8b501d5) | 150.72 mUSDC | 203.80 mUSDC | 10.19 mUSDC |

## Live worker feed

Each lending worker appends its decisions to `~/.flashsquad/telemetry.ndjson` (or `FLASHSQUAD_TELEMETRY`): every scan, each eligible position, the Sniper model's proposal, the route comparison as a capture record, and Risk's approval. One opportunity id joins those events from discovery to the settled transaction hash. When both workers reconcile the shared transaction outbox, the one that closes the entry writes the settlement, so each settlement appears once. The feed holds no keys, signed transactions or RPC URLs.

## Continuous demo rounds

`script/demo-cycle.mjs` keeps Morpho liquidation targets coming for the running workers. It opens a demo round, waits for the worker's `Liquidate` log, pauses 2 to 5 minutes, and opens the next. When the sale pool's discount to the alternative pool passes 3000 bps, `script/morpho-repeg.mjs` buys collateral back to a 1000 bps gap first, so the Sniper still has an arbitrage leg to find. The cycle pauses while the owner or executor wallet holds less than 0.0005 ETH.

```bash
node --env-file=.env.flashsquad.local script/demo-cycle.mjs --cycles=3   # omit --cycles to run until stopped
node --env-file=.env.flashsquad.local script/morpho-repeg.mjs            # dry run: shows the current gap
```

Every third round (`--liquidation-only-every=3`) re-pegs the sale pool 200 bps under the alternative pool instead. Then liquidation alone is the better route, and the workers choose it. [Liquidation-only settlement](https://sepolia.basescan.org/tx/0x24bad93bab32b53107bb4e3ce9fb4a67cd311724167cce7535c104bb76899cd9) · [Liquidation-plus-arbitrage settlement](https://sepolia.basescan.org/tx/0xbc2bfc395fb8e498abd4fdadd91bf9ffedbdc57f836fa4a0c32bebd23c3a100e)

On Aave, the cloud supervisor runs [`script/aave-round-once.mjs`](script/aave-round-once.mjs) every 10 minutes: it re-pegs the Aave sale pool to the oracle, then funds a borrower and parks it at health factor 1.002. The next real ETH tick down on the Chainlink feed makes it liquidatable, and the Aave worker settles it with no human involved.

One re-peg on Base Sepolia moved the gap from 3052 to 1000 bps: [re-peg swap](https://sepolia.basescan.org/tx/0xab12ed4e0b2a148fa4af967ece5667fa44881cd21d0c4977e454b5a241f13a5d).

## Agent profiles

### Scout

**`scout.flashsquad.eth`**

Simulates the collateral sale and any candidate arbitrage legs at the same block. Sends the best route that clears the configured net surplus floor for review.

### Risk

**`risk.flashsquad.eth`**

Simulates the route again and signs the exact liquidation parameters and minimum surplus for the governed account.

### Exec

**`exec.flashsquad.eth`**

Checks the signed parameters and submits the transaction. Bloxchain controls which account can submit and which executor contract it may call.

### Sniper

**`sniper.flashsquad.eth`**

Reads the gap between the two v4 pools and proposes an arbitrage leg and its size (Llama 3.3 on Workers AI, with a rules fallback). When the liquidation-plus-arbitrage route wins, Sniper is paid the Scout share on chain.

### Steward

Watches recent settlements and proposes strategy changes (`gpt-oss-120b`). It cannot change the payout split, and any pool or strategy change waits on chain for the operator. See [Steward: review before settle](#steward-review-before-settle-bloxchain-time-lock).

## Read-only Base Sepolia Scout

Scout polls the deployed demo lender at finalized blocks. It reads the borrower, debt, and collateral from chain, then uses the same simulator as the governed demo to compare liquidation alone against the two arbitrage directions. All reads use one pinned block, and the JSON output includes its hash. The current demo positions are already settled, so a live scan should report `NO_OPEN_FIXTURE_POSITION`.

```bash
npm run scout:testnet
npm run scout:testnet -- --watch
npm run scout:testnet -- --recorded
npm run scout:testnet -- --recorded --combined
```

The recorded mode reads the state just before each verified settlement. The CLI uses the two recorded Base Sepolia fixture deployments. It has no wallet, signing or transaction submission path. The selected route parameters and estimated surplus use fixture token units. Discovery across real Morpho lending markets is a separate integration.

### Morpho Blue market discovery

`npm run scout:morpho -- /path/to/market.json` scans one approved Morpho Blue market using its `Borrow` events. The JSON config contains `morpho`, `marketId`, and `fromBlock` (a decimal string). Start at market creation for full borrower coverage. The default RPC is local Anvil. Set `MORPHO_SCOUT_RPC_URL` to use a compatible Base Sepolia RPC.

The reader simulates interest accrual and reads the oracle, market and positions in one call per batch at the same block. It reports each open position's debt, borrowing limit, and whether it is liquidatable. The JavaScript scanner does not submit transactions. To size and compare routes too, add a `quotePolicy` object with `executor`, `baseCost`, `combinedCost`, `arbInput`, and `minimumNet`. Amounts are decimal strings in the loan token's smallest unit. The executor must be deployed from a revision exposing `marketId()` and configured for that exact Morpho market. Scout tests a quarter, half, and all of the estimated seizable collateral. It compares the collateral sale and both arbitrage directions for each size, and reports the route with the highest net surplus that clears the floor. A missing standalone quote disqualifies that size. Quote mode checks the latest block and verifies its hash after simulation. Risk re-simulates the winning trade at a fresh block with its exact surplus floor and deadline. Only a `SIMULATED` review passes this check. It is a read-only result. Tested on Anvil against [Morpho Blue `e9df9fba`](https://github.com/morpho-org/morpho-blue/commit/e9df9fba6288dec1323ad10d57e915f9089098ec).

### Model-directed route discovery

Run either governed modular fixture with `FLASHSQUAD_SCOUT_AI=1` and load the Git-ignored Workers AI credentials:

```bash
FLASHSQUAD_SCOUT_AI=1 DEMO_STRATEGY=modular node --env-file=.env.workers-ai.local script/local-demo.mjs
FLASHSQUAD_SCOUT_AI=1 DEMO_STRATEGY=modular DEMO_LIQUIDATION_SKEW=1 node --env-file=.env.workers-ai.local script/local-demo.mjs
```

Scout reads the approved pools at the quote block. One model request gets their relative price and chooses from the direct sale and two cycle directions. Scout always simulates the direct sale and both cycle directions. A model choice is an extra candidate: it can add a simulation, up to two per quote, and never removes one. A failed or invalid response adds nothing. The output logs the model's choice, the simulated routes, token usage when reported, the fresh Risk decision, and a deliberately failed surplus check. The model has no wallet or calldata access.

For modular Morpho discovery, add `strategyId`, `salePool`, and `alternativePool` to the existing quote policy. Pools use the Uniswap v4 key fields `currency0`, `currency1`, `fee`, `tickSpacing`, and `hooks`. Scout checks the on-chain pool allowlist and the adapter's Morpho market, then checks at most eight discovered borrowers and three sizes each. It uses 10 basis points of flash principal headroom for interest changes and keeps the surplus floor binding. The command is read-only by default. An explicit `--submit-local` runs one fresh signed settlement on loopback Anvil using an owner-only `FLASHSQUAD_LOCAL_SIGNERS` file containing separate `risk` and `executor` keys that already hold the applicable Bloxchain roles. These keys are dedicated to the local chain.

The modular harness can use official Morpho Blue artifacts locally through `FLASHSQUAD_MORPHO_ARTIFACT` and a local oracle artifact through `FLASHSQUAD_ORACLE_ARTIFACT`. The oracle must expose `price()` and `setPrice(uint256)`. The harness seeds the undercollateralized position, then discovers it from the official `Borrow` event before it submits a trade. It accepts these artifacts only in the local modular mode.

### Continuous Morpho worker

`npm run worker:morpho -- /path/to/market.json --watch` polls one configured modular Morpho market and reports eligible routes. Omit `--watch` for a single pass. Node 22.13 or later is required for the SQLite outbox. Inference is optional. With `FLASHSQUAD_SCOUT_AI=1` the worker runs two agents in the background. Sniper reads the gap between the two approved pools and may add one arbitrage leg in either direction at half, double or four times `arbInput`; the baseline still simulates both directions at `arbInput`. Its answer is reused while the gap is unchanged. The Scout agent ranks the liquidatable positions and suggests a size (full, half or a quarter). The worker always quotes the eight largest positions at full size; Scout's ranking adds up to two more quotes per tick (a position outside those eight, or an Aave partial size), and the report names the agent whose candidate won. Scout and Sniper share the `FLASHSQUAD_SCOUT_AI_DAILY_CALLS` cap.

Add `"ens": { "namespace": "flashsquad.eth" }` to the config to check agent identity at startup. The worker resolves `scout`, `risk` and `exec` under that name on Ethereum Sepolia (`SEPOLIA_RPC_URL`, default PublicNode) and starts once they match the executor's `recipients()` for Scout, Risk and Executor. Add `"trackRecord": true` inside `ens`, with an `owner` key in the signer file, to append each settlement to the three names' text records: `flashsquad.last-settlement`, `flashsquad.settlements`, `flashsquad.earned:<chainId>:<token>` and `flashsquad.lp-donated:<chainId>:<token>` (base units of that payout token, so each asset keeps its own total). The write runs in the background after the settlement is final, so settlement never waits on ENS. When the worker knows the winning agent, the same write sets `flashsquad.winner:<chainId>:<settlement>` on the Scout name and adds a win (`flashsquad.last-win`, `flashsquad.wins`) to the credited agent: Scout for the baseline and Scout candidates, or `sniper.<namespace>` for a Sniper candidate if that name resolves. With a `forward` config, the worker requires `sniper.<namespace>` to resolve to the Sniper payout address, and each paid forward writes `flashsquad.payout:<chainId>:<settlement>` (the forward transaction) and `flashsquad.received:<chainId>:<token>` on the Sniper name, and `flashsquad.forwarded:<chainId>:<token>` on the Scout name.

Add `--submit` to enable on-chain execution on Anvil or Base Sepolia. Set `FLASHSQUAD_LOCAL_SIGNERS` to the owner-only Risk and Executor key file and `FLASHSQUAD_TX_OUTBOX` to an owner-only database outside the repository. All workers using the same Executor key must share the same database. Workers that may quote the same lending position (other strategies or executors on the same market) must share it too: each position, keyed by lender, market, borrower and its latest position event, is claimed in the database before Risk signs and journaled at most once. Add a `submission` object with `maxFeePerGasWei` and `dailyGasBudgetWei` as decimal strings. The daily cap reserves the signed EVM execution-gas maximum for each attempt. Base data and other network fees must be covered by the route's cost assumptions.

The worker saves the signed transaction before submission. A restart checks its hash and can resend the same bytes until the trade deadline. It records the Bloxchain inner outcome once the receipt is in a canonical safe block on Base Sepolia and permits one pending transaction per Executor. An expired transaction with unknown status stays pending for operator reconciliation. A completed or rejected attempt is deduplicated against its borrower and the latest event that changed the position.

`npm run verify:worker` reconciles the public worker settlement and reports the payer and network fee in Base Sepolia ETH wei. `npm run verify:receipt -- --modular` also reports network fees for the recorded configuration and rejected actions. The totals include execution, L1 posting and operator fees. Fixture token payouts use a separate unit.

### Aave Base Sepolia discovery

`node script/aave-public-setup.mjs` prepares a public Aave liquidation against the executor named in `demo/aave-worker.json`: two Uniswap v4 WETH/USDC pools, governed Aave strategies with the 80/15/5 split, and a borrower opened at the maximum loan-to-value. It previews by default; `--send` writes and saves progress under `~/.flashsquad/`. `demo/aave-worker.json` runs the worker on that position with ENS identity, the ENS track record and treasury gas top-ups enabled.

`node script/aave-demo-round.mjs` opens a liquidation on cue for the demo. Borrower A supplies WETH, borrows USDC at the maximum loan-to-value, then withdraws collateral until its health factor is 1.002, so the next 0.2% ETH tick makes it liquidatable and the running worker settles it. Each step is chosen from on-chain state, so a rerun resumes where the last one stopped and leaves a parked position alone. It previews by default; `--send` writes. `--collateral` and `--target-hf` (basis points) change the size and the buffer. [First settlement on cue](https://sepolia.basescan.org/tx/0xbf197fdfd755971ea74921255216c0c03bda79c441032999f3d5d17823899cf7)

`npm run scout:aave -- 50000` scans the official Base Sepolia Aave V3 pool over the requested finalized block window. Add `--pair=<loan>,<collateral>` to filter by loan reserve and read the enabled collateral and live reserve debt at the same block. With `--strategy=<config.json>`, Scout pins the latest block, verifies that the modular strategy matches the Aave pool and pair, and simulates the direct sale and approved arbitrage routes. The config uses the same quote-policy fields as the modular Morpho scanner. Risk rechecks the chosen trade at the latest block. The command performs read-only calls. `--at-block=<number>` replays the quote at one historical block. [Aave address book](https://github.com/aave-dao/aave-address-book/blob/main/src/AaveV3BaseSepolia.sol)

With `--submit`, an optional `funding` array keeps agents running. Each rule takes `donorRole` (`scout`, `risk` or `treasury`), `recipientRole` (an agent), `asset` and the `agents:topup` limits. Before each tick the worker refills any agent below its low balance, for example `treasury` → `executor` gas after failed attempts. The Executor cannot donate here because the outbox owns its nonce. Funding transfers run on loopback Anvil or Base Sepolia and send at or below the worker's `maxFeePerGasWei`.

With `--submit`, an optional `forward` object forwards an agent's share. The executor pays the agents' share to the on-chain Scout wallet; when a Sniper candidate wins a settlement, the Scout wallet sends that settlement's `eachAgent` amount to the Sniper address in one transfer of the strategy's payout token. Set `"forward": { "recipients": { "sniper": "0x…" } }` and add a `scout` key to the signer file. The winning agent, the Scout wallet that pays and the Sniper address are journaled with the settlement, so another worker sharing the outbox cannot redirect the share, and the forward is journaled against the settlement hash before it is broadcast: a restart resends the same signed transaction, so each settlement pays its winner once. A forward waits while the Scout wallet has another transaction pending, and each Scout nonce is journaled for one forward only.

An executor deployed with a Sniper payee pays the Sniper in the settlement itself, so no forward is needed. Each plan carries a `sniperWon` flag that Risk signs with the rest of the plan. When it is set, the executor sends the Scout share to its immutable `sniper()` address and emits `SniperPaid`. The worker sets the flag when a Sniper candidate wins and detects the executor type from `sniper()`. It does not start with a `forward` object on such an executor, so a share cannot be paid twice. With ENS, `sniper.<namespace>` must resolve to `sniper()`. A settlement that paid the Sniper adds the Sniper name to the track record, with that settlement's `eachAgent` as its earnings. `node script/ens-agents.mjs --trace <hash>` then checks the `SniperPaid` event and the token transfer inside the settlement.

`node script/sniper-redeploy.mjs` deploys that executor next to the current one on Base Sepolia, with the same governed account, recipients, pools and split, and the `sniper` key from the key file as payee. It registers the new `executePlan` with the governed account, whitelists the executor for the trade and configuration functions, grants the trade function to the Risk and Executor roles, and moves Aave strategy A onto a new adapter. It previews by default; `--send` writes and saves progress under `~/.flashsquad/`. Set `FLASHSQUAD_REDEPLOY_RPC` and `FLASHSQUAD_REDEPLOY_STATE` to rehearse it on a fork. `demo/aave-worker.json` runs on the executor it deployed, [`0x53cd…c2d2`](https://sepolia.basescan.org/address/0x53cd1e3cf7c3bb613a7a31eba84f602de596c2d2), which pays [`sniper.flashsquad.eth`](https://sepolia.app.ens.domains/sniper.flashsquad.eth) directly. [Plan function registered](https://sepolia.basescan.org/tx/0x20c7c44906954a7884b17a8c9bcbda9edfa706e37f43129b451777d3bf26832d) · [Strategy A registered](https://sepolia.basescan.org/tx/0xa482a92e765fbb75491fb9d2189f99838c38a1ce95f0a6db9698d9059b2d33c8)

`npm run worker:aave -- /path/to/market.json --watch` uses the same worker, transaction journal, Risk signer and Executor as the Morpho command. Its config takes `aave: { "loan": "0x…", "collateral": "0x…" }` in place of `morpho` and `marketId`, along with `fromBlock`, `quotePolicy`, and the optional submission gas budget. Set `BASE_SEPOLIA_RPC_URL` to the Base Sepolia RPC or to a local fork with chain ID 84532. Use `--submit` only to enable settlement through a configured Bloxchain strategy. Dry runs and replays need no signers.

## Liquidation route decision

To include the historical Base fork and its route decision in local verification:

```bash
BASE_FORK_RPC=https://base-rpc.publicnode.com bash script/verify-local.sh
```

The replay passes one liquidation-only result and 28 liquidation-plus-arbitrage results to the same selector. It compares proceeds after repayment and modeled execution costs, keeps the liquidation-only route on a tie, and skips opportunities below the minimum. The historical case uses the oracle response observed in the auction transaction and an estimated cost reserve. The command prints the decision and minimum proceeds in USDC micros. It uses local chain execution and read-only archive RPC calls.

## Read-only profitability replay

`npm run economics:window -- /path/to/window.json` reconciles a complete evaluation window in USDC micros. The input names an `observed` or `replay` evidence source, a window label, `unit: "USDC micros"`, window-level `inference` and `rpc` costs, and included `attempts`. Each attempt has a unique `hash`, `status` (`SETTLED` or `REVERTED`), `network` expense and `capture` expense, such as an auction payment. A settled attempt also has `settlement` amounts for `gross`, `lp`, `agents`, `treasury` and `reserve`. Amounts are decimal strings. Include failed attempts and quote-only inference or RPC costs in the same window. The funding balance tests whether agent payouts plus the cost reserve cover the window's expenses. Use verified exchange rates for non-USDC expenses. Test-token amounts remain in the demo receipts.

`npm run economics:morpho -- 65980000 66079999` screens the first 20 single-position Morpho liquidations by chronological order with 100–100,000 USDC of debt and zero reported bad debt. At each parent block it checks health and collateral and quotes public v4 ERC-20 exits for the observed seized size. It compares the best quote against a governed gas estimate and also prices one additional failed attempt. Positive quotes are rechecked eight seconds before and after the parent snapshot. The gas model uses the original receipt's gas price and posting fee, and scenario costs for inference and RPC. Set `BASE_REPLAY_RPC_URL` to a Base archive endpoint if needed.

In a separate window, Base blocks 66,320,000–66,419,999, two of the 20 screened liquidations cleared modeled costs. Both settled through the modular executor on local historical forks. The first had one eligible parent-state block in the observed interval and the second had two. Both positions were ineligible eight seconds after the parent snapshot. Run the fork verification with `BASE_FORK_RPC` and `forge test --offline --match-contract MorphoCohortForkTest -vv`.

`npm run agents:topup -- /path/to/topup.json` previews a top-up between two of the executor's on-chain payout addresses. Input fields are `executor`, `strategyId`, `donorRole`, `recipientRole`, `asset` (`payout` or `native`), and decimal strings `lowBalance`, `targetBalance`, `donorFloor`, and `maxTransfer`. All limits are atomic units of the selected asset. The recipient must fall below the low balance and the donor keeps its configured reserve. Use `FLASHSQUAD_AGENT_RPC_URL` for the RPC. `--apply-local` requires loopback Anvil and the donor's key in an owner-only `FLASHSQUAD_AGENT_KEYS` file. `--apply` also sends on Base Sepolia at or below a decimal-string `maxFeePerGasWei`. The command verifies the recipient's received balance after the transfer.

`npm run agents:inference-payment -- /path/to/invoice.json` verifies a local Anvil fixture-token payment from Scout or Executor to Risk. The service operator supplies `executor`, `strategyId`, `payerRole`, `scenario` (`alone` or `combined`), payment transaction `hash`, `amount` in atomic payout-token units, and `earliestBlock`, both decimal strings. With the model credentials configured, set `FLASHSQUAD_INFERENCE_RECORDS` to an owner-only directory and add `--redeem` to request the model response. One payment can start one model request. The record shows whether a model supplied the response. Provider billing remains outside the fixture payment.

```bash
node script/replay.mjs
```

The replay watches the real Ethereum v4 native ETH/USDC pools at 1 bp and 5 bp. It reconstructs block-close prices from swap logs, screens the marginal spread after pool fees, and quotes each candidate round trip in one call to the v4 Quoter. It reads a block’s gas costs only when a gross-positive quote exists and re-quotes the selected size and direction at the next block close. Inference cost is a configurable estimate. The replay makes zero inference calls.

Set `REPLAY_EXTRA_POOLS` to a JSON array of up to ten hookless Ethereum v4 pool keys, each with `currency0`, `currency1`, `fee`, and `tickSpacing`. Use address order for the currencies and the zero address for native ETH. The replay searches USDC cycles with two to `REPLAY_MAX_HOPS` swaps (default four, maximum eight). Each route includes the 1 bp ETH/USDC rebate pool, with distinct pools and intermediate currencies. The replay considers up to 12 fee-filtered routes per changed block. Beyond two hops, the cost model adds `REPLAY_EXTRA_HOP_GAS` per hop (default 150,000 gas). This is a model assumption. The local settlement fixtures use ERC-20s and require a deployment-approved pool registry.

Use `REPLAY_END_BLOCK` and `REPLAY_BLOCKS` to pin a window. The default covers 64 recent blocks and the maximum is 10,000. A longer window may require an archive RPC via `ETHEREUM_REPLAY_RPC_URL`. Gas defaults to 950,000 units for a successful two-hop trade and 150,000 units per failed submission in the stress case. Adjust these with `REPLAY_TRADE_GAS` and `REPLAY_FAILED_GAS`. The default 1 gwei priority fee and $0.005 per reviewed opportunity are assumptions, configurable via `REPLAY_PRIORITY_GWEI` and `REPLAY_INFERENCE_MICRO_USDC`.

The result distinguishes conditional swap surplus, LP rebates, treasury receipts, consolidated desk net and stressed failed-submission gas. These are historical quotes on the observed chain path. They do not establish inclusion or capture, and executing trades would change subsequent pool state. Native ETH is used for the market study. The local executor uses the separate WETH fixture. The replay has no signer or transaction broadcast path.

### Base mainnet

```bash
REPLAY_CHAIN=base REPLAY_END_BLOCK=65911621 REPLAY_BLOCKS=4096 node script/replay.mjs
```

The Base baseline watches three hookless native ETH/USDC v4 pools at 5, 30 and 1 bp. The 5 bp pool receives the modeled rebate. Set `BASE_REPLAY_RPC_URL` to use a different provider. The replay re-quotes at the first reported block timestamp at least `REPLAY_DELAY_SECONDS` later, with an eight-second scenario as the default. The report distinguishes watched blocks with a single-swap price move of at least `REPLAY_VOLATILE_BPS` (default 80) from other watched blocks. Ethereum retains its existing next-block model.

Base fees use the historical block base fee, `REPLAY_PRIORITY_WEI` (default 1,000,000 wei), and oracle calls for the L1 data fee upper bound and operator fee. The unsigned transaction size is modeled as `REPLAY_BASE_TX_BYTES` (default 1,920 bytes) plus 128 bytes per additional hop. The local Bloxchain fixtures measured 1,876 and 2,132 unsigned bytes for two and four hops. The eight-second delay and configured gas units remain scenario inputs.

Set `REPLAY_LP_POLICY=gas-first` to compare a rebate calculated on gross surplus above the estimated successful transaction fee. This changes the replay only. Keep ordinary and volatile cohorts visible when comparing results. At the observed Base block cadence, the block limit supports short samples. Full-day evaluation requires a wider or resumable replay and suitable archive access.

## Base bot benchmark

```sh
node script/base-cohort.mjs
node script/base-cohort.mjs --latency-study
```

This read-only experiment verifies a repeated Aero Slipstream and ElfomoFi cycle from transaction receipts. It freezes the lower median input size, then quotes that size in a later block window at the first snapshot and again eight seconds later. A proposal survives only when both quotes clear the cost screen.

The latency study checks 30 fixed starting snapshots across three later windows. It re-quotes passing proposals at the first reported block timestamps at least one, two, and eight seconds later. The previously observed positive control is reported separately from those windows.

The JSON uses integer wei and applies the highest observed discovery-trade network fee as a proxy. Set `COHORT_LP_BPS` for the modeled gas-first LP rebate (default 4,000) and `COHORT_INFERENCE_WEI` for inference per proposal (default zero). `BASE_REPLAY_RPC_URL` overrides the public RPC. Quotes are independent historical reads. Actual inclusion, governed execution fees and agent operating costs require further measurement.

## Historical liquidation benchmark

```sh
node script/liquidation-benchmark.mjs
```

The benchmark reconciles one Base Morpho liquidation and its observed Bebop market-maker fill, then quotes the same collateral amount against selected Uniswap v3, Aero, and Uniswap v4 routes at the preceding block close. `BASE_REPLAY_RPC_URL` can point to an alternate Base archive provider. The observed ETH proceeds are valued in USDC at the liquidation block close. Alternative exits use the observed network fee as a proxy. For v4, the modeled payout covers debt, network fees, and 0.005 USDC of inference before splitting the surplus. The default is 72% LPs, 18% agents, and 10% treasury. `LIQUIDATION_LP_BPS` and `LIQUIDATION_AGENTS_BPS` override the first two shares, with treasury receiving the remainder. USDC values are in six-decimal token units. Returned amounts describe historical quote outputs. The benchmark does not recreate precise pre-transaction state, project actual LP mark-to-market returns, or send any transaction.

For an exact pre-transaction replay of a separate cbBTC liquidation with a public-pool exit, set `BASE_FORK_RPC` to a Base archive endpoint and run `forge test --offline --match-contract PublicExitForkTest -vv`. The opt-in Foundry fixture replays the historical state locally, then settles through Morpho and v4 and verifies the rebate and repayment. Its affordability floor is a fixture input. Gas reported by the fixture measures the ungoverned execution call. The default test run needs no archive RPC.

## Attribution

Rahul Bane directed the product design, chose the sponsor integrations and LP-first payout policy, and funded the public testnet demo. Codex assisted with protocol research, contracts and tests under `src/` and `test/`, the scripts under `script/`, the demo desk, and the narrative walkthrough. The desk uses deterministic simulation and approval checks. The demo video uses synthesized narration. Uniswap v4, Bloxchain, ENS and OpenZeppelin provide upstream protocol code or SDKs.

## License

MIT. See [LICENSE](LICENSE).
