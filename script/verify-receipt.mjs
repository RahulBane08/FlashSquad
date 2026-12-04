import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPublicClient, decodeFunctionData, http, parseAbiItem, parseEventLogs } from "viem";
import { baseSepolia, sepolia } from "viem/chains";
import { resolveAgentDirectory } from "./ens-directory.mjs";

const load = (relative) => JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8"));
assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--combined"),
  "Use --combined to verify the seeded arbitrage receipt");
const proof = load(process.argv[2] === "--combined" ? "../demo/combined.json" : "../demo/receipt.json");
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

const settlementEvent = parseAbiItem(
  "event LiquidationSettled(address indexed borrower,uint256 principal,uint256 collateral,uint256 debt,uint256 sale,uint256 arbGain,uint256 netSurplus,uint256 lpDonation,uint256 costReserve,uint256 eachAgent,uint256 treasuryPayout)",
);
const donateEvent = parseAbiItem("event Donate(bytes32 indexed id,address indexed sender,uint256 amount0,uint256 amount1)");
const eventAt = (event, address) => {
  const logs = accepted.logs.filter((log) => log.address.toLowerCase() === address.toLowerCase());
  const matches = parseEventLogs({ abi: [event], eventName: event.name, logs });
  assert.equal(matches.length, 1, `Expected one ${event.name} event`);
  return matches[0].args;
};
const payout = eventAt(settlementEvent, proof.executor);
const donation = eventAt(donateEvent, proof.manager);
assert.equal(donation.sender.toLowerCase(), proof.executor.toLowerCase());
assert.equal(payout.lpDonation, donation.amount0 + donation.amount1);
assert.equal(payout.sale + payout.arbGain - payout.debt - payout.costReserve, payout.netSurplus);
assert.equal(payout.lpDonation + 3n * payout.eachAgent + payout.treasuryPayout, payout.netSurplus);
assert.equal(payout.lpDonation, payout.netSurplus * BigInt(proof.surplusSplit.lpBps) / 10_000n);
assert.equal(payout.arbGain > 0n, proof.strategy === "LIQUIDATION_PLUS_ARB");
for (const [key, value] of Object.entries(payout)) {
  assert.equal(String(value).toLowerCase(), proof.payout[key].toLowerCase(), `Receipt differs for ${key}`);
}

const namespace = process.env.FLASHSQUAD_ENS_NAMESPACE;
const directory = namespace ? await resolveAgentDirectory(createPublicClient({
  chain: sepolia,
  transport: http(process.env.SEPOLIA_RPC_URL ?? networks.sepolia.rpc),
}), namespace) : null;
if (directory) {
  for (const [role, record] of Object.entries(directory)) {
    assert.equal(record.address?.toLowerCase(), actors[role].toLowerCase(), `ENS address mismatch for ${record.name}`);
    assert.ok(record.context && record.web, `Missing text records for ${record.name}`);
  }
}
console.log(JSON.stringify({
  environment: proof.environment,
  accepted: proof.allowed,
  rejected: proof.blocked.hash,
  actors,
  lpDonationAtomic: String(payout.lpDonation),
  poolId: donation.id,
  directory,
}, null, 2));
