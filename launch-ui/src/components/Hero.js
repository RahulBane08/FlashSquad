import { motion, useScroll, useTransform } from "framer-motion";
import { useRef } from "react";
import { DeskVisual } from "./DeskVisual";

const LINES = ["Liquidations", "that pay", "liquidity providers"];
const POINTS = [
  "Agents hunt risky loans around the clock.",
  "Liquidated in one atomic Uniswap v4 flash transaction.",
  "LPs share the profit; agents earn their cut on chain.",
  "Each liquidating agent has its own ENS name.",
  "Scout, Sniper and Risk pay for their AI inference from their earnings.",
  "Liquidations and strategy changes run through Bloxchain (Particle CS).",
  "AI proposes, simulations decide, a human approves strategy changes.",
];

const MaskedLine = ({ text, i }) => (
  <span className="block overflow-hidden pb-[0.06em]">
    <motion.span
      className={`block ${i === 2 ? "text-[var(--ignite)]" : ""}`}
      initial={{ y: "105%" }}
      animate={{ y: "0%" }}
      transition={{ duration: 1.1, delay: 0.35 + i * 0.14, ease: [0.16, 1, 0.3, 1] }}
    >
      {text}
    </motion.span>
  </span>
);

export const Hero = ({ desk, replay, sourceStatus }) => {
  const ref = useRef(null);
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start start", "end start"] });
  const imgY = useTransform(scrollYProgress, [0, 1], ["0%", "18%"]);
  const imgScale = useTransform(scrollYProgress, [0, 1], [1.08, 1.2]);

  return (
    <section id="desk" ref={ref} className="relative pt-28 md:pt-32 pb-16 md:pb-24 overflow-hidden" data-testid="hero-section">
      <div className="absolute inset-0 grid-bg opacity-[0.35] [mask-image:radial-gradient(ellipse_at_30%_20%,black,transparent_70%)]" />
      <div
        className="absolute right-0 top-0 h-[78vh] md:h-[92vh] w-full md:w-[46vw] overflow-hidden opacity-40 md:opacity-100"
        style={{ clipPath: "polygon(22% 0, 100% 0, 100% 100%, 0 100%)" }}
      >
        <motion.img
          src="/img/pad.jpg"
          alt="Rocket standing on a launch pad at dusk"
          style={{ y: imgY, scale: imgScale }}
          className="w-full h-full object-cover grayscale contrast-125 brightness-75"
        />
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_60%_35%,transparent_0,rgba(7,8,11,.55)_45%,#07080b_85%)]" />
        <div className="absolute inset-0 bg-gradient-to-t from-[#07080b] via-transparent to-transparent" />
      </div>

      <div className="relative max-w-[1440px] mx-auto px-5 md:px-10">
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.15, duration: 0.8 }} className="label flex flex-wrap gap-x-4 gap-y-2 mb-8">
          <span className="text-[var(--ignite)]">● Pad 01</span>
          <span>Uniswap v4 flash accounting</span>
        </motion.div>
        <h1 className="hero-headline font-display font-black uppercase leading-[0.86] tracking-tight" aria-label={LINES.join(" ")} data-testid="hero-headline">
          {LINES.map((l, i) => (
            <MaskedLine key={l} text={l} i={i} />
          ))}
        </h1>
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.9, duration: 0.9 }}
          className="hero-intro mt-8 text-base md:text-lg text-[var(--ink-2)] leading-relaxed"
          data-testid="hero-intro"
        >
          <p>FlashSquad is an autonomous liquidation desk.</p>
          <ul className="hero-points">
            {POINTS.map((point) => <li key={point}>{point}</li>)}
          </ul>
        </motion.div>
        <div className="mt-14 md:mt-20">
          {sourceStatus}
          <DeskVisual desk={desk} replay={replay} />
        </div>
      </div>
    </section>
  );
};
