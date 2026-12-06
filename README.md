# FlashSquad

FlashSquad is a governed liquidation desk run by five autonomous agents: **Scout, Sniper, Risk, Exec and Steward**. It borrows from Uniswap v4 and shares liquidation surplus with LPs. Scout compares a collateral sale alone with a sale followed by arbitrage. Risk rechecks the result and signs the minimum surplus and exact route. Executor submits the signed call through Bloxchain. One transaction liquidates, settles the original draw, and distributes the surplus.

**Live desk:** [flashsquad.vercel.app](https://flashsquad.vercel.app) · feed [`/api/desk`](https://flashsquad.vercel.app/api/desk). Cloud workers run around the clock on Base Sepolia across two markets:

- **Aave V3**: the real Base Sepolia Aave market and its Chainlink ETH feed. A borrower is parked just above health factor 1, and the agents liquidate it on their own when ETH ticks down.
- **Morpho Blue**: a demo market on a mock oracle, so a fresh liquidation arrives every 10 to 15 minutes. Every third round is set up so that liquidation alone wins; the other rounds let Sniper's liquidation-plus-arbitrage route win. The desk shows both route types side by side.

## Notable settlements

| What it shows | Settlement |
|---|---|
| **Real market, no human:** a real Chainlink ETH drop ($1409 → $1403) made an Aave borrower liquidatable; the cloud agents liquidated it and added an arbitrage leg (0.29 USDC beat liquidation alone at 0.23), and donated 0.23 USDC to LPs | [`0x2bf8…9b77`](https://sepolia.basescan.org/tx/0x2bf82003abc54efdefad6cd99d1aba4e86d5b1f8341049a2c6262200ccd19b77) |
| Liquidation alone wins when there is no arbitrage to take (Morpho) | [`0x24ba…9cd9`](https://sepolia.basescan.org/tx/0x24bad93bab32b53107bb4e3ce9fb4a67cd311724167cce7535c104bb76899cd9) |
| Liquidation plus arbitrage wins (Morpho), 158.55 vs 155.69 DEMO_USDC | [`0xbc2b…100e`](https://sepolia.basescan.org/tx/0xbc2bfc395fb8e498abd4fdadd91bf9ffedbdc57f836fa4a0c32bebd23c3a100e) |
| A Steward change held on chain, then cancelled by the operator (Bloxchain) | [`0xfee6…2d58`](https://sepolia.basescan.org/tx/0xfee61b056fae416731ae72e225b5d0f07ff5a9e001e22c5fe00df39e04242d58) |

## Deployed contracts (Base Sepolia)

| Contract | Address |
|---|---|
| Liquidation executor (pays Scout, Risk, Exec and Sniper) | [`0x53cd…c2d2`](https://sepolia.basescan.org/address/0x53cd1e3cf7c3bb613a7a31eba84f602de596c2d2) |
| Bloxchain governed account | [`0xFFf7…0234`](https://sepolia.basescan.org/address/0xFFf7977538331AF5fFDDd65cA99dC6B3bc3c0234) |
| Aave V3 adapter, strategy A (USDC debt, WETH collateral) | [`0xc56d…cdc45`](https://sepolia.basescan.org/address/0xc56d3bec7addd854e2fc34f5c51d03d44f6cdc45) |
| Uniswap v4 PoolManager | [`0x05E7…3408`](https://sepolia.basescan.org/address/0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408) |
| Aave V3 Pool | [`0x8bAB…aE27`](https://sepolia.basescan.org/address/0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27) |
| Earlier executor (Morpho fixture, Scout forwards Sniper's share) | [`0x27ed…f905`](https://sepolia.basescan.org/address/0x27ed5ca81808249e3061cd739b0e0a6095c0f905) |

Agent names live on Ethereum Sepolia under `flashsquad.eth`: [scout](https://sepolia.app.ens.domains/scout.flashsquad.eth), [risk](https://sepolia.app.ens.domains/risk.flashsquad.eth), [exec](https://sepolia.app.ens.domains/exec.flashsquad.eth), [sniper](https://sepolia.app.ens.domains/sniper.flashsquad.eth). Gas top-ups for the agents come from the treasury's ETH, which it buys with the USDC it earns ([agents pay their own way](#agents-pay-their-own-way)).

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

## Agent profiles

Each agent has its own key and on-chain role, and the four liquidation agents each have an ENS name. They run inside each market's worker process; the Steward runs as its own process. Scout, Sniper and Steward use an LLM on Cloudflare Workers AI, and Risk uses one to explain its decisions. If the model is unavailable, Scout and Sniper fall back to rules and keep liquidating; the Steward simply skips that turn. Risk and Exec are deterministic by design: the agents that sign and submit funds re-check every number instead of trusting a model.

| Agent | Decides | Model |
|---|---|---|
| Scout | Which routes to explore; the best simulated surplus wins | Llama 3.3 (rules fallback) |
| Sniper | Proposes an arbitrage leg and its size | Llama 3.3 (rules fallback) |
| Risk | Re-simulates and signs the minimum surplus | Deterministic decision, explained by Llama 3.3 |
| Exec | Submits through the Bloxchain governed account | Deterministic |
| Steward | Strategy changes, held on chain for the operator | gpt-oss-120b |

### Scout

**`scout.flashsquad.eth`**

Simulates the collateral sale and any candidate arbitrage legs at the same block. Sends the best route that clears the configured net surplus floor for review.

### Risk

**`risk.flashsquad.eth`**

Simulates the route again and signs the exact liquidation parameters and minimum surplus for the governed account. The decision is deterministic; afterwards Risk explains it in one plain sentence (Llama 3.3), shown on the desk's agent feed. The sentence may not contain numbers, so the model can describe a decision but never change one.

### Exec

**`exec.flashsquad.eth`**

Checks the signed parameters and submits the transaction. Bloxchain controls which account can submit and which executor contract it may call.

### Sniper

**`sniper.flashsquad.eth`**

Reads the gap between the two v4 pools and proposes an arbitrage leg and its size (Llama 3.3 on Workers AI, with a rules fallback). When the liquidation-plus-arbitrage route wins, Sniper is paid the Scout share on chain.

### Steward

Watches recent settlements and proposes strategy changes (`gpt-oss-120b`). It cannot change the payout split, and any pool or strategy change waits on chain for the operator. See [Steward: review before settle](#steward-review-before-settle-bloxchain-time-lock).

## Agents pay their own way

- **Inference.** Every answered model call by Scout, Sniper and Risk is metered (input and output tokens) and priced at Cloudflare's published Workers AI rates. Every 30 minutes each agent pays its bill from its own wallet, in the USDC it earns on the Aave market, to the treasury that runs the model account. Bills under 0.01 USDC, or that an agent cannot yet cover in USDC or gas, carry forward until it can. The Steward earns nothing, so the treasury covers its calls. Code: [`inference-billing.mjs`](script/inference-billing.mjs).
- **Gas.** The treasury swaps the USDC it earns for ETH in our Uniswap v4 pool, never paying more than 3% above the Chainlink price, and that ETH funds the agents' gas top-ups (including Risk's, for its inference payments). First refuel: [swap](https://sepolia.basescan.org/tx/0xb80efb9b0f1961cc05746412ee2cd4124888b295cb3bfec6ff9331651f724bb7). Code: [`treasury-refuel.mjs`](script/treasury-refuel.mjs).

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
| Settlement track record | After each settlement the winning agent is written to ENS (best effort); the desk reads it back |

```bash
node script/ens-payment-preference.mjs    # reads all four records (dry run)
node script/ens-agent-registry.mjs        # verifies both halves of each registry link (dry run)
```

## Public testnet demonstration

The Base Sepolia demo liquidated a seeded position, ran the selected route through Bloxchain, and donated 126.13 demo USDC to the v4 pool. The same account rejected Scout's unauthorized submission. [Governed account](https://sepolia.basescan.org/address/0x470982F9D4D767D156a865aeE57DADE430Dc6545) · [Accepted liquidation](https://sepolia.basescan.org/tx/0x774fc4466097400a3d5d19a803d59e8f5c2d05e73f9c919b4e18c2319408b746) · [Rejected submission](https://sepolia.basescan.org/tx/0x53877259ad4ddb1cd65ec6d45a66ab5dc89a271864f568e783404d9218dcaf13)

The second Base Sepolia demo seeded a price skew. The selector added a 23.16 demo USDC arbitrage gain before the extra cost reserve and donated 141.37 demo USDC to LPs. The arbitrage leg and liquidation repaid the same draw. [Combined transaction](https://sepolia.basescan.org/tx/0xc6e9b203df6b7e6b7721e11e1335fe926eee501a4522591775cd35ea83f12045) · [Rejected submission](https://sepolia.basescan.org/tx/0x1b017241c96d9cd826c4bc38e374782dc9362d43c5e55b7b4df0e5bb0db65dc0)

The current governed account also enforces who may change configuration. Both transactions below carry the same Recovery-signed `setPoolPermission` call for the Morpho strategy. The Scout key holds no Bloxchain role, and the guard reverted its submission with `NoPermission(scout)`. The Setup key submitted the identical payload, and the change completed at policy version 5. [Governed account](https://sepolia.basescan.org/address/0xFFf7977538331AF5fFDDd65cA99dC6B3bc3c0234) · [Rejected configuration change](https://sepolia.basescan.org/tx/0x372fd586a261d30d4f99bc5e1a6f4e7a6ab50a75a1db529c6e14de7fc29f3b97) · [Allowed configuration change](https://sepolia.basescan.org/tx/0xf98ee99e2283dbd1c4cc8bf1075b14641348d598499bfb0a9a0298df9be671e6)

Run commands for these demos are in [docs/DETAILS.md](docs/DETAILS.md#testnet-demo-commands).

## Continuous demo rounds

`script/demo-cycle.mjs` keeps Morpho liquidation targets coming for the running workers. It opens a demo round, waits for the worker's `Liquidate` log, pauses (10 to 15 minutes in the cloud), and opens the next. When the sale pool's discount to the alternative pool passes 3000 bps, `script/morpho-repeg.mjs` buys collateral back to a 1000 bps gap first, so the Sniper still has an arbitrage leg to find. The cycle pauses while the owner or executor wallet holds less than 0.0005 ETH.

```bash
node --env-file=.env.flashsquad.local script/demo-cycle.mjs --cycles=3   # omit --cycles to run until stopped
node --env-file=.env.flashsquad.local script/morpho-repeg.mjs            # dry run: shows the current gap
```

The first round and every third round after it (`--liquidation-only-every=3`) re-peg the sale pool 200 bps above the alternative pool instead. Then liquidation alone is the better route, and the workers choose it. [Liquidation-only settlement](https://sepolia.basescan.org/tx/0x24bad93bab32b53107bb4e3ce9fb4a67cd311724167cce7535c104bb76899cd9) · [Liquidation-plus-arbitrage settlement](https://sepolia.basescan.org/tx/0xbc2bfc395fb8e498abd4fdadd91bf9ffedbdc57f836fa4a0c32bebd23c3a100e)

On Aave, the cloud supervisor runs [`script/aave-round-once.mjs`](script/aave-round-once.mjs) every 10 minutes: it re-pegs the Aave sale pool to the oracle, then funds a borrower and parks it at health factor 1.002. A large enough real ETH drop on the Chainlink feed makes it liquidatable, and the Aave worker settles it with no human involved.

One re-peg on Base Sepolia moved the gap from 3052 to 1000 bps: [re-peg swap](https://sepolia.basescan.org/tx/0xab12ed4e0b2a148fa4af967ece5667fa44881cd21d0c4977e454b5a241f13a5d).

## More detail

[docs/DETAILS.md](docs/DETAILS.md) has the local fixture, run commands, the read-only Scout, the route decision, profitability replay and benchmarks.

## Attribution

Rahul Bane directed the product design, chose the sponsor integrations and LP-first payout policy, and funded the public testnet demo. Codex assisted with protocol research, contracts and tests under `src/` and `test/`, the scripts under `script/`, the demo desk, and the narrative walkthrough. The desk uses deterministic simulation and approval checks. The demo video uses synthesized narration. Uniswap v4, Bloxchain, ENS and OpenZeppelin provide upstream protocol code or SDKs.

## License

MIT. See [LICENSE](LICENSE).
