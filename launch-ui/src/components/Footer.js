import { Logo } from "./Logo";
import { short } from "../lib/api";

export const Footer = ({ config }) => (
  <footer className="relative border-t border-[var(--line)] overflow-hidden" data-testid="site-footer">
    <img src="/img/trail.jpg" alt="Long exposure of a rocket launch trail" className="absolute inset-0 w-full h-full object-cover opacity-30 grayscale" />
    <div className="absolute inset-0 bg-gradient-to-t from-[#07080b] via-[#07080b]/80 to-[#07080b]/40" />
    <div className="relative max-w-[1440px] mx-auto px-5 md:px-10 pt-24 pb-10">
      <div className="grid md:grid-cols-12 gap-10">
        <div className="md:col-span-7">
          <div className="label mb-4">Data source</div>
          <p className="text-base md:text-lg leading-relaxed max-w-xl">
            The live desk reads safe Base Sepolia receipts and wallet balances. Illustrative replay uses a separate example dataset.
          </p>
        </div>
        <div className="md:col-span-5 font-mono text-xs space-y-2 text-[var(--ink-2)]">
          <div className="flex justify-between gap-4"><span>Chain</span><span className="text-[var(--ink)]">{config?.chain || "Base Sepolia"}</span></div>
          <div className="flex justify-between gap-4"><span>Executor contract</span><span className="text-[var(--ink)]">{short(config?.contract?.address)}</span></div>
          <div className="flex justify-between gap-4"><span>LP rebate pools</span><span className="text-[var(--ink)]">{config?.rebate_pool_count ?? short(config?.lp_pool?.address)}</span></div>
          <div className="flex justify-between gap-4"><span>Governance</span><span className="text-[var(--ink)]">ParticleCS</span></div>
        </div>
      </div>
      <div className="mt-20 flex items-end gap-4">
        <Logo size={64} className="shrink-0 hidden sm:block" />
        <div className="font-display font-black uppercase leading-[0.8] tracking-tight text-[18vw] md:text-[12rem]">FlashSquad</div>
      </div>
      <div className="mt-8 label flex flex-wrap justify-between gap-3">
        <span>© 2026 FlashSquad</span><span>One transaction · or nothing</span>
      </div>
    </div>
  </footer>
);
