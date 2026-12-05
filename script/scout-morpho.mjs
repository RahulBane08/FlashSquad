import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPublicClient, getAddress, http } from "viem";
import { baseSepolia, foundry } from "viem/chains";
import { scanMorphoMarket } from "./morpho-scout.mjs";

assert.equal(process.argv.length, 3, "Pass a local JSON config containing morpho, marketId and fromBlock");
const { morpho, marketId, fromBlock } = JSON.parse(await readFile(process.argv[2], "utf8"));
assert.ok(typeof marketId === "string" && /^0x[0-9a-f]{64}$/i.test(marketId), "Invalid market ID");
assert.ok(typeof fromBlock === "string" && /^\d+$/.test(fromBlock), "fromBlock must be a decimal string");
const client = createPublicClient({
  transport: http(process.env.MORPHO_SCOUT_RPC_URL ?? "http://127.0.0.1:8545", { timeout: 15_000, retryCount: 1 }),
});
const chainId = await client.getChainId();
assert.ok([foundry.id, baseSepolia.id].includes(chainId), "Use Anvil or Base Sepolia");
const block = await client.getBlock({ blockTag: chainId === foundry.id ? "latest" : "finalized" });
const result = await scanMorphoMarket({ client, morpho: getAddress(morpho), marketId, fromBlock: BigInt(fromBlock), block });
console.log(JSON.stringify({ chainId, ...result }, (_, value) => typeof value === "bigint" ? String(value) : value));
