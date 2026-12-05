import axios from "axios";

export const replayMode = new URLSearchParams(window.location.search).get("view") === "replay";

export const get = async (path, fallback) => {
  try {
    const url = replayMode ? `/preview-data${path.split("?")[0]}.json` : `/api${path}`;
    const res = await axios.get(url, { timeout: 8000 });
    return res?.data ?? fallback;
  } catch (e) {
    return fallback;
  }
};

export const DEC = { USDC: 2, WETH: 4, cbBTC: 5 };

export const fmt = (amount, token) => {
  const d = DEC[token] ?? (token?.includes("USDC") ? 2 : 4);
  if (amount == null) return "—";
  const n = Number(amount);
  return n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d + 1 });
};

export const clock = (iso) => {
  if (!iso) return "--:--:--";
  const d = new Date(iso);
  return d.toISOString().slice(11, 19);
};

export const day = (iso) => (iso ? new Date(iso).toISOString().slice(0, 10) : "");

export const short = (v) => {
  if (!v) return "—";
  return v.length > 16 ? `${v.slice(0, 8)}…${v.slice(-6)}` : v;
};

export const captureLabel = (id) => {
  const match = /^84532-(0x[0-9a-f]{64})-(\d+)$/i.exec(id ?? "");
  return match ? `${match[1].slice(0, 8)}…${match[1].slice(-4)} · ${match[2]}` : id;
};

export const isPlaceholder = (v) => !v || String(v).includes("PLACEHOLDER");

export const SOURCE_LABEL = { recorded: "Recorded replay", seeded: "Seeded testnet", live: "Live · Base Sepolia" };

export const AGENT_COLOR = {
  scout: "var(--scout)",
  sniper: "var(--sniper)",
  risk: "var(--risk)",
  executor: "var(--executor)",
  split: "var(--ignite)",
};

export const RECIPIENTS = {
  lp: { label: "Uniswap v4 LPs", color: "var(--lp)" },
  scout: { label: "Scout", color: "var(--scout)" },
  sniper: { label: "Sniper", color: "var(--sniper)" },
  risk: { label: "Risk", color: "var(--risk)" },
  executor: { label: "Executor", color: "var(--executor)" },
  treasury: { label: "Treasury", color: "var(--treasury)" },
};

export const groupSplit = (split = []) => {
  const g = { lp: 0, agents: 0, treasury: 0 };
  split.forEach((s) => {
    if (s.recipient === "lp") g.lp += Number(s.amount);
    else if (s.recipient === "treasury") g.treasury += Number(s.amount);
    else g.agents += Number(s.amount);
  });
  return g;
};
