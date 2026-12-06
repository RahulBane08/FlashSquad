import { useState } from "react";
import { captureLabel, fmt, short, AGENT_COLOR } from "../lib/api";
import { Reveal, SectionHead } from "./Primitives";
import { DeltaTable } from "./DeltaTable";

const Tokens = ({ map, big }) => {
  const entries = Object.entries(map || {});
  if (!entries.length) return <div className="text-sm text-[var(--ink-2)]">Nothing yet</div>;
  return (
    <div className="space-y-1">
      {entries.map(([t, v]) => (
        <div key={t} className="flex items-baseline justify-between gap-3" data-testid={`token-${t}`}>
          <span className={`font-display font-bold ${big ? "text-4xl md:text-6xl" : "text-2xl"}`}>{fmt(v, t)}</span>
          <span className="font-mono text-xs text-[var(--ink-2)]">{t}</span>
        </div>
      ))}
    </div>
  );
};

const Card = ({ children, className = "", testid }) => (
  <div className={`relative bg-[var(--surface)] border border-[var(--line)] p-6 md:p-8 overflow-hidden ${className}`} data-testid={testid}>{children}</div>
);

const Inspect = ({ captures, onOpen }) => {
  const settled = (captures || []).filter((c) => c.split?.length || c.status !== "confirmed");
  const [sel, setSel] = useState(settled[0]?.id);
  const cap = settled.find((c) => c.id === sel) || settled[0];
  return (
    <Card className="lg:col-span-5" testid="ledger-inspect">
      <div className="label mb-4">Inspect one capture</div>
      <div className="flex flex-wrap gap-2 mb-5">
        {settled.map((c) => (
          <button key={c.id} onClick={() => setSel(c.id)} data-testid={`ledger-inspect-${c.id}`}
            className={`font-mono text-xs px-2.5 py-1.5 border transition-colors duration-300 ${cap?.id === c.id ? "border-[var(--ignite)] text-[var(--ignite)]" : "border-[var(--line)] text-[var(--ink-2)] hover:text-[var(--ink)]"}`}>
            {captureLabel(c.id)}
          </button>
        ))}
      </div>
      {cap && (
        <>
          <div className="text-sm mb-3">{cap.protocol} · {cap.market} · <span className="uppercase font-mono text-xs">{cap.status}</span></div>
          <DeltaTable split={cap.split} testid="ledger-delta" />
          <button onClick={() => onOpen(cap.id)} className="mt-4 font-mono text-xs uppercase tracking-wider text-[var(--ignite)] hover:underline" data-testid="ledger-open-capture">Open full capture →</button>
        </>
      )}
    </Card>
  );
};

export const Ledger = ({ ledger, captures, onOpen, rebatePools }) => (
  <section id="ledger" className="max-w-[1440px] mx-auto px-5 md:px-10 py-24 md:py-36" data-testid="ledger-section">
    <SectionHead index="04" kicker="Ledger" title={<>Who got<br />paid</>}>
      Earnings from indexed settlements and verified wallet balances. Each token is tracked separately.
    </SectionHead>
    {!ledger ? (
      <p className="text-sm text-[var(--ink-2)]" data-testid="ledger-empty">Ledger unavailable — the desk API didn't respond.</p>
    ) : (
      <Reveal>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <Card className="lg:col-span-7 min-h-[320px]" testid="ledger-lp">
            <img src="/img/ignition.jpg" alt="" className="absolute inset-0 w-full h-full object-cover opacity-25 grayscale [mask-image:linear-gradient(to_left,black,transparent_75%)]" />
            <div className="relative">
              <div className="label text-[var(--lp)]">Uniswap v4 LP rebates</div>
              <div className="text-sm text-[var(--ink-2)] mt-1 mb-8">{ledger.lp?.label}{ledger.lp?.address && ` · ${short(ledger.lp.address)}`}</div>
              <Tokens map={ledger.lp?.rebates} big />
              <div className="font-mono text-xs text-[var(--ink-2)] mt-6">
                {ledger.captures_settled == null ? "Settlement count unavailable." : `${ledger.captures_settled} settled captures`}
                {rebatePools?.length ? (
                  <ul className="mt-2 space-y-1">{rebatePools.map((pool) => <li key={pool.id}>{pool.label}</li>)}</ul>
                ) : (
                  <p className="mt-2">Rebate pool labels unavailable.</p>
                )}
              </div>
            </div>
          </Card>
          <Inspect captures={captures} onOpen={onOpen} />
          {(ledger.agents || []).map((a) => (
            <Card key={a.id} className="lg:col-span-3" testid={`ledger-agent-${a.id}`}>
              <div className="font-display font-bold uppercase text-2xl" style={{ color: AGENT_COLOR[a.id] }}>{a.name}</div>
              <div className="font-mono text-xs text-[var(--ink-2)] mb-5 truncate">{a.ens}</div>
              <div className="label mb-2">Earned</div>
              <Tokens map={a.earnings} />
              {a.balances && <div className="mt-5 border-t border-[var(--line)] pt-4">
                <div className="label mb-2">Wallet balances</div><Tokens map={a.balances} />
              </div>}
              <div className="mt-5 pt-4 border-t border-[var(--line)] flex justify-between font-mono text-xs">
                <span className="text-[var(--ink-2)]">Gas balance</span>
                <span data-testid={`ledger-gas-${a.id}`}>{a.gas_balance_eth == null ? "—" : `${Number(a.gas_balance_eth).toLocaleString("en-US", { maximumFractionDigits: 7 })} ETH`}</span>
              </div>
            </Card>
          ))}
          <Card className="lg:col-span-12 grid md:grid-cols-12 gap-6 items-end" testid="ledger-treasury">
            <div className="md:col-span-5">
              <div className="label text-[var(--treasury)]">Treasury</div>
              <div className="text-sm text-[var(--ink-2)] mt-1">{ledger.treasury?.label} · {short(ledger.treasury?.address)}</div>
            </div>
            <div className="md:col-span-4"><Tokens map={ledger.treasury?.receipts} /></div>
            <div className="md:col-span-3 font-mono text-xs text-[var(--ink-2)] md:text-right">{ledger.network_fee_eth != null ? `Executor network fees · ${ledger.network_fee_eth} ETH`
              : ledger.execution_gas_spent_eth == null ? `Executor gas spent · ${ledger.gas_spent_eth} ETH`
              : `Executor execution gas · ${ledger.execution_gas_spent_eth} ETH (excludes L1 and operator fees)`}
              {ledger.treasury?.balances && <div className="mt-4"><div className="label mb-2">Treasury wallet balances</div>
                <Tokens map={ledger.treasury.balances} />{ledger.treasury.gas_balance_eth != null && <p className="mt-2">Native balance · {ledger.treasury.gas_balance_eth} ETH</p>}</div>}</div>
          </Card>
        </div>
      </Reveal>
    )}
  </section>
);
