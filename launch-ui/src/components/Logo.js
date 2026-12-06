export const Logo = ({ size = 28, className = "" }) => (
  <svg width={size} height={size} viewBox="0 0 64 64" className={className} aria-hidden="true">
    <path d="M32 7 57 32 32 57 7 32Z" fill="none" stroke="currentColor" strokeWidth="3.5" />
    <path d="M36 14 22 35h10l-4 15 14-21H32l4-15Z" fill="var(--ignite)" />
  </svg>
);
