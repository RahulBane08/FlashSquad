import { createPublicClient, erc20Abi, fallback, formatUnits, http, parseAbi, parseAbiItem, parseEventLogs } from "viem";
import { baseSepolia } from "viem/chains";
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
const strategies = {
  "0x8521e6f46ff54c271b07914de5a0f0dfac4002564e9813c84dda0ad0571561e5": "Morpho",
  "0x22155c634b15d1d99cd3bbf889800c9e1812f097039b60d825ecbe69f8119792": "Aave v3",
};
export const agentList = [
  { id: "scout", name: "Scout", ens: "scout.flashsquad.eth", role: "Finds eligible borrower positions." },
  { id: "sniper", name: "Sniper", ens: "sniper.flashsquad.eth", role: "Tests whether an arbitrage leg improves the baseline." },
  { id: "risk", name: "Risk", ens: "risk.flashsquad.eth", role: "Reviews the route and signs the governed plan." },
  { id: "executor", name: "Executor", ens: "exec.flashsquad.eth", role: "Submits the plan and confirms the transaction." },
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
      return {
        id: `84532-${log.transactionHash}-${log.logIndex}`,
        hash: log.transactionHash, block: String(log.blockNumber), borrower: p.borrower, timestamp: iso(block.timestamp),
        protocol: strategies[p.strategyId] ?? "Liquidation strategy",
        loan, collateral, winner, swaps: swaps.length, executionGasWei: String(executionWei), networkFeeWei: fullFee,
        transactionIndex: receipt.transactionIndex, logIndex: log.logIndex, pool: matchingDonation?.args.id, plan,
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
