import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readInnerOutcomes } from "@bloxchain/sdk";
import { createPublicClient, decodeFunctionData, http, parseAbiItem, parseEventLogs } from "viem";
import { baseSepolia, sepolia } from "viem/chains";
import { paidRoles, resolveAgentDirectory } from "./ens-directory.mjs";
import { baseNetworkFee } from "./base-network-fee.mjs";

const load = (relative) => JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8"));
const mode = process.argv[2];
assert.ok(process.argv.length === 2 || (process.argv.length === 3 && ["--combined", "--modular"].includes(mode)),
  "Use --combined or --modular to verify those receipts");
const modular = mode === "--modular";
const fixture = modular ? "modular.json" : mode === "--combined" ? "combined.json" : "receipt.json";
const proof = load(`../demo/${fixture}`);
const networks = {
  "base-sepolia": { chain: baseSepolia, rpc: process.env.BASE_SEPOLIA_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com" },
  sepolia: { chain: sepolia, rpc: process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com" },
};
const environment = networks[proof.environment];
assert.ok(environment, "A public testnet receipt is required");
const client = createPublicClient({ chain: environment.chain, transport: http(environment.rpc) });
assert.equal(await client.getChainId(), proof.chainId);
const [accepted, rejected, acceptedTx, rejectedTx] = await Promise.all([
  client.getTransactionReceipt({ hash: proof.allowed }),
  client.getTransactionReceipt({ hash: proof.blocked.hash }),
  client.getTransaction({ hash: proof.allowed }),
  client.getTransaction({ hash: proof.blocked.hash }),
]);
assert.equal(accepted.status, "success");
assert.equal(rejected.status, "reverted");
assert.equal(rejected.logs.length, 0);
assert.equal(accepted.to.toLowerCase(), proof.governedAccount.toLowerCase());
assert.equal(rejected.to.toLowerCase(), accepted.to.toLowerCase());
assert.notEqual(acceptedTx.from.toLowerCase(), rejectedTx.from.toLowerCase());
assert.equal(acceptedTx.input, rejectedTx.input, "Both actors must submit the same signed payload");

const accountAbi = load("../node_modules/@bloxchain/contracts/artifacts/BasicAccount.json").abi;
const call = decodeFunctionData({ abi: accountAbi, data: acceptedTx.input });
assert.equal(call.functionName, "requestAndApproveExecution");
const { requester, target } = call.args[0].txRecord.params;
assert.equal(target.toLowerCase(), proof.executor.toLowerCase());
const actors = { scout: rejectedTx.from, risk: requester, exec: acceptedTx.from };
const measured = [{ action: "settlement", receipt: accepted }, { action: "unauthorized-scout", receipt: rejected }];

const settlementEvent = parseAbiItem(modular
  ? "event PlanSettled(bytes32 indexed strategyId,uint64 version,address indexed borrower,uint256 principal,uint256 debt,uint256 donation,uint256 netSurplus,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)"
  : "event LiquidationSettled(address indexed borrower,uint256 principal,uint256 collateral,uint256 debt,uint256 sale,uint256 arbGain,uint256 netSurplus,uint256 lpDonation,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)",
);
const donateEvent = parseAbiItem("event Donate(bytes32 indexed id,address indexed sender,uint256 amount0,uint256 amount1)");
const eventAt = (event, address, receipt = accepted) => {
  const logs = receipt.logs.filter((log) => log.address.toLowerCase() === address.toLowerCase());
  const matches = parseEventLogs({ abi: [event], eventName: event.name, logs });
  assert.equal(matches.length, 1, `Expected one ${event.name} event`);
  return matches[0].args;
};
const payout = eventAt(settlementEvent, proof.executor);
const donation = eventAt(donateEvent, proof.manager);
assert.equal(donation.sender.toLowerCase(), proof.executor.toLowerCase());
const lpDonation = modular ? payout.donation : payout.lpDonation;
assert.equal(lpDonation, donation.amount0 + donation.amount1);
assert.equal(lpDonation + 3n * payout.eachAgent + payout.treasuryPayout, payout.netSurplus);
assert.equal(lpDonation, payout.netSurplus * BigInt(proof.surplusSplit.lpBps) / 10_000n);
assert.equal(payout.eachAgent, payout.netSurplus * BigInt(proof.surplusSplit.agentsBps) / 30_000n);
if (modular) {
  const [configured, blockedConfig, configTx, blockedConfigTx] = await Promise.all([
    client.getTransactionReceipt({ hash: proof.configured }),
    client.getTransactionReceipt({ hash: proof.blockedConfig.hash }),
    client.getTransaction({ hash: proof.configured }),
    client.getTransaction({ hash: proof.blockedConfig.hash }),
  ]);
  assert.equal(configured.status, "success");
  assert.equal(blockedConfig.status, "reverted");
  assert.equal(blockedConfig.logs.length, 0);
  assert.equal(configTx.input, blockedConfigTx.input);
  assert.equal(blockedConfigTx.from.toLowerCase(), actors.exec.toLowerCase());
  assert.equal(configured.to.toLowerCase(), proof.governedAccount.toLowerCase());
  measured.push({ action: "configuration", receipt: configured }, { action: "unauthorized-configuration", receipt: blockedConfig });
  const splitEvent = parseAbiItem("event SplitUpdated(bytes32 indexed strategyId,uint64 version,uint16 lpBps,uint16 agentsBps,uint16 treasuryBps)");
  const changed = eventAt(splitEvent, proof.executor, configured);
  assert.equal(changed.strategyId, payout.strategyId);
  assert.equal(changed.version, payout.version);
  assert.equal(changed.lpBps, proof.surplusSplit.lpBps);
  assert.equal(changed.agentsBps, proof.surplusSplit.agentsBps);
  assert.equal(changed.treasuryBps, proof.surplusSplit.treasuryBps);
  if (proof.stale) {
    const [stale, staleTx] = await Promise.all([
      client.getTransactionReceipt({ hash: proof.stale.hash }), client.getTransaction({ hash: proof.stale.hash }),
    ]);
    assert.equal(stale.status, "success");
    assert.equal(stale.to.toLowerCase(), proof.governedAccount.toLowerCase());
    assert.equal(staleTx.from.toLowerCase(), actors.exec.toLowerCase());
    assert.ok(stale.blockNumber >= configured.blockNumber && stale.blockNumber <= accepted.blockNumber);
    assert.equal(parseEventLogs({ abi: [settlementEvent], logs: stale.logs }).length, 0);
    const abi = [{ type: "error", name: "StalePolicy", inputs: [
      { name: "planned", type: "uint64" }, { name: "current", type: "uint64" },
    ] }];
    const failures = readInnerOutcomes(stale, { address: proof.governedAccount, abi });
    assert.equal(failures.length, 1);
    assert.equal(failures[0].failure?.errorName, "StalePolicy");
    measured.push({ action: "stale-trade", receipt: stale });
  }
} else {
  assert.equal(payout.sale + payout.arbGain - payout.debt - payout.costReserve, payout.netSurplus);
  assert.equal(payout.arbGain > 0n, proof.strategy === "LIQUIDATION_PLUS_ARB");
}
for (const [key, value] of Object.entries(payout)) {
  assert.equal(String(value).toLowerCase(), proof.payout[key].toLowerCase(), `Receipt differs for ${key}`);
}

const namespace = process.env.FLASHSQUAD_ENS_NAMESPACE;
const directory = namespace ? await resolveAgentDirectory(createPublicClient({
  chain: sepolia,
  transport: http(process.env.SEPOLIA_RPC_URL ?? networks.sepolia.rpc),
}), namespace) : null;
if (directory) {
  // The executor pays Scout, Risk and Executor; Sniper is paid by Scout's forward and is not in this receipt.
  for (const [role, record] of paidRoles.map((role) => [role, directory[role]])) {
    assert.equal(record.address?.toLowerCase(), actors[role].toLowerCase(), `ENS address mismatch for ${record.name}`);
    assert.ok(record.context && record.web, `Missing text records for ${record.name}`);
  }
}
const networkFees = proof.environment === "base-sepolia" ? await Promise.all(measured.map(async ({ action, receipt }) => ({
  action, hash: receipt.transactionHash, payer: receipt.from, ...await baseNetworkFee(client, receipt),
}))) : undefined;
console.log(JSON.stringify({
  environment: proof.environment,
  accepted: proof.allowed,
  rejected: proof.blocked.hash,
  actors,
  lpDonationAtomic: String(lpDonation),
  ...(modular && { configured: proof.configured, version: String(payout.version), blockedConfig: proof.blockedConfig.hash }),
  poolId: donation.id,
  directory,
  networkFees,
}, (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
