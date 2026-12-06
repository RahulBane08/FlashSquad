import Lenis from "lenis";

export const lenisRef = { current: null };

export const startLenis = () => {
  const lenis = new Lenis({ duration: 1.15, smoothWheel: true });
  lenisRef.current = lenis;
  let id;
  const raf = (t) => {
    lenis.raf(t);
    id = requestAnimationFrame(raf);
  };
  id = requestAnimationFrame(raf);
  return () => {
    cancelAnimationFrame(id);
    lenis.destroy();
    lenisRef.current = null;
  };
};

export const scrollToId = (id, options) => {
  const el = document.getElementById(id);
  if (!el) return;
  if (lenisRef.current) lenisRef.current.scrollTo(el, { offset: -72, ...options });
  else if (options?.immediate) window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 72, behavior: "instant" });
  else el.scrollIntoView({ behavior: "smooth" });
};
