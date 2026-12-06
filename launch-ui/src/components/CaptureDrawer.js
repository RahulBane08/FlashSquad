import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { ExternalLink, Play, Cpu, ShieldCheck, ShieldX } from "lucide-react";
import { Sheet, SheetContent, SheetTitle, SheetDescription } from "./ui/sheet";
import { captureLabel, get, fmt, short, clock, isPlaceholder, AGENT_COLOR } from "../lib/api";
import { SourceBadge, StatusBadge } from "./Primitives";
import { DeltaTable } from "./DeltaTable";

const Block = ({ title, children, testid }) => (
  <div className="py-6 border-b border-[var(--line)]" data-testid={testid}>
    <div className="label mb-3">{title}</div>
    {children}
  </div>
);

const Health = ({ hf }) => {
  if (hf == null) return <p className="text-sm text-[var(--ink-2)]" data-testid="drawer-health-factor">Health factor at discovery wasn’t recorded in the receipt.</p>;
  const pct = Math.min(100, Math.max(0, ((hf - 0.9) / 0.2) * 100));
  return (
    <div data-testid="drawer-health-factor">
      <div className="flex items-end gap-3">
        <span className="font-display font-black text-6xl leading-none text-rose-300">{hf?.toFixed(3)}</span>
        <span className="text-sm text-[var(--ink-2)] pb-1">health factor · liquidatable below 1.000</span>
      </div>
      <div className="relative mt-4 h-2 bg-[var(--surface-2)]">
        <div className="absolute inset-y-0 left-1/2 w-px bg-[var(--ink)]" />
        <motion.div className="absolute inset-y-0 left-0 bg-rose-400" initial={{ width: 0 }} animate={{ width: `${pct}%` }} transition={{ duration: 0.9 }} />
      </div>
      <div className="flex justify-between font-mono text-[11px] text-[var(--ink-2)] mt-1.5"><span>0.90</span><span>1.00</span><span>1.10</span></div>
    </div>
  );
};

const RouteCard = ({ name, r, token, selected, max }) => (
  <div className={`p-4 border ${selected ? "border-[var(--ignite)] bg-[var(--ignite)]/5" : "border-[var(--line)]"}`} data-testid={`drawer-route-${name}`}>
    <div className="flex justify-between items-center">
      <span className="label">{name.replace("_", "-")}</span>
      {selected && <span className="font-mono text-[11px] uppercase text-[var(--ignite)]">Selected</span>}
    </div>
    {r ? (
      <>
        <div className="font-display font-bold text-3xl mt-2">{fmt(r.surplus, token)} <span className="text-sm text-[var(--ink-2)]">{token}</span></div>
        <div className="mt-2 h-1 bg-[var(--surface-2)]"><div className="h-full bg-[var(--ink)]" style={{ width: `${(r.surplus / max) * 100}%` }} /></div>
        {r.gas_eth != null && <div className="font-mono text-[11px] text-[var(--ink-2)] mt-2">gas {r.gas_eth} ETH · {r.legs?.length} legs</div>}
      </>
    ) : (
      <div className="text-sm text-[var(--ink-2)] mt-2">No quote was recorded for this route.</div>
    )}
  </div>
);

const Body = ({ c, explorer, onReplay }) => {
  const token = c.debt?.token;
  const comb = c.routes?.combined;
  const liq = c.routes?.liquidation_only;
  const max = Math.max(liq?.surplus || 0, comb?.surplus || 0) || 1;
  const inf = c.sniper?.inference;
  const tx = c.executor?.tx_hash;
  return (
    <>
      <Block title="01 · Borrower"><Health hf={c.borrower?.health_factor} />
        <div className="grid grid-cols-2 gap-3 mt-5 font-mono text-xs">
          <div><div className="text-[var(--ink-2)]">Collateral</div>{fmt(c.collateral?.amount, c.collateral?.token)} {c.collateral?.token}</div>
          <div><div className="text-[var(--ink-2)]">Debt</div>{fmt(c.debt?.amount, token)} {token}</div>
          <div className="col-span-2"><div className="text-[var(--ink-2)]">Borrower</div>{short(c.borrower?.address)}</div>
        </div>
      </Block>
      <Block title="02 · Route estimates" testid="drawer-routes">
        <div className="grid sm:grid-cols-2 gap-3">
          <RouteCard name="liquidation_only" r={liq} token={token} selected={c.selected_route === "liquidation_only"} max={max} />
          <RouteCard name="combined" r={comb} token={token} selected={c.selected_route === "combined"} max={max} />
        </div>
        <p className="mt-4 text-sm leading-relaxed" data-testid="drawer-selection-reason"><span className="text-[var(--ignite)]">Why: </span>{c.selection_reason}</p>
        <div className="mt-3 font-mono text-[11px] text-[var(--ink-2)]">{c.min_surplus?.amount == null
          ? "Minimum surplus is unavailable in the receipt summary."
          : `On-chain min surplus: ${fmt(c.min_surplus.amount, token)} ${token}`}</div>
      </Block>
      <Block title="03 · Sniper inference" testid="drawer-inference">
        {inf?.ran ? (
          <div className="flex gap-3">
            <Cpu size={18} className="shrink-0 mt-0.5" style={{ color: AGENT_COLOR.sniper }} />
            <div>
              <p className="text-sm italic">“{inf.suggestion}”</p>
              <p className="font-mono text-[11px] mt-2 uppercase tracking-wider" style={{ color: inf.changed_route ? "var(--risk)" : "var(--ink-2)" }}>
                {inf.model} · {inf.changed_route ? "changed the chosen route" : "did not change the route"}
              </p>
            </div>
          </div>
        ) : (
          <p className="text-sm text-[var(--ink-2)]">{c.sniper?.summary || "Inference details unavailable."}</p>
        )}
      </Block>
      <Block title="04 · Risk · ParticleCS" testid="drawer-risk">
        <div className="flex gap-3 items-start">
          {c.risk?.decision === "approved" ? <ShieldCheck size={18} className="text-emerald-300 shrink-0" /> : <ShieldX size={18} className="text-rose-300 shrink-0" />}
          <div className="text-sm"><span className="uppercase font-mono text-xs mr-2">{c.risk?.decision}</span>{c.risk?.reason}</div>
        </div>
      </Block>
      <Block title="05 · Receipt" testid="drawer-receipt">
        {tx ? (
          <div className="font-mono text-xs space-y-1.5">
            <div className="flex justify-between"><span className="text-[var(--ink-2)]">State</span><StatusBadge status={c.executor?.state} /></div>
            <div className="flex justify-between"><span className="text-[var(--ink-2)]">Block</span>{c.executor?.block}</div>
            <div className="flex justify-between"><span className="text-[var(--ink-2)]">{c.executor?.execution_gas_eth ? "Execution gas" : "Gas"}</span>{c.executor?.execution_gas_eth ?? c.executor?.gas_eth ?? "—"} ETH</div>
            {c.executor?.network_fee_eth != null && <div className="flex justify-between"><span className="text-[var(--ink-2)]">Total network fee</span>{c.executor.network_fee_eth} ETH</div>}
            {c.executor?.cost_reserve && <div className="flex justify-between"><span className="text-[var(--ink-2)]">Executor cost reserve</span>{fmt(c.executor.cost_reserve.amount, c.executor.cost_reserve.token)} {c.executor.cost_reserve.token}</div>}
            <div className="flex justify-between gap-3"><span className="text-[var(--ink-2)]">Tx</span>
              {isPlaceholder(tx) ? <span className="text-amber-200">{short(tx)} (placeholder)</span> : (
                <a href={`${explorer}/tx/${tx}`} target="_blank" rel="noreferrer" data-testid="drawer-tx-link" className="inline-flex items-center gap-1 text-[var(--ignite)] hover:underline">{short(tx)} <ExternalLink size={12} /></a>
              )}
            </div>
            <p className="pt-2 text-[var(--ink-2)] font-sans text-sm">{c.executor?.summary}</p>
          </div>
        ) : <p className="text-sm text-[var(--ink-2)]">Not submitted — the plan stopped at Risk.</p>}
      </Block>
      <Block title="06 · What changed in the ledger" testid="drawer-ledger-delta"><DeltaTable split={c.split} testid="drawer-delta" />{c.rebate_pool && <p className="font-mono text-xs text-[var(--ink-2)] mt-3" title={c.rebate_pool}>Uniswap v4 rebate pool · {short(c.rebate_pool)}</p>}</Block>
      <Block title="07 · Timeline">
        <ol className="space-y-2">{(c.timeline || []).map((e, i) => (
          <li key={i} className="grid grid-cols-[64px_70px_1fr] gap-2 text-xs"><span className="font-mono text-[var(--ink-2)]">{clock(e.ts)}</span><span className="font-mono uppercase" style={{ color: AGENT_COLOR[e.agent] }}>{e.agent}</span><span>{e.message}</span></li>
        ))}</ol>
      </Block>
      <button onClick={() => onReplay(c)} data-testid="drawer-replay-button" className="mt-6 mb-2 w-full inline-flex items-center justify-center gap-2 bg-[var(--ignite)] text-[#07080b] font-mono text-xs uppercase tracking-wider py-3.5 hover:bg-[var(--ink)] transition-colors duration-300">
        <Play size={14} /> Replay on the desk
      </button>
    </>
  );
};

export const CaptureDrawer = ({ id, capture, onClose, onReplay, explorer }) => {
  const [loaded, setC] = useState(null);
  const c = capture ?? loaded;
  useEffect(() => {
    if (!id || capture) return undefined;
    let live = true;
    setC(null);
    get(`/captures/${id}`, null).then((d) => { if (live) setC(d); });
    return () => { live = false; };
  }, [id, capture]);
  return (
    <Sheet open={!!id} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" data-lenis-prevent className="w-full sm:max-w-xl bg-[var(--bg)] border-l border-[var(--line)] overflow-y-auto p-6 md:p-8" data-testid="capture-drawer">
        <div className="flex items-center gap-2 flex-wrap pr-8">
          <SheetTitle className="font-mono text-sm font-normal" title={id}>{captureLabel(id)}</SheetTitle>
          {c && <SourceBadge source={c.source} testid="drawer-source-badge" />}
          {c && <StatusBadge status={c.status} testid="drawer-status" />}
        </div>
        <SheetDescription className="font-display font-black uppercase text-4xl leading-none mt-3 text-[var(--ink)]">
          {c ? `${c.protocol} · ${c.market}` : "Loading capture…"}
        </SheetDescription>
        {c && <div className="label mt-2">{c.detected_at ? "Detected" : "Settled"} {clock(c.detected_at ?? c.settled_at)} UTC</div>}
        {c && <Body c={c} explorer={explorer} onReplay={onReplay} />}
      </SheetContent>
    </Sheet>
  );
};
