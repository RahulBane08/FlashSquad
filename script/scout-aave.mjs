import assert from "node:assert/strict";
import { createPublicClient, getAddress, http, parseAbi, parseAbiItem } from "viem";
import { baseSepolia } from "viem/chains";

// Official Aave V3 Base Sepolia address book.
const pool = "0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27";
const borrowEvent = parseAbiItem(
  "event Borrow(address indexed reserve,address user,address indexed onBehalfOf,uint256 amount,uint8 interestRateMode,uint256 borrowRate,uint16 indexed referralCode)",
);
const abi = parseAbi([
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase,uint256 totalDebtBase,uint256 availableBorrowsBase,uint256 currentLiquidationThreshold,uint256 ltv,uint256 healthFactor)",
]);

const window = process.argv[2] ?? "20000";
assert.ok(process.argv.length <= 3 && /^[1-9]\d{0,4}$/.test(window) && Number(window) <= 50_000,
  "Pass a scan window of 1–50,000 blocks");
const client = createPublicClient({
  chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com"),
});
assert.equal(await client.getChainId(), baseSepolia.id, "Aave Scout requires Base Sepolia");
const block = await client.getBlock({ blockTag: "finalized" });
const fromBlock = block.number + 1n - BigInt(window);
const borrowers = new Set();

for (let start = fromBlock; start <= block.number; start += 2000n) {
  const end = start + 1999n;
  const logs = await client.getLogs({
    address: pool, event: borrowEvent, fromBlock: start, toBlock: end < block.number ? end : block.number, strict: true,
  });
  for (const { args } of logs) borrowers.add(getAddress(args.onBehalfOf));
}

const accounts = [...borrowers];
const positions = [];
for (let offset = 0; offset < accounts.length; offset += 20) {
  const batch = accounts.slice(offset, offset + 20);
  const results = await client.multicall({
    allowFailure: false, deployless: true, blockNumber: block.number,
    contracts: batch.map((borrower) => ({ address: pool, abi, functionName: "getUserAccountData", args: [borrower] })),
  });
  for (const [index, [collateral, debt, , , , healthFactor]] of results.entries()) {
    if (debt === 0n) continue;
    positions.push({ borrower: batch[index], collateral, debt, healthFactor, liquidatable: healthFactor < 10n ** 18n });
  }
}
assert.equal((await client.getBlock({ blockNumber: block.number })).hash, block.hash, "Aave snapshot changed");
console.log(JSON.stringify({ chainId: baseSepolia.id, pool, fromBlock, blockNumber: block.number, blockHash: block.hash,
  discovered: accounts.length, positions }, (_, value) => typeof value === "bigint" ? String(value) : value));
