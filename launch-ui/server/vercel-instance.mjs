import { fileURLToPath } from "node:url";
import { agentList, createBaseSource, createEnsReader, executor, firstBlock } from "./base-source.mjs";
import { createPreferenceReader } from "./payment-preference.mjs";
import { createHoldReader } from "./steward-holds.mjs";
import { createDeskCache } from "./index-cache.mjs";
import { createServerlessDesk } from "./serverless-desk.mjs";
import { fetchTelemetry } from "./telemetry.mjs";

// One desk per warm instance. The bundled index (refreshed before each deploy) seeds it; progress is kept in /tmp,
// the only writable path. Worker telemetry comes from the cloud workers' feed (FLASHSQUAD_UI_TELEMETRY_URL); without
// it the desk reports worker telemetry as unavailable.
const startBlock = BigInt(process.env.FLASHSQUAD_UI_FIRST_BLOCK ?? firstBlock);
export const desk = createServerlessDesk({
  cache: createDeskCache({
    source: createBaseSource(process.env.FLASHSQUAD_UI_RPC ?? "https://base-sepolia-rpc.publicnode.com"),
    firstBlock: startBlock, ensReader: createEnsReader(process.env.FLASHSQUAD_UI_ENS_RPC),
  preferenceReader: createPreferenceReader(process.env.FLASHSQUAD_UI_ENS_RPC), holdReader: createHoldReader(process.env.FLASHSQUAD_UI_RPC), agentNames: Object.fromEntries(agentList.map((agent) => [agent.id, agent.ens])),
    indexId: `v3:84532:${executor}:${startBlock}`,
    seedPath: fileURLToPath(new URL("../state/base-sepolia-v3.json", import.meta.url)),
    statePath: "/tmp/flashsquad-desk/base-sepolia-v3.json",
    chunkBudget: 12,
    telemetryReader: process.env.FLASHSQUAD_UI_TELEMETRY_URL ? () => fetchTelemetry(process.env.FLASHSQUAD_UI_TELEMETRY_URL) : undefined,
  }),
});
