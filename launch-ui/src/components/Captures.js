import { ArrowUpRight } from "lucide-react";
import { captureLabel, fmt } from "../lib/api";
import { Reveal, SectionHead, SourceBadge, StatusBadge } from "./Primitives";

const Row = ({ c, onOpen, i }) => (
  <Reveal delay={i * 0.04}>
    <button
      onClick={() => onOpen(c.id)}
      data-testid={`capture-row-${c.id}`}
      className="group w-full text-left grid grid-cols-2 xl:grid-cols-[110px_130px_1fr_90px_150px_160px_110px_24px] gap-x-4 gap-y-2 items-center px-4 md:px-6 py-5 border-b border-[var(--line)] hover:bg-[var(--surface-2)] transition-colors duration-300"
    >
      <span className="font-mono text-sm truncate" title={c.id}>{captureLabel(c.id)}</span>
      <span className="justify-self-end xl:justify-self-start"><SourceBadge source={c.source} /></span>
      <span className="col-span-2 xl:col-span-1 font-display font-bold uppercase text-xl md:text-2xl leading-none group-hover:text-[var(--ignite)] transition-colors">
        {c.protocol} · {c.market}
      </span>
      <span className="font-mono text-sm text-rose-200">{c.borrower?.health_factor == null ? "HF unavailable" : `HF ${c.borrower.health_factor.toFixed(3)}`}</span>
      <span className="font-mono text-xs uppercase text-[var(--ink-2)] justify-self-end xl:justify-self-start">{c.selected_route?.replace("_", "-") || "—"}</span>
      <span className="font-mono text-sm">{c.surplus?.amount ? `+${fmt(c.surplus.amount, c.surplus.token)} ${c.surplus.token}` : "—"}</span>
      <span className="justify-self-end xl:justify-self-start"><StatusBadge status={c.status} /></span>
      <ArrowUpRight size={18} className="hidden xl:block text-[var(--ink-2)] group-hover:text-[var(--ignite)] group-hover:rotate-45 transition-transform duration-300" />
    </button>
  </Reveal>
);

export const Captures = ({ captures, onOpen }) => (
  <section id="captures" className="relative py-24 md:py-36 border-t border-[var(--line)]" data-testid="captures-section">
    <div className="max-w-[1440px] mx-auto px-5 md:px-10">
      <SectionHead index="03" kicker="Captures" title={<>Open one<br />capture</>}>
        Open a capture to inspect the settlement, payout and available route evidence. Seeded testnet captures are labeled.
      </SectionHead>
      <div className="border-t border-[var(--line)]">
        <div className="hidden xl:grid grid-cols-[110px_130px_1fr_90px_150px_160px_110px_24px] gap-x-4 px-6 py-3 label">
          <span>ID</span><span>Source</span><span>Market</span><span>Health</span><span>Route</span><span>Surplus</span><span>Status</span><span />
        </div>
        {captures?.length ? (
          captures.map((c, i) => <Row key={c.id} c={c} i={i} onOpen={onOpen} />)
        ) : (
          <p className="text-sm text-[var(--ink-2)] py-10" data-testid="captures-empty">No captures recorded yet.</p>
        )}
      </div>
    </div>
  </section>
);
