// Notable settlements, recomputed on every refresh from the full on-chain history (not the recent-captures window),
// so a rare settlement never scrolls off the desk:
// - every Aave v3 settlement: a real market on the Chainlink ETH feed, liquidated on a real price move;
// - the newest Aave rows are capped at realMarketLimit;
// - the latest Morpho settlement of each route (liquidation alone, liquidation plus arbitrage);
// - the latest Steward hold the operator cancelled, and the latest one approved.
import { formatUnits } from "viem";
import { displayToken } from "./base-source.mjs";

const realMarket = (protocol) => /aave/i.test(protocol ?? "");
const routeOf = (record) => {
  const steps = record.plan?.steps ?? record.swaps;
  return steps === 1 ? "liquidation_only" : steps > 1 ? "combined" : null;
};
// A record without a surplus (or loan token) shows no amount rather than failing the whole snapshot.
const surplusOf = (record) => {
  if (record.amounts?.netSurplus == null || record.loan?.decimals == null) return null;
  return `${Number(formatUnits(BigInt(record.amounts.netSurplus), record.loan.decimals)).toFixed(2)} ${displayToken(record.loan)}`;
};

export const notableLimit = 8;
// Real-market rows are capped so they never crowd out the route and hold rows.
export const realMarketLimit = 4;

// records: every settlement, any order. holds: the desk's Steward hold rows.
export function notableSettlements(records, holds = []) {
  const newest = [...records].sort((a, b) => Number(b.block) - Number(a.block) || (b.logIndex ?? 0) - (a.logIndex ?? 0));
  const settlement = (record, kind, title) => ({
    id: record.id, kind, title, ts: record.timestamp, tx_hash: record.hash, protocol: record.protocol,
    route: routeOf(record), surplus: surplusOf(record),
  });
  const rows = newest.filter((record) => realMarket(record.protocol)).slice(0, realMarketLimit).map((record) => settlement(record, "real_market",
    routeOf(record) === "combined" ? "Real ETH price move: liquidated with an arbitrage leg" : "Real ETH price move: liquidated"));
  const demo = newest.filter((record) => /morpho/i.test(record.protocol ?? ""));
  const latest = (route) => demo.find((record) => routeOf(record) === route);
  const alone = latest("liquidation_only");
  const combined = latest("combined");
  if (combined) rows.push(settlement(combined, "route_combined", "Liquidation plus arbitrage won"));
  if (alone) rows.push(settlement(alone, "route_alone", "Liquidation alone won"));
  const hold = (pattern, kind, title) => {
    const row = [...holds].sort((a, b) => (b.ts ?? "").localeCompare(a.ts ?? "")).find((item) => pattern.test(item.message ?? ""));
    if (row) rows.push({ id: row.id, kind, title, ts: row.ts, tx_hash: row.tx_hash, detail: row.message });
  };
  hold(/^Operator cancelled/, "hold_cancelled", "Steward change held on chain, cancelled by the operator");
  hold(/^Operator approved/, "hold_approved", "Steward change held on chain, approved by the operator");
  return rows.slice(0, notableLimit);
}
