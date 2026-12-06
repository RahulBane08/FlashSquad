const WORDS = ["Scan", "Flash", "Liquidate", "Sell", "Arb", "Repay", "Split with LPs"];

export const Marquee = () => (
  <div className="relative border-y border-[var(--line)] py-6 md:py-8 overflow-hidden select-none" data-testid="editorial-marquee" aria-hidden="true">
    <div className="marquee-track flex w-max whitespace-nowrap">
      {[0, 1].map((k) => (
        <div key={k} className="flex items-center">
          {WORDS.map((w, i) => (
            <span key={`${k}-${w}`} className="flex items-center font-display font-black uppercase text-5xl md:text-8xl tracking-tight px-6 md:px-10">
              <span className={i % 2 ? "outline-text" : ""}>{w}</span>
              <span className="ml-12 md:ml-20 text-[var(--ignite)] text-3xl md:text-5xl">◆</span>
            </span>
          ))}
        </div>
      ))}
    </div>
  </div>
);
