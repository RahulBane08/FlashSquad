import { fmt, RECIPIENTS } from "../lib/api";

export const DeltaTable = ({ split, testid = "delta-table" }) => {
  if (!split?.length) return <p className="text-sm text-[var(--ink-2)]" data-testid={`${testid}-empty`}>No balances changed on this capture.</p>;
  return (
    <ul className="divide-y divide-[var(--line)] border-y border-[var(--line)]" data-testid={testid}>
      {split.map((s) => (
        <li key={s.recipient} className="flex items-center justify-between py-2.5">
          <span className="flex items-center gap-2 text-sm">
            <span className="w-2 h-2 rotate-45" style={{ background: RECIPIENTS[s.recipient]?.color }} />
            {RECIPIENTS[s.recipient]?.label || s.recipient}
          </span>
          <span className="font-mono text-sm text-emerald-300">
            +{fmt(s.amount, s.token)} {s.token}
          </span>
        </li>
      ))}
    </ul>
  );
};
