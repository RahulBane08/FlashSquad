import { motion, useMotionValue, useSpring, useTransform } from "framer-motion";
import { useEffect, useState } from "react";
import { Play, RotateCcw } from "lucide-react";
import { captureLabel, clock, fmt, short, groupSplit, AGENT_COLOR } from "../lib/api";
import { SourceBadge } from "./Primitives";
import { SplitBars } from "./SplitBars";

const STAGES = ["scout", "sniper", "risk", "executor", "split"];
const SNIPER_LABEL = { proposed_better: "Proposed better route", lost_to_baseline: "Lost to baseline", skipped: "Skipped" };

const nodeText = (id, c) => {
  if (!c) return { head: "Standing by", body: "" };
  if (id === "scout") return { head: c.borrower?.health_factor == null ? "Borrower" : `HF ${c.borrower.health_factor.toFixed(3)}`, body: `${c.protocol} · ${c.market} · ${short(c.borrower?.address)}` };
  if (id === "sniper") {
    const inf = c.sniper?.inference;
    const tag = inf?.ran ? (inf.changed_route ? "Model changed route" : "Model ignored") : inf?.ran === false ? "Deterministic" : "On-chain evidence";
    return { head: SNIPER_LABEL[c.sniper?.outcome] || "No attributed win", body: `${tag} · ${c.sniper?.summary || ""}` };
  }
  if (id === "risk") return { head: c.risk?.decision === "approved" ? "Approved · signed" : "Rejected", body: c.risk?.reason };
  const st = c.executor?.state;
  return { head: st === "not_submitted" ? "Not submitted" : st, body: c.executor?.tx_hash ? `tx ${short(c.executor.tx_hash)} · blk ${c.executor.block}` : "Plan stopped at Risk" };
};

const Node = ({ id, idx, step, cap }) => {
  const reached = step >= idx;
  const active = step === idx;
  const idleHead = id === "scout" ? "Scanning" : "Standing by";
  const t = reached ? nodeText(id, cap) : { head: step < 0 ? idleHead : "Waiting", body: "" };
  const bad = reached && (t.head === "Rejected" || t.head === "reverted" || t.head === "Not submitted");
  return (
    <div data-testid={`desk-node-${id}`} className={`relative pl-10 md:pl-0 md:pt-10 md:min-h-[92px] ${step < 0 ? "opacity-70" : ""}`}>
      <motion.span
        className="absolute left-[9px] md:left-0 top-1 md:top-[13px] w-4 h-4 rotate-45 border-2"
        animate={{ backgroundColor: reached ? AGENT_COLOR[id] : "#07080b", scale: active ? 1.35 : 1 }}
        style={{ borderColor: AGENT_COLOR[id] }}
        transition={{ duration: 0.4 }}
      />
      <div className="label mb-1.5" style={{ color: AGENT_COLOR[id] }}>
        0{idx + 1} · {id}
      </div>
      <motion.div key={`${t.head}-${step}`} initial={{ opacity: 0.2, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45 }}>
        <div className={`font-display font-bold uppercase text-2xl leading-none ${bad ? "text-rose-300" : ""}`}>{t.head}</div>
        {t.body && <p className="mt-2 text-[13px] text-[var(--ink-2)] leading-snug pr-4">{t.body}</p>}
      </motion.div>
    </div>
  );
};

const Idle = ({ desk }) => (
  <div className="flex flex-col sm:flex-row items-start sm:items-center gap-6" data-testid="desk-idle">
    <div className="relative w-24 h-24 shrink-0 rounded-full border border-[var(--line)] overflow-hidden">
      <div className="absolute inset-0 radar-sweep rounded-full" />
      <div className="absolute inset-[30%] rounded-full border border-cyan-300/30" />
      <span className="absolute left-[62%] top-[30%] w-1.5 h-1.5 rounded-full bg-cyan-300 blink" />
    </div>
    <div>
      <div className="font-display font-bold uppercase text-3xl leading-none">{desk?.last_scan ? "Market scan" : "Waiting for a capture"}</div>
      <p className="mt-2 text-sm text-[var(--ink-2)] max-w-md">
        {desk?.last_scan ? `Last scan ${clock(desk.last_scan.ts)} UTC · ${desk.last_scan.message}` :
          "No worker scan is available. The desk continues checking Base Sepolia for confirmed settlements."}
      </p>
    </div>
  </div>
);

export const DeskVisual = ({ desk, replay }) => {
  const cap = replay?.cap || desk?.latest_capture || null;
  const [step, setStep] = useState(-1);
  const [runKey, setRunKey] = useState(0);
  const mx = useMotionValue(0);
  const my = useMotionValue(0);
  const rx = useSpring(useTransform(my, [-0.5, 0.5], [5, -5]), { stiffness: 120, damping: 20 });
  const ry = useSpring(useTransform(mx, [-0.5, 0.5], [-6, 6]), { stiffness: 120, damping: 20 });

  useEffect(() => {
    if (!cap) return undefined;
    let i = 0;
    setStep(0);
    const t = setInterval(() => {
      i += 1;
      if (i > 4) {
        clearInterval(t);
        return;
      }
      setStep(i);
    }, 1500);
    return () => clearInterval(t);
  }, [cap?.id, runKey, replay?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (step !== 4) return undefined;
    const t = setTimeout(() => setStep(-1), 9000);
    return () => clearTimeout(t);
  }, [step]);

  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    mx.set((e.clientX - r.left) / r.width - 0.5);
    my.set((e.clientY - r.top) / r.height - 0.5);
  };
  const progress = step < 0 ? 0 : step / 4;
  const settled = step === 4;
  const confirmed = cap?.status === "confirmed";

  return (
    <div style={{ perspective: 1600 }} onMouseMove={onMove} onMouseLeave={() => { mx.set(0); my.set(0); }}>
      <motion.div
        style={{ rotateX: rx, rotateY: ry, transformStyle: "preserve-3d" }}
        initial={{ opacity: 0, y: 40 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 1, duration: 1, ease: [0.16, 1, 0.3, 1] }}
        className="relative border border-[var(--line)] bg-[#0b0d12]/85 backdrop-blur-md"
        data-testid="desk-visual"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 md:px-8 py-4 border-b border-[var(--line)]">
          <div className="flex items-center gap-3 flex-wrap">
            <span className="label text-[var(--ink)]">Desk at a glance</span>
            {cap && <span className="font-mono text-xs text-[var(--ink-2)]">{step < 0 ? `last · ${captureLabel(cap.id)}` : captureLabel(cap.id)}</span>}
            {cap && <SourceBadge source={cap.source} testid="desk-source-badge" />}
          </div>
          <div className="flex items-center gap-4">
            <span className="font-mono text-xs text-[var(--ink-2)]" data-testid="desk-stage-clock">
              {step < 0 ? "T— IDLE" : `T+${String(step * 3).padStart(2, "0")}s · ${STAGES[step]}`}
            </span>
            <button
              onClick={() => setRunKey((k) => k + 1)}
              disabled={!cap}
              data-testid="desk-replay-button"
              className="group inline-flex items-center gap-2 bg-[var(--ignite)] text-[#07080b] font-mono text-xs uppercase tracking-wider px-3.5 py-2 hover:bg-[var(--ink)] transition-colors duration-300 disabled:opacity-40"
            >
              {step < 0 ? <Play size={14} /> : <RotateCcw size={14} className="group-hover:-rotate-180 transition-transform duration-500" />}
              Replay
            </button>
          </div>
        </div>

        <div className="relative px-5 md:px-8 pt-8 pb-8">
          <div className="absolute left-[29px] md:left-8 md:right-8 top-8 bottom-8 md:bottom-auto md:top-[47px] w-px md:w-auto md:h-px bg-[var(--line)]" />
          <motion.div
            className="absolute left-[29px] md:left-8 top-8 md:top-[47px] w-px md:h-px bg-[var(--ignite)] origin-top md:origin-left hidden md:block"
            animate={{ width: `calc((100% - 4rem) * ${progress})` }}
            transition={{ duration: 1.2, ease: [0.16, 1, 0.3, 1] }}
          />
          <motion.div
            className="absolute left-[29px] top-8 w-px bg-[var(--ignite)] md:hidden"
            animate={{ height: `calc((100% - 4rem) * ${progress})` }}
            transition={{ duration: 1.2, ease: [0.16, 1, 0.3, 1] }}
          />
          <div className="grid grid-cols-1 md:grid-cols-5 gap-6 md:gap-4">
            {STAGES.slice(0, 4).map((id, i) => (
              <Node key={id} id={id} idx={i} step={step} cap={cap} />
            ))}
            <div data-testid="desk-node-split" className="relative pl-10 md:pl-0 md:pt-10">
              <motion.span
                className="absolute left-[9px] md:left-0 top-1 md:top-[13px] w-4 h-4 rotate-45 border-2 border-[var(--ignite)]"
                animate={{ backgroundColor: settled ? "#ff6a2b" : "#07080b", scale: settled ? 1.35 : 1 }}
              />
              <div className="label mb-1.5 text-[var(--ignite)]">05 · settlement</div>
              {settled ? (
                confirmed ? (
                  <div className="font-display font-bold uppercase text-2xl leading-none" data-testid="desk-surplus">
                    {fmt(cap.surplus?.amount, cap.surplus?.token)} {cap.surplus?.token}
                  </div>
                ) : (
                  <div className="font-display font-bold uppercase text-2xl leading-none text-rose-300">No payout</div>
                )
              ) : (
                <div className="font-display font-bold uppercase text-2xl leading-none text-[var(--ink-2)]">{step < 0 ? "Idle" : "Pending"}</div>
              )}
            </div>
          </div>
        </div>

        <div className="border-t border-[var(--line)] px-5 md:px-8 py-7 min-h-[150px]">
          {step < 0 ? (
            <Idle desk={desk} />
          ) : settled && confirmed ? (
            <SplitBars group={groupSplit(cap.split)} token={cap.surplus?.token} animateKey={`${cap.id}-${runKey}-${replay?.key}`} />
          ) : settled ? (
            <p className="text-sm text-rose-200 max-w-2xl" data-testid="desk-no-payout">
              {cap.status === "reverted"
                ? `${cap.executor?.summary} The whole transaction rolled back — flash funds, liquidation and payouts never happened.`
                : `${cap.risk?.reason}. Nothing was submitted on-chain.`}
            </p>
          ) : (
            <p className="font-mono text-xs text-[var(--ink-2)] uppercase tracking-wider">
              Funding · liquidation · sale · optional arb · repay · payout — one transaction
              <span className="blink text-[var(--ignite)]"> _</span>
            </p>
          )}
        </div>
      </motion.div>
    </div>
  );
};
