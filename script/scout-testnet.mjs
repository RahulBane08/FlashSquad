import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createPublicClient, http, parseAbi, zeroAddress } from "viem";
import { baseSepolia } from "viem/chains";
import { compareFixtureLiquidation } from "./liquidation-scout.mjs";

const flags = process.argv.slice(2);
const allowed = new Set(["--recorded", "--combined", "--watch"]);
assert.ok(flags.every((flag) => allowed.has(flag)) && new Set(flags).size === flags.length,
  "Use --recorded, --combined, or --watch");
const recorded = flags.includes("--recorded");
const watch = flags.includes("--watch");
assert.ok(!recorded || !watch, "Historical and watch modes are mutually exclusive");

const filename = flags.includes("--combined") ? "combined.json" : "receipt.json";
const fixture = JSON.parse(await readFile(new URL(`../demo/${filename}`, import.meta.url), "utf8"));
assert.equal(fixture.chainId, baseSepolia.id);
const client = createPublicClient({ chain: baseSepolia, transport: http(
  process.env.BASE_SEPOLIA_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com",
  { timeout: 10_000, retryCount: 1 },
) });
assert.equal(await client.getChainId(), baseSepolia.id, "Scout requires a Base Sepolia RPC");

const lenderAbi = parseAbi([
  "function borrower() view returns (address)",
  "function debt() view returns (uint256)",
  "function seized() view returns (uint256)",
]);
const json = (value) => JSON.stringify(value, (_, item) => typeof item === "bigint" ? String(item) : item);

async function scan(block) {
  const read = (functionName) => client.readContract({
    address: fixture.lender, abi: lenderAbi, functionName, blockNumber: block.number,
  });
  const [borrower, principal, seizedAssets] = await Promise.all([read("borrower"), read("debt"), read("seized")]);
  const decision = borrower === zeroAddress || principal === 0n || seizedAssets === 0n
    ? { mode: "SKIP", reason: "NO_OPEN_FIXTURE_POSITION" }
    : await compareFixtureLiquidation({
      client, executor: fixture.executor, account: fixture.governedAccount,
      position: { borrower, principal, seizedAssets }, block, expiresIn: 120n,
    });
  const canonical = await client.getBlock({ blockNumber: block.number });
  assert.equal(canonical.hash, block.hash, "Snapshot changed while Scout was reading");
  console.log(json({
    chainId: baseSepolia.id, source: "base-sepolia-fixture", blockNumber: block.number, blockHash: block.hash,
    lender: fixture.lender, executor: fixture.executor, decision,
  }));
}

if (recorded) {
  const receipt = await client.getTransactionReceipt({ hash: fixture.allowed });
  assert.equal(receipt.status, "success");
  await scan(await client.getBlock({ blockNumber: receipt.blockNumber - 1n }));
} else {
  let last;
  do {
    try {
      const block = await client.getBlock({ blockTag: "finalized" });
      if (last !== block.hash) {
        await scan(block);
        last = block.hash;
      }
    } catch (error) {
      if (!watch) throw error;
      console.error("Scout read failed. Retrying after the next poll.", error.shortMessage ?? error.message);
    }
    if (watch) await delay(15_000);
  } while (watch);
}
