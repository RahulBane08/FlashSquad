import { ArrowUpRight } from "lucide-react";
import { Reveal, SectionHead } from "./Primitives";

const tone = { real_market: "text-[var(--ignite)]", route_combined: "text-emerald-300", route_alone: "text-[var(--ink-2)]",
  hold_cancelled: "text-rose-300", hold_approved: "text-amber-200" };
const tag = { real_market: "Real market", route_combined: "Route", route_alone: "Route", hold_cancelled: "Bloxchain hold", hold_approved: "Bloxchain hold" };

// Pinned from the full on-chain history on every refresh, so rare settlements never scroll off the desk.
export const Notable = ({ notable, captureIds, onOpen, explorer = "https://sepolia.basescan.org" }) => {
  return (
    <section id="notable" className="relative py-24 md:py-36 border-t border-[var(--line)]" data-testid="notable-section">
      <div className="max-w-[1440px] mx-auto px-5 md:px-10">
        <SectionHead index="★" kicker="Notable settlements" title={<>Worth<br />a look</>}>
          Pinned automatically from the full on-chain history: up to four recent liquidations on the real Aave market, the latest Morpho win of each route, and the latest approved and cancelled on-chain holds of changes proposed by the Steward, our AI strategy agent.
        </SectionHead>
        <div className="border-t border-[var(--line)]">
          {!notable?.length && <p className="text-sm text-[var(--ink-2)] py-10" data-testid="notable-empty">No notable activity yet.</p>}
          {(notable ?? []).map((row, i) => {
            const openable = captureIds.has(row.id);
            return (
              <Reveal key={`${row.kind}-${row.tx_hash}`} delay={i * 0.04}>
                <div className="notable-row px-4 md:px-6 py-5 border-b border-[var(--line)]" data-testid={`notable-row-${row.kind}`}>
                  <span className={`label ${tone[row.kind] ?? ""}`}>{tag[row.kind] ?? row.kind}</span>
                  {openable ? (
                    <button onClick={() => onOpen(row.id)} className="text-left font-display font-bold uppercase text-lg md:text-2xl leading-none hover:text-[var(--ignite)] transition-colors">{row.title}</button>
                  ) : (
                    <span className="font-display font-bold uppercase text-lg md:text-2xl leading-none">{row.title}</span>
                  )}
                  <span className="font-mono text-sm">{row.surplus ? `+${row.surplus}` : row.protocol ?? ""}</span>
                  <span className="font-mono text-xs text-[var(--ink-2)]">{row.ts ? `${new Date(row.ts).toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}</span>
                  {row.tx_hash ? (
                    <a href={`${explorer}/tx/${row.tx_hash}`} target="_blank" rel="noreferrer" className="group inline-flex items-center gap-1 font-mono text-sm hover:text-[var(--ignite)]">
                      {row.tx_hash.slice(0, 6)}…{row.tx_hash.slice(-4)}
                      <ArrowUpRight size={14} className="group-hover:rotate-45 transition-transform" />
                    </a>
                  ) : <span />}
                </div>
              </Reveal>
            );
          })}
        </div>
      </div>
    </section>
  );
};
