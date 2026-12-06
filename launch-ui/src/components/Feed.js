import { useState } from "react";
import { motion } from "framer-motion";
import { ArrowUpRight } from "lucide-react";
import { captureLabel, AGENT_COLOR, clock, day } from "../lib/api";
import { Reveal, SectionHead } from "./Primitives";

const FILTERS = ["all", "scout", "sniper", "risk", "executor", "steward", "split"];

// The Steward governs the strategy rather than settling liquidations, so it has no payout or ENS name.
const STEWARD = { id: "steward", name: "Steward", ens: "no payout", model: "AI agent · gpt-oss-120b",
  role: "Proposes strategy changes. The chain refuses payout-split changes, and holds pool and strategy changes until a human approves or cancels them." };

const Roster = ({ agents }) => (
  <div className="space-y-px bg-[var(--line)] border border-[var(--line)]" data-testid="agent-roster">
    {[...agents, STEWARD].map((a) => (
      <div key={a.id} className="bg-[var(--bg)] p-5" data-testid={`agent-card-${a.id}`}>
        <div className="flex items-center justify-between gap-3">
          <span className="font-display font-bold uppercase text-2xl" style={{ color: AGENT_COLOR[a.id] }}>{a.name}</span>
          <span className="font-mono text-xs text-[var(--ink-2)] truncate">{a.ens}</span>
        </div>
        {a.model && <p className="mt-1 label" style={{ color: AGENT_COLOR[a.id] }} data-testid={`agent-model-${a.id}`}>{a.model}</p>}
        <p className="mt-1.5 text-[13px] text-[var(--ink-2)]">{a.role}</p>
        {a.payment_preference && (
          <p className="mt-1.5 text-[13px] text-[var(--ink-2)]" data-testid={`agent-paid-in-${a.id}`}>
            Paid in ·{" "}
            {a.payment_preference.map((group, g) => (
              <span key={group.chain}>
                {g > 0 && "; "}
                {group.tokens.map((t, i) => (
                  <span key={i}>{i > 0 && ", "}<span className={t.address ? "font-mono" : undefined}>{t.text}</span></span>
                ))}{" "}on {group.chain}
              </span>
            ))}
          </p>
        )}
      </div>
    ))}
  </div>
);

const Row = ({ e, onOpen }) => (
  <motion.li
    layout
    initial={{ opacity: 0 }}
    animate={{ opacity: 1 }}
    className="grid grid-cols-[64px_1fr] sm:grid-cols-[92px_96px_1fr_auto] gap-x-4 gap-y-1 items-start py-4 border-b border-[var(--line)]"
    data-testid="feed-row"
  >
    <span className="font-mono text-xs text-[var(--ink-2)] pt-0.5">{clock(e.ts)}</span>
    <span className="label pt-0.5 sm:order-none" style={{ color: AGENT_COLOR[e.agent] }}>{e.agent}</span>
    <span className={`col-span-2 sm:col-span-1 text-sm leading-snug ${e.kind === "reverted" || e.kind === "rejected" || e.kind === "steward_rejected" ? "text-rose-200" : ""} ${e.kind === "no_opportunity" ? "text-[var(--ink-2)]" : ""}`}>
      {e.message}
    </span>
    <span className="col-span-2 sm:col-span-1 flex items-center gap-2 sm:justify-end">
      {e.capture_id && (
        <button
          onClick={() => onOpen(e.capture_id)}
          data-testid={`feed-open-${e.capture_id}-${e.agent}-${e.kind}`}
          className="font-mono text-xs text-[var(--ink)] inline-flex items-center gap-1 hover:text-[var(--ignite)] transition-colors"
        >
          {captureLabel(e.capture_id)} <ArrowUpRight size={13} />
        </button>
      )}
      {e.tx_hash && (
        <a
          href={`https://sepolia.basescan.org/tx/${e.tx_hash}`}
          target="_blank"
          rel="noreferrer"
          data-testid={`feed-tx-${e.tx_hash}`}
          className="font-mono text-xs text-[var(--ink)] inline-flex items-center gap-1 hover:text-[var(--ignite)] transition-colors"
        >
          {e.tx_hash.slice(0, 10)} <ArrowUpRight size={13} />
        </a>
      )}
    </span>
  </motion.li>
);

export const Feed = ({ activity, agents, onOpen }) => {
  const [f, setF] = useState("all");
  const list = (activity || []).filter((e) => f === "all" || e.agent === f).slice(0, 24);
  return (
    <section id="feed" className="max-w-[1440px] mx-auto px-5 md:px-10 py-24 md:py-36" data-testid="feed-section">
      <SectionHead index="02" kicker="Activity feed" title={<>The desk,<br />line by line</>}>
        View confirmed transactions and payouts alongside the agents' own reports.
      </SectionHead>
      <div className="grid lg:grid-cols-12 gap-10">
        <Reveal className="lg:col-span-4 lg:sticky lg:top-24 self-start">
          <Roster agents={agents || []} />
        </Reveal>
        <Reveal className="lg:col-span-8" delay={0.1}>
          <div className="flex flex-wrap gap-2 mb-4">
            {FILTERS.map((k) => (
              <button
                key={k}
                onClick={() => setF(k)}
                data-testid={`feed-filter-${k}`}
                className={`font-mono text-xs uppercase tracking-wider px-3 py-2 border transition-colors duration-300 ${f === k ? "bg-[var(--ink)] text-[#07080b] border-[var(--ink)]" : "border-[var(--line)] text-[var(--ink-2)] hover:text-[var(--ink)]"}`}
              >
                {k}
              </button>
            ))}
          </div>
          <div className="label mb-2">{day(list[0]?.ts)} · UTC</div>
          {list.length ? (
            <ul data-testid="feed-list">{list.map((e, i) => <Row key={`${e.ts}-${e.agent}-${i}`} e={e} onOpen={onOpen} />)}</ul>
          ) : (
            <p className="text-sm text-[var(--ink-2)] py-8" data-testid="feed-empty">No recorded activity for this filter.</p>
          )}
        </Reveal>
      </div>
    </section>
  );
};
