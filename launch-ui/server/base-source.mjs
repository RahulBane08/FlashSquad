import { createPublicClient, erc20Abi, fallback, formatUnits, http, parseAbi, parseAbiItem, parseEventLogs } from "viem";
import { baseSepolia, sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import { readApprovedPlan } from "./receipt-plan.mjs";

export const executor = "0x53cd1e3cf7c3bb613a7a31eba84f602de596c2d2";
export const firstBlock = 67_896_495n;
const managerAbi = parseAbi([
  "function manager() view returns (address)",
  "function governedAccount() view returns (address)",
  "function recipients() view returns (address scout,address risk,address executor,address treasury)",
  "function sniper() view returns (address)",
  "function strategy(bytes32 id) view returns ((address adapter,address loan,address collateral,(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) rebatePool,(uint16 lpBps,uint16 agentsBps,uint16 treasuryBps) split,uint64 version,bool enabled))",
]);
const settled = parseAbiItem("event PlanSettled(bytes32 indexed strategyId,uint64 version,address indexed borrower,uint256 principal,uint256 debt,uint256 donation,uint256 netSurplus,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)");
const sniperPaid = parseAbiItem("event SniperPaid(bytes32 indexed strategyId,address indexed sniper,uint256 amount)");
const donate = parseAbiItem("event Donate(bytes32 indexed id,address indexed sender,uint256 amount0,uint256 amount1)");
const gasOracle = "0x420000000000000000000000000000000000000f";
const gasOracleAbi = parseAbi(["function getOperatorFee(uint256 gasUsed) view returns (uint256)"]);
const swap = parseAbiItem("event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)");
const transfer = parseAbiItem("event Transfer(address indexed from,address indexed to,uint256 value)");
const morphoLiquidate = parseAbiItem("event Liquidate(bytes32 indexed id,address indexed caller,address indexed borrower,uint256 repaidAssets,uint256 repaidShares,uint256 seizedAssets,uint256 badDebtAssets,uint256 badDebtShares)");
const aaveLiquidation = parseAbiItem("event LiquidationCall(address indexed collateralAsset,address indexed debtAsset,address indexed user,uint256 debtToCover,uint256 liquidatedCollateralAmount,address liquidator,bool receiveAToken)");
const anyLogs = (receipt, event) => parseEventLogs({ abi: [event], logs: receipt.logs, strict: true });
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// What the receipt proves beyond the payout: the v4 flash draw and repay, the lending protocol's own liquidation event
// (emitted for our adapter and this borrower), and every executor swap in order. Swap amounts are the executor's
// deltas: negative is paid, positive received. All values are base-unit strings.
export function receiptProof({ receipt, executor: executorAddress, manager, adapter, borrower, loan, collateral, principal }) {
  const loanTransfers = anyLogs(receipt, transfer).filter((event) => same(event.address, loan));
  const drawn = loanTransfers.filter((event) => same(event.args.from, manager) && same(event.args.to, executorAddress));
  const morpho = anyLogs(receipt, morphoLiquidate).filter((event) => same(event.args.caller, adapter) && same(event.args.borrower, borrower));
  const aave = anyLogs(receipt, aaveLiquidation).filter((event) => same(event.args.liquidator, adapter) && same(event.args.user, borrower)
    && same(event.args.collateralAsset, collateral) && same(event.args.debtAsset, loan));
  const liquidation = morpho.length === 1 ? { repaid: String(morpho[0].args.repaidAssets), seized: String(morpho[0].args.seizedAssets) }
    : aave.length === 1 ? { repaid: String(aave[0].args.debtToCover), seized: String(aave[0].args.liquidatedCollateralAmount) } : null;
  const [currency0] = [loan, collateral].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  const legs = anyLogs(receipt, swap).filter((event) => same(event.address, manager) && same(event.args.sender, executorAddress))
    .map(({ args }) => {
      const loanDelta = same(currency0, loan) ? args.amount0 : args.amount1;
      const collateralDelta = same(currency0, loan) ? args.amount1 : args.amount0;
      const sold = loanDelta < 0n ? ["loan", -loanDelta, "collateral", collateralDelta] : ["collateral", -collateralDelta, "loan", loanDelta];
      return { pool: args.id, fee: args.fee, paid: { side: sold[0], amount: String(sold[1]) }, received: { side: sold[2], amount: String(sold[3]) } };
    });
  return {
    // The first PoolManager -> executor transfer is the flash draw; the plan's principal is what the settlement repaid.
    flash: drawn.length ? { drawn: String(drawn[0].args.value), repaid: String(principal) } : null,
    liquidation, legs,
  };
}

const strategies = {
  "0x8521e6f46ff54c271b07914de5a0f0dfac4002564e9813c84dda0ad0571561e5": "Morpho",
  "0x22155c634b15d1d99cd3bbf889800c9e1812f097039b60d825ecbe69f8119792": "Aave v3",
};
export const agentList = [
  { id: "scout", name: "Scout", ens: "scout.flashsquad.eth", model: "AI agent · Llama 3.3", role: "Ranks liquidatable positions and suggests which routes to simulate." },
  { id: "sniper", name: "Sniper", ens: "sniper.flashsquad.eth", model: "AI agent · Llama 3.3", role: "Sizes an extra arbitrage leg; the desk keeps it only if the simulation beats liquidation alone." },
  { id: "risk", name: "Risk", ens: "risk.flashsquad.eth", model: "Deterministic agent", role: "Re-simulates the selected plan and signs it only if it clears the minimum surplus. No model." },
  { id: "executor", name: "Executor", ens: "exec.flashsquad.eth", model: "Deterministic agent", role: "Submits the signed plan through the governed account and confirms the transaction." },
];
const tokenAliases = {
  "0x4ad57a5253b95c38a3f1f37d1224f6faa3bfc58f": "mUSDC",
  "0x3903f9044376358fb5a7f67681a21e95ba894032": "mcbBTC",
};
const label = (details) => tokenAliases[details.address] ?? details.symbol;
const iso = (seconds) => new Date(Number(seconds) * 1000).toISOString();
const eventLogs = (receipt, address, event) => parseEventLogs({
  abi: [event], logs: receipt.logs.filter((log) => log.address.toLowerCase() === address.toLowerCase()), strict: true,
});

// The settlement's track record on ENS (Ethereum Sepolia): the Scout's name holds the winner of each settlement,
// written by the worker after the settlement confirms. null until written.
export const scoutName = "scout.flashsquad.eth";
export function createEnsReader(rpc = "https://ethereum-sepolia-rpc.publicnode.com") {
  const client = createPublicClient({ chain: sepolia, transport: http(rpc, { timeout: 10_000, retryCount: 0 }) });
  return async (hash) => {
    const key = `flashsquad.winner:${baseSepolia.id}:${hash.toLowerCase()}`;
    const value = await client.getEnsText({ name: normalize(scoutName), key });
    return value ? { name: scoutName, key, value } : null;
  };
}

export function createBaseSource(rpc, address = executor) {
  const defaultRpc = baseSepolia.rpcUrls.default.http[0];
  const primary = http(rpc, { timeout: 10_000, retryCount: 0, batch: { batchSize: 15 } });
  const transport = rpc === defaultRpc ? primary : fallback([
    primary, http(defaultRpc, { timeout: 8_000, retryCount: 0 }),
  ], { retryCount: 0 });
  const client = createPublicClient({ chain: baseSepolia, transport });
  const tokens = new Map();
  let roles;

  async function wallets() {
    if (!roles) {
      const read = (functionName) => client.readContract({ address, abi: managerAbi, functionName });
      const [recipients, sniper, manager, governedAccount] = await Promise.all([
        read("recipients"), read("sniper"), read("manager"), read("governedAccount"),
      ]);
      const [scout, risk, executorWallet, treasury] = recipients;
      roles = { scout, risk, executor: executorWallet, treasury, sniper, manager, governedAccount };
    }
    return roles;
  }

  async function token(tokenAddress) {
    const key = tokenAddress.toLowerCase();
    if (tokens.has(key)) return tokens.get(key);
    const read = (functionName) => client.readContract({ address: key, abi: erc20Abi, functionName });
    const [decimals, symbol] = await Promise.all([read("decimals"), read("symbol")]);
    const result = { address: key, symbol, decimals };
    tokens.set(key, result);
    return result;
  }

  return {
    safeBlock: () => client.getBlock({ blockTag: "safe", includeTransactions: false }),
    async blockHash(blockNumber) {
      return (await client.getBlock({ blockNumber, includeTransactions: false })).hash;
    },
    settlements: (fromBlock, toBlock) => client.getLogs({ address, event: settled, fromBlock, toBlock, strict: true }),
    async capture(log) {
      const [receipt, block, policy, identities, transaction] = await Promise.all([
        client.getTransactionReceipt({ hash: log.transactionHash }),
        client.getBlock({ blockNumber: log.blockNumber, includeTransactions: false }),
        client.readContract({ address, abi: managerAbi, functionName: "strategy", args: [log.args.strategyId], blockNumber: log.blockNumber }),
        wallets(),
        client.getTransaction({ hash: log.transactionHash }).catch(() => null),
      ]);
      const actual = eventLogs(receipt, address, settled).find((event) => event.logIndex === log.logIndex);
      if (receipt.status !== "success" || receipt.blockHash !== block.hash || log.blockHash !== block.hash || !actual) {
        throw new Error("Settlement receipt is not canonical");
      }
      const p = actual.args;
      if (p.donation + 3n * p.eachAgent + p.treasuryPayout !== p.netSurplus) {
        throw new Error("Recorded surplus does not reconcile with its payouts");
      }
      const [loan, collateral, operatorFee] = await Promise.all([
        token(policy.loan), token(policy.collateral), client.readContract({
          address: gasOracle, abi: gasOracleAbi, functionName: "getOperatorFee", args: [receipt.gasUsed], blockNumber: log.blockNumber,
        }).catch(() => null),
      ]);
      const donations = eventLogs(receipt, identities.manager, donate).filter((event) => event.args.sender.toLowerCase() === address);
      const matchingDonation = donations.find((event) => event.args.amount0 + event.args.amount1 === p.donation);
      if (p.donation > 0n && !matchingDonation) throw new Error("LP rebate disagrees with the Uniswap v4 donation");
      const sniperEvents = eventLogs(receipt, address, sniperPaid).filter((event) => event.args.strategyId === p.strategyId);
      if (sniperEvents.length > 1 || sniperEvents.some((event) => event.args.amount !== p.eachAgent ||
        event.args.sniper.toLowerCase() !== identities.sniper.toLowerCase())) {
        throw new Error("Sniper payment disagrees with the settlement");
      }
      const winner = sniperEvents.length ? "sniper" : "scout";
      const swaps = eventLogs(receipt, identities.manager, swap).filter((event) => event.args.sender.toLowerCase() === address);
      const executionWei = receipt.gasUsed * receipt.effectiveGasPrice;
      const fullFee = receipt.l1Fee == null || operatorFee === null ? null : String(executionWei + receipt.l1Fee + operatorFee);
      const plan = readApprovedPlan({ transaction, executor: address, governedAccount: identities.governedAccount, risk: identities.risk, payout: p });
      const proof = receiptProof({ receipt, executor: address, manager: identities.manager, adapter: policy.adapter,
        borrower: p.borrower, loan: loan.address, collateral: collateral.address, principal: p.principal });
      return {
        id: `84532-${log.transactionHash}-${log.logIndex}`,
        hash: log.transactionHash, block: String(log.blockNumber), borrower: p.borrower, timestamp: iso(block.timestamp),
        protocol: strategies[p.strategyId] ?? "Liquidation strategy",
        loan, collateral, winner, swaps: swaps.length, executionGasWei: String(executionWei), networkFeeWei: fullFee,
        transactionIndex: receipt.transactionIndex, logIndex: log.logIndex, pool: matchingDonation?.args.id, plan, proof,
        rebateFee: policy.rebatePool.fee, version: String(p.version),
        governance: plan ? { account: identities.governedAccount, risk: identities.risk, broadcaster: transaction.from } : null,
        amounts: Object.fromEntries(Object.entries(p).filter(([, value]) => typeof value === "bigint").map(([key, value]) => [key, String(value)])),
      };
    },
    async balances(tokenAddresses, blockNumber) {
      const { manager, governedAccount, ...identities } = await wallets();
      const metadata = await Promise.all(tokenAddresses.map(token));
      const balances = await Promise.all(Object.entries(identities).map(async ([role, wallet]) => {
        const [gas, ...tokenBalances] = await Promise.all([
          client.getBalance({ address: wallet, blockNumber }),
          ...metadata.map(({ address: tokenAddress }) => client.readContract({
            address: tokenAddress, abi: erc20Abi, functionName: "balanceOf", args: [wallet], blockNumber,
          })),
        ]);
        return [role, {
          address: wallet, gas_balance_eth: formatUnits(gas, 18),
          balances: Object.fromEntries(tokenBalances.map((value, i) => [metadata[i].address, {
            token: label(metadata[i]), value: formatUnits(value, metadata[i].decimals),
          }])),
        }];
      }));
      return Object.fromEntries(balances);
    },
  };
}

export function displayToken(metadata) {
  return label(metadata);
}
