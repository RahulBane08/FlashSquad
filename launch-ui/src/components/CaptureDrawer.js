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
  if (hf == null) return <p className="text-sm text-[var(--ink-2)]" data-testid="drawer-health-factor">Health factor is recorded by the Scout agent at discovery, and the worker feed has no record of this capture.</p>;
  const pct = Math.min(100, Math.max(0, ((hf - 0.9) / 0.2) * 100));
  return (
    <div data-testid="drawer-health-factor">
      <div className="flex items-end gap-3">
        <span className="font-display font-black text-6xl leading-none text-rose-300">{Number(hf).toFixed(3)}</span>
        <span className="text-sm text-[var(--ink-2)] pb-1">health factor at discovery</span>
      </div>
      <div className="relative mt-4 h-2 bg-[var(--surface-2)]">
        <div className="absolute inset-y-0 left-1/2 w-px bg-[var(--ink)]" />
        <motion.div className="absolute inset-y-0 left-0 bg-rose-400" initial={{ width: 0 }} animate={{ width: `${pct}%` }} transition={{ duration: 0.9 }} />
      </div>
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
        {r.surplus == null ? <p className="text-sm mt-2">Surplus estimate unavailable.</p> : (
          <>
            <div className="font-display font-bold text-3xl mt-2">{fmt(r.surplus, token)} <span className="text-sm text-[var(--ink-2)]">{token}</span></div>
            <div className="mt-2 h-1 bg-[var(--surface-2)]"><div className="h-full bg-[var(--ink)]" style={{ width: `${(r.surplus / max) * 100}%` }} /></div>
          </>
        )}
        {(r.gas_eth != null || r.legs) && <div className="font-mono text-[11px] text-[var(--ink-2)] mt-2">
          {[r.gas_eth != null && `gas ${r.gas_eth} ETH`, r.legs && `${r.legs.length} legs`].filter(Boolean).join(" · ")}
        </div>}
      </>
    ) : (
      <div className="text-sm text-[var(--ink-2)] mt-2">No quote was recorded for this route.</div>
    )}
  </div>
);

const quantity = (value) => value?.amount == null ? null
  : [fmt(value.amount, value.token), value.token].filter(Boolean).join(" ");

const Address = ({ address, explorer }) => explorer
  ? <a href={`${explorer}/address/${address}`} title={address} target="_blank" rel="noreferrer" className="text-[var(--ignite)] hover:underline">{short(address)}</a>
  : <span title={address}>{short(address)}</span>;

const Fact = ({ label, children }) => children == null ? null : (
  <div className="break-words"><div className="text-[var(--ink-2)]">{label}</div>{children}</div>
);

const legAmount = (value) => value?.amount == null ? "—"
  : `${Number(value.amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${value.token ?? ""}`.trim();
const legRole = (i, count) => count === 1 ? "Collateral sale" : i === 0 ? "Collateral sale" : "Arbitrage";

// One row per executor swap, in the ledger's style: pool label above, paid (out) and received (in) in mono.
const SwapLegs = ({ legs }) => (
  <ol className="divide-y divide-[var(--line)] border-y border-[var(--line)]" data-testid="drawer-swap-legs">
    {legs.map((leg, i) => (
      <li key={i} className="py-2.5">
        <div className="flex items-baseline justify-between gap-3">
          <span className="label">{String(i + 1).padStart(2, "0")} · {legRole(i, legs.length)}</span>
          <span className="font-mono text-[11px] text-[var(--ink-2)] truncate" title={leg.pool}>{leg.pool_label || short(leg.pool)}</span>
        </div>
        <div className="flex items-center justify-between gap-3 mt-1 font-mono text-sm">
          <span className="text-rose-300">−{legAmount(leg.paid)}</span>
          <span className="text-[var(--ink-2)]" aria-hidden="true">→</span>
          <span className="text-emerald-300">+{legAmount(leg.received)}</span>
        </div>
      </li>
    ))}
  </ol>
);

const quoteFormatter = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const SniperDetails = ({ considered, proposal, reason, token }) => (
  <div className="space-y-4">
    <ul className="divide-y divide-[var(--line)] border-y border-[var(--line)]" data-testid="drawer-considered-quotes">
      {considered.map(({ route, amount, selected }) => {
        const negative = amount.startsWith("-");
        return (
          <li key={route} className={`flex items-center justify-between gap-3 py-2.5 ${selected ? "" : "opacity-60"}`}>
            <span className="text-sm">
              {route === "combined" ? "Liquidation + arbitrage" : "Liquidation alone"}
              <span className="block font-mono text-[11px] text-[var(--ink-2)]">{selected ? "selected" : "rejected"}</span>
            </span>
            <span className="font-mono text-sm" style={{ color: negative ? "var(--bad)" : "var(--risk)" }}>
              {negative ? "−" : "+"}{quoteFormatter.format(negative ? amount.slice(1) : amount)} {token}
            </span>
          </li>
        );
      })}
    </ul>
    {proposal && <div className="font-mono text-xs" data-testid="drawer-sniper-proposal">
      <Fact label="Sniper proposal">{proposal.routeId} · {proposal.sizeBps / 100}% of configured input</Fact>
    </div>}
    <p className="text-sm text-[var(--ink-2)]" data-testid="drawer-sniper-reason">{reason}</p>
  </div>
);

const TrackCard = ({ title, children }) => (
  <div className="border border-[var(--line)] p-4 space-y-2">
    <h3 className="font-display font-bold text-xl">{title}</h3>
    {children}
  </div>
);

const TrackContributions = ({ proof, explorer }) => {
  const { uniswap, particlecs, ens } = proof ?? {};
  const { flash, legs, donation } = uniswap ?? {};
  const drawn = quantity(flash?.drawn);
  const repaid = quantity(flash?.repaid);
  const donated = quantity(donation);
  const donationPool = donation?.pool_label || (donation?.pool && short(donation.pool));
  const accounts = [
    ["Governed account", particlecs?.governed_account],
    ["Risk signer (meta-transaction requester)", particlecs?.risk_signer],
    ["Broadcaster", particlecs?.broadcaster],
  ].filter(([, address]) => address);
  const version = particlecs?.policy_version;
  const minSurplus = quantity(particlecs?.min_surplus);
  const steps = particlecs?.steps;
  const names = Object.entries({
    Scout: ens?.names?.scout,
    Sniper: ens?.names?.sniper,
    Risk: ens?.names?.risk,
    Executor: ens?.names?.executor,
  }).filter(([, name]) => name);
  const record = ens?.record;
  const recordText = [[record?.name, record?.key].filter(Boolean).join(" · "), record?.value]
    .filter((part) => part != null && part !== "").join(" = ");
  return (
    <Block title="05 · Track contributions">
      <div className="space-y-4">
        <TrackCard title="Uniswap v4">
          <div className="grid grid-cols-2 gap-3 font-mono text-xs">
            <Fact label="Flash drawn">{drawn}</Fact>
            <Fact label="Flash repaid">{repaid}</Fact>
            <Fact label="LP donation">{[donated, donationPool].filter(Boolean).join(" · ") || null}</Fact>
          </div>
          {legs && <div className="space-y-1.5">
            <div className="label">{legs.length} swap {legs.length === 1 ? "leg" : "legs"}</div>
            {legs.length > 0 && <SwapLegs legs={legs} />}
          </div>}
          {!drawn && !repaid && !donated && !donationPool && !legs &&
            <p className="text-sm text-[var(--ink-2)]">Uniswap execution details unavailable.</p>}
          <p className="text-sm text-[var(--ink-2)]">Flash accounting funds the liquidation; the LP share of the surplus is donated to in-range LPs.</p>
        </TrackCard>
        <TrackCard title="ParticleCS · Bloxchain">
          <div className="grid grid-cols-2 gap-3 font-mono text-xs">
            {accounts.map(([label, address]) => <Fact key={label} label={label}><Address address={address} explorer={explorer} /></Fact>)}
            <Fact label="Policy version">{version}</Fact>
            <Fact label="Minimum surplus">{minSurplus}</Fact>
            <Fact label="Steps">{Array.isArray(steps) ? (
              steps.length ? <ol className="space-y-1">{steps.map((step, i) => <li key={i}>{typeof step === "object" ? JSON.stringify(step) : step}</li>)}</ol> : steps.length
            ) : steps && typeof steps === "object" ? JSON.stringify(steps) : steps}</Fact>
          </div>
          {version != null && <p className="text-sm text-[var(--ink-2)]">Risk signed the plan; the governed account executed it under policy v{version}.</p>}
          {!accounts.length && version == null && minSurplus == null && steps == null &&
            <p className="text-sm text-[var(--ink-2)]">ParticleCS proof unavailable.</p>}
        </TrackCard>
        <TrackCard title="ENS">
          {names.length > 0 && <div className="grid grid-cols-2 gap-3 font-mono text-xs">
            {names.map(([agent, name]) => <Fact key={agent} label={agent}>{name}</Fact>)}
          </div>}
          <p className="break-words text-sm">
            {recordText ? (ens.url ? (
              <a href={ens.url} target="_blank" rel="noreferrer" className="text-[var(--ignite)] hover:underline">{recordText}</a>
            ) : recordText) : record ? "Track record details unavailable." : "Track record not written yet."}
          </p>
        </TrackCard>
      </div>
    </Block>
  );
};

const Body = ({ c, explorer, onReplay }) => {
  const token = c.debt?.token;
  const comb = c.routes?.combined;
  const liq = c.routes?.liquidation_only;
  const max = Math.max(liq?.surplus || 0, comb?.surplus || 0) || 1;
  const inf = c.sniper?.inference;
  const tx = c.executor?.tx_hash;
  const legs = c.proof?.uniswap?.legs;
  const seized = c.liquidation?.seized;
  const collateral = c.collateral?.amount == null ? seized : c.collateral;
  const minSurplus = quantity(c.min_surplus) ?? quantity(c.proof?.particlecs?.min_surplus);
  const gas = c.executor?.execution_gas_eth ?? c.executor?.gas_eth;
  return (
    <>
      <Block title="01 · Borrower"><Health hf={c.borrower?.health_factor} />
        <div className="grid grid-cols-2 gap-3 mt-5 font-mono text-xs">
          <Fact label="Collateral seized">{quantity(collateral) ?? "Amount unavailable"}</Fact>
          <Fact label="Debt repaid">{quantity(c.debt) ?? "Amount unavailable"}</Fact>
          <Fact label="Repaid">{quantity(c.liquidation?.repaid) ?? "Amount unavailable"}</Fact>
          <Fact label="Seized">{quantity(seized) ?? "Amount unavailable"}</Fact>
          <Fact label="Liquidation venue">{c.liquidation?.venue}</Fact>
          <Fact label="Borrower">{c.borrower?.address ? <Address address={c.borrower.address} explorer={explorer} /> : "Address unavailable"}</Fact>
        </div>
      </Block>
      <Block title="02 · Route estimates" testid="drawer-routes">
        {liq || comb ? (
          <div className="grid sm:grid-cols-2 gap-3">
            <RouteCard name="liquidation_only" r={liq} token={token} selected={c.selected_route === "liquidation_only"} max={max} />
            <RouteCard name="combined" r={comb} token={token} selected={c.selected_route === "combined"} max={max} />
          </div>
        ) : (
          <div className="space-y-2">
            {(legs?.length > 0 || c.status === "confirmed") && <div className="label">Executed on-chain</div>}
            {legs?.length > 0 ? <SwapLegs legs={legs} /> : <p className="text-sm text-[var(--ink-2)]">Route details unavailable.</p>}
          </div>
        )}
        <p className="mt-4 text-sm leading-relaxed" data-testid="drawer-selection-reason"><span className="text-[var(--ignite)]">Why: </span>{c.selection_reason || "Route selection reason unavailable."}</p>
        <div className="mt-3 font-mono text-[11px] text-[var(--ink-2)]">{minSurplus == null
          ? "Minimum surplus is unavailable in the receipt summary."
          : `On-chain min surplus: ${minSurplus}`}</div>
      </Block>
      <Block title="03 · Sniper inference" testid="drawer-inference">
        {c.sniper?.considered ? <SniperDetails {...c.sniper} token={token} /> : inf?.ran ? (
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
      <TrackContributions proof={c.proof} explorer={explorer} />
      <Block title="06 · Receipt" testid="drawer-receipt">
        {!isPlaceholder(tx) ? (
          <div className="font-mono text-xs space-y-1.5">
            <div className="flex justify-between"><span className="text-[var(--ink-2)]">State</span><StatusBadge status={c.executor?.state} /></div>
            <div className="flex justify-between"><span className="text-[var(--ink-2)]">Block</span>{c.executor?.block ?? "Unavailable"}</div>
            <div className="flex justify-between"><span className="text-[var(--ink-2)]">{c.executor?.execution_gas_eth != null ? "Execution gas" : "Gas"}</span>{gas == null ? "Unavailable" : `${gas} ETH`}</div>
            {c.executor?.network_fee_eth != null && <div className="flex justify-between"><span className="text-[var(--ink-2)]">Total network fee</span>{c.executor.network_fee_eth} ETH</div>}
            {c.executor?.cost_reserve?.amount != null && <div className="flex justify-between"><span className="text-[var(--ink-2)]">Executor cost reserve</span>{quantity(c.executor.cost_reserve)}</div>}
            <div className="flex justify-between gap-3"><span className="text-[var(--ink-2)]">Tx</span>
              {explorer ? (
                <a href={`${explorer}/tx/${tx}`} target="_blank" rel="noreferrer" data-testid="drawer-tx-link" className="inline-flex items-center gap-1 text-[var(--ignite)] hover:underline">{short(tx)} <ExternalLink size={12} /></a>
              ) : short(tx)}
            </div>
            <p className="pt-2 text-[var(--ink-2)] font-sans text-sm">{c.executor?.summary}</p>
          </div>
        ) : <p className="text-sm text-[var(--ink-2)]">{c.status === "rejected" ? "Risk rejected the plan before submission." : "Transaction receipt unavailable."}</p>}
      </Block>
      <Block title="07 · What changed in the ledger" testid="drawer-ledger-delta"><DeltaTable split={c.split} testid="drawer-delta" />{c.rebate_pool && <p className="font-mono text-xs text-[var(--ink-2)] mt-3" title={c.rebate_pool}>Uniswap v4 rebate pool · {short(c.rebate_pool)}</p>}</Block>
      <Block title="08 · Timeline">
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

export const CaptureDrawer = ({ id, capture, onClose, onReplay, onCloseAutoFocus, explorer }) => {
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
      <SheetContent side="right" onCloseAutoFocus={onCloseAutoFocus} data-lenis-prevent className="w-full sm:max-w-xl bg-[var(--bg)] border-l border-[var(--line)] overflow-y-auto p-6 md:p-8" data-testid="capture-drawer">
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
