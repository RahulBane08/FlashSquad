// Brings state/base-sepolia-v3.json up to the safe head, so a deployment starts current. Run before each deploy.
import { fileURLToPath } from "node:url";
import { agentList, createBaseSource, createEnsReader, executor, firstBlock } from "./base-source.mjs";
import { createPreferenceReader } from "./payment-preference.mjs";
import { createHoldReader } from "./steward-holds.mjs";
import { createDeskCache } from "./index-cache.mjs";

const startBlock = BigInt(process.env.FLASHSQUAD_UI_FIRST_BLOCK ?? firstBlock);
const cache = createDeskCache({
  source: createBaseSource(process.env.FLASHSQUAD_UI_RPC ?? "https://base-sepolia-rpc.publicnode.com"),
  firstBlock: startBlock, ensReader: createEnsReader(process.env.FLASHSQUAD_UI_ENS_RPC),
  preferenceReader: createPreferenceReader(process.env.FLASHSQUAD_UI_ENS_RPC), holdReader: createHoldReader(process.env.FLASHSQUAD_UI_RPC), agentNames: Object.fromEntries(agentList.map((agent) => [agent.id, agent.ens])), indexId: `v3:84532:${executor}:${startBlock}`,
  statePath: fileURLToPath(new URL("../state/base-sepolia-v3.json", import.meta.url)), chunkBudget: 20, ensBudget: 100,
});
for (let round = 0; round < 60; round++) {
  await cache.refresh();
  const { sources, captures } = cache.snapshot();
  console.log(JSON.stringify({ chain: sources.chain, indexed_to: sources.indexed_to, captures: captures.length }));
  if (sources.chain === "current") process.exit(0);
  if (sources.chain === "unavailable" || sources.chain === "stale") process.exit(1);
}
process.exit(1);
