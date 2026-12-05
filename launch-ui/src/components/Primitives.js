import { motion } from "framer-motion";

export const Reveal = ({ children, delay = 0, className = "", y = 28 }) => (
  <motion.div
    className={className}
    initial={{ opacity: 0.001, y }}
    whileInView={{ opacity: 1, y: 0 }}
    viewport={{ once: true, amount: 0.1 }}
    transition={{ duration: 0.9, delay, ease: [0.16, 1, 0.3, 1] }}
  >
    {children}
  </motion.div>
);

export const SourceBadge = ({ source, testid }) => {
  const map = {
    recorded: { t: "Recorded", c: "text-amber-300 border-amber-300/40" },
    seeded: { t: "Seeded testnet", c: "text-cyan-300 border-cyan-300/40" },
    live: { t: "Live", c: "text-emerald-300 border-emerald-300/40" },
  };
  const m = map[source] || map.recorded;
  return (
    <span data-testid={testid} className={`font-mono text-[11px] uppercase tracking-wider border px-1.5 py-0.5 whitespace-nowrap ${m.c}`}>
      {m.t}
    </span>
  );
};

export const StatusBadge = ({ status, testid }) => {
  const map = {
    confirmed: "bg-emerald-400/10 text-emerald-300",
    reverted: "bg-rose-400/10 text-rose-300",
    rejected: "bg-zinc-400/10 text-zinc-300",
    submitted: "bg-amber-400/10 text-amber-300",
  };
  return (
    <span data-testid={testid} className={`font-mono text-[11px] uppercase tracking-wider px-2 py-0.5 whitespace-nowrap ${map[status] || map.rejected}`}>
      {status}
    </span>
  );
};

export const SectionHead = ({ index, kicker, title, children }) => (
  <Reveal className="mb-12 md:mb-16 grid md:grid-cols-12 gap-6 items-end">
    <div className="md:col-span-7">
      <div className="label mb-4">
        <span className="text-[var(--ignite)]">{index}</span> / {kicker}
      </div>
      <h2 className="font-display font-extrabold uppercase text-5xl sm:text-6xl lg:text-7xl leading-[0.9] tracking-tight">{title}</h2>
    </div>
    {children && <p className="md:col-span-5 text-sm md:text-base text-[var(--ink-2)] leading-relaxed">{children}</p>}
  </Reveal>
);
