import { motion } from "framer-motion";
import { Logo } from "./Logo";
import { scrollToId } from "../lib/lenis";
import { SOURCE_LABEL } from "../lib/api";

const LINKS = [
  ["desk", "Desk"],
  ["feed", "Feed"],
  ["notable", "Notable"],
  ["captures", "Captures"],
  ["ledger", "Ledger"],
];

export const Nav = ({ mode }) => (
  <motion.header
    initial={{ y: -40, opacity: 0 }}
    animate={{ y: 0, opacity: 1 }}
    transition={{ duration: 0.8, delay: 0.2, ease: [0.16, 1, 0.3, 1] }}
    className="fixed top-0 inset-x-0 z-50 border-b border-[var(--line)] bg-[#07080b]/75 backdrop-blur-xl"
    data-testid="site-nav"
  >
    <div className="max-w-[1440px] mx-auto px-5 md:px-10 h-16 flex items-center justify-between gap-4">
      <button onClick={() => scrollToId("desk")} className="flex items-center gap-2.5" data-testid="nav-logo">
        <Logo size={26} />
        <span className="font-display font-extrabold uppercase tracking-wide text-xl">FlashSquad</span>
      </button>
      <nav className="hidden md:flex items-center gap-8">
        {LINKS.map(([id, t]) => (
          <button
            key={id}
            onClick={() => scrollToId(id)}
            data-testid={`nav-link-${id}`}
            className="label hover:text-[var(--ink)] transition-colors duration-300"
          >
            {t}
          </button>
        ))}
      </nav>
      <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider border border-[var(--line)] px-2.5 py-1.5" data-testid="nav-data-mode">
        <span className="w-1.5 h-1.5 rounded-full bg-amber-300 blink" />
        <span className="text-amber-200">{SOURCE_LABEL[mode] || SOURCE_LABEL.live}</span>
      </div>
    </div>
  </motion.header>
);
