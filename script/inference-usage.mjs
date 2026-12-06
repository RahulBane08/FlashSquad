// Inference metering: each AI agent's Workers AI calls are appended to an NDJSON usage file, which
// script/inference-billing.mjs prices and bills to the agent. Recording never throws and never blocks a liquidation.
import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";

export const usageFile = () => process.env.FLASHSQUAD_INFERENCE_USAGE ?? `${homedir()}/.flashsquad/inference-usage.ndjson`;

// Returns an onUsage callback for createWorkersAi. Appends are fire-and-forget; a failed write only loses that line.
export function usageRecorder({ file = usageFile(), market, now = () => new Date().toISOString(), append = appendFile } = {}) {
  return ({ agent, model, inputTokens, outputTokens }) => {
    const line = JSON.stringify({ ts: now(), agent, model, market, inputTokens, outputTokens });
    append(file, `${line}\n`).catch(() => {});
  };
}

// Tags every call through this client with the agent that made it, so the bill goes to that agent.
export const meterAgent = (ai, agent) => ai && ((args) => ai({ ...args, agent }));
