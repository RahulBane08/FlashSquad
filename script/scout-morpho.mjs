import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPublicClient, getAddress, http } from "viem";
import { baseSepolia, foundry } from "viem/chains";
import { quoteMorphoOpportunities } from "./morpho-opportunities.mjs";
import { scanMorphoMarket } from "./morpho-scout.mjs";

assert.equal(process.argv.length, 3, "Pass a local JSON config containing morpho, marketId and fromBlock");
const { morpho, marketId, fromBlock, quotePolicy } = JSON.parse(await readFile(process.argv[2], "utf8"));
assert.ok(typeof marketId === "string" && /^0x[0-9a-f]{64}$/i.test(marketId), "Invalid market ID");
assert.ok(typeof fromBlock === "string" && /^\d+$/.test(fromBlock), "fromBlock must be a decimal string");
const client = createPublicClient({
  transport: http(process.env.MORPHO_SCOUT_RPC_URL ?? "http://127.0.0.1:8545", { timeout: 15_000, retryCount: 1 }),
});
const chainId = await client.getChainId();
assert.ok([foundry.id, baseSepolia.id].includes(chainId), "Use Anvil or Base Sepolia");
const blockTag = quotePolicy || chainId === foundry.id ? "latest" : "finalized";
const block = await client.getBlock({ blockTag });
const morphoAddress = getAddress(morpho);
const result = await scanMorphoMarket({
  client, morpho: morphoAddress, marketId, fromBlock: BigInt(fromBlock), block, includeSizes: Boolean(quotePolicy),
});
const quotes = quotePolicy ? await quoteMorphoOpportunities({
  client, morpho: morphoAddress, marketId, positions: result.positions, block, policy: quotePolicy,
}) : undefined;
console.log(JSON.stringify({ chainId, ...result, quotes }, (_, value) => typeof value === "bigint" ? String(value) : value));
