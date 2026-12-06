import { motion } from "framer-motion";
import { fmt } from "../lib/api";

const ROWS = [
  ["lp", "Uniswap v4 LPs", "var(--lp)"],
  ["agents", "Agents", "var(--agents)"],
  ["treasury", "Treasury", "var(--treasury)"],
];

export const SplitBars = ({ group, token, animateKey }) => {
  const total = (group?.lp ?? 0) + (group?.agents ?? 0) + (group?.treasury ?? 0) || 1;
  return (
    <div data-testid="split-bars" key={animateKey}>
      <div className="flex h-3 w-full overflow-hidden gap-[2px]">
        {ROWS.map(([k, , c], i) => (
          <motion.div
            key={k}
            style={{ background: c }}
            initial={{ width: 0 }}
            animate={{ width: `${((group?.[k] ?? 0) / total) * 100}%` }}
            transition={{ duration: 1.1, delay: 0.15 + i * 0.18, ease: [0.16, 1, 0.3, 1] }}
          />
        ))}
      </div>
      <div className="mt-5 grid grid-cols-1 sm:grid-cols-3 gap-4">
        {ROWS.map(([k, label, c], i) => (
          <motion.div
            key={k}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.4 + i * 0.18 }}
            className="flex sm:block items-baseline justify-between"
            data-testid={`split-${k}`}
          >
            <div className="label" style={{ color: c }}>
              {label} · {Math.round(((group?.[k] ?? 0) / total) * 100)}%
            </div>
            <div className="font-display font-bold text-2xl sm:text-3xl mt-1">
              {fmt(group?.[k], token)} <span className="text-base text-[var(--ink-2)]">{token}</span>
            </div>
          </motion.div>
        ))}
      </div>
    </div>
  );
};
