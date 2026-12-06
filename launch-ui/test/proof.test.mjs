import test from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from "viem";
import { receiptProof } from "../server/base-source.mjs";
import { createDeskCache } from "../server/index-cache.mjs";
import { buildDeskSnapshot } from "../server/desk-data.mjs";

const a = (n) => "0x" + n.toString(16).padStart(40, "0");
const [executor, manager, adapter, borrower, morpho, stranger] = [0xe, 0xa, 0xad, 0xb0, 0x30, 0x99].map(a);
const loan = a(0x2000), collateral = a(0x1000); // collateral sorts first: currency0 = collateral
const ev = {
  transfer: parseAbiItem("event Transfer(address indexed from,address indexed to,uint256 value)"),
  liquidate: parseAbiItem("event Liquidate(bytes32 indexed id,address indexed caller,address indexed borrower,uint256 repaidAssets,uint256 repaidShares,uint256 seizedAssets,uint256 badDebtAssets,uint256 badDebtShares)"),
  swap: parseAbiItem("event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)"),
};
function log(address, event, args) {
  const indexed = event.inputs.filter((i) => i.indexed), rest = event.inputs.filter((i) => !i.indexed);
  return { address, topics: encodeEventTopics({ abi: [event], eventName: event.name, args: Object.fromEntries(indexed.map((i) => [i.name, args[i.name]])) }),
    data: encodeAbiParameters(rest, rest.map((i) => args[i.name])), logIndex: 0, blockHash: "0x" + "1".repeat(64), transactionHash: "0x" + "2".repeat(64), blockNumber: 1n, transactionIndex: 0, removed: false };
}
const id = "0x" + "f".repeat(64), alt = "0x" + "e".repeat(64);
const swapLog = (pool, amount0, amount1, fee, sender = executor) => log(manager, ev.swap, { id: pool, sender, amount0, amount1, sqrtPriceX96: 1n, liquidity: 1n, tick: 0, fee });
const liq = (caller, who, seized) => log(morpho, ev.liquidate, { id, caller, borrower: who, repaidAssets: 70n, repaidShares: 1n, seizedAssets: seized, badDebtAssets: 0n, badDebtShares: 0n });
const receipt = { logs: [
  log(loan, ev.transfer, { from: manager, to: executor, value: 71n }),
  liq(stranger, borrower, 999n),          // someone else's liquidation of the same borrower: ignored
  liq(adapter, a(0xdead), 888n),          // our adapter, another borrower: ignored
  liq(adapter, borrower, 80n),
  swapLog(id, -80n, 77n, 500),            // sell collateral for loan
  swapLog(id, 40n, -30n, 500),            // buy collateral with loan
  swapLog(alt, -40n, 35n, 3000),          // sell it in the other pool
  swapLog(id, -5n, 5n, 500, stranger),    // not the executor: ignored
  log(loan, ev.transfer, { from: executor, to: manager, value: 30n }), // the arbitrage payment, not the flash repay
] };
const base = { receipt, executor, manager, adapter, borrower, loan, collateral, principal: 71n };

test("receiptProof reads the flash draw, our liquidation and every executor swap", () => {
  const p = receiptProof(base);
  assert.deepEqual(p.flash, { drawn: "71", repaid: "71" });
  assert.deepEqual(p.liquidation, { repaid: "70", seized: "80" });
  assert.deepEqual(p.legs.map((l) => [l.pool === id ? "sale" : "alt", l.fee, l.paid.side, l.paid.amount, l.received.side, l.received.amount]), [
    ["sale", 500, "collateral", "80", "loan", "77"],
    ["sale", 500, "loan", "30", "collateral", "40"],
    ["alt", 3000, "collateral", "40", "loan", "35"],
  ]);
});

test("receiptProof maps sides when the loan token is currency0", () => {
  const p = receiptProof({ ...base, loan: collateral, collateral: loan, receipt: { logs: [swapLog(id, -80n, 77n, 500)] } });
  assert.deepEqual([p.legs[0].paid, p.legs[0].received], [{ side: "loan", amount: "80" }, { side: "collateral", amount: "77" }]);
  assert.equal(p.liquidation, null);
  assert.equal(p.flash, null);
});

const hex = (v) => "0x" + Number(v).toString(16).padStart(64, "0");
function source(blocks) {
  return {
    async safeBlock() { return { number: 110n, hash: hex(110) }; },
    async blockHash(b) { return hex(Number(b)); },
    async settlements(from, to) { return blocks.filter((b) => from <= b && b <= to).map((b) => ({ transactionHash: hex(Number(b)), logIndex: 0, blockNumber: b })); },
    async capture(l) {
      return { id: `84532-${l.transactionHash}-0`, hash: l.transactionHash, block: String(l.blockNumber), borrower: a(0xb0), timestamp: "2026-12-06T00:00:00.000Z",
        protocol: "Morpho", loan: { address: a(0x11), decimals: 6, symbol: "USDC" }, collateral: { address: a(0x12), decimals: 6, symbol: "WETH" },
        executionGasWei: "1", winner: "scout", swaps: 1, pool: id, rebateFee: 500, version: "7",
        plan: { steps: 1, minimum: "1000000" }, governance: { account: a(0x70), risk: a(0x71), broadcaster: a(0x72) },
        proof: { flash: { drawn: "2000000", repaid: "2000000" }, liquidation: { repaid: "1000000", seized: "3000000" }, legs: [] },
        amounts: { debt: "10000000", donation: "800000", eachAgent: "50000", treasuryPayout: "50000", netSurplus: "1000000", costReserve: "100000" } };
    },
    async balances() { return {}; },
  };
}

test("ENS records are read a few per refresh and a missing one is retried later", async () => {
  let ms = 0; const asked = [];
  const written = new Set([hex(101), hex(102)]);
  const cache = createDeskCache({ source: source([101n, 102n, 103n]), firstBlock: 100n, indexId: "x", report: () => {}, now: () => ms,
    ensBudget: 2, ensRetryMs: 60_000, ensReader: async (h) => { asked.push(h); return written.has(h) ? { name: "scout.flashsquad.eth", key: "k:" + h, value: "sniper" } : null; } });
  await cache.refresh();
  assert.deepEqual(asked, [hex(103), hex(102)]); // newest first, budget 2
  ms = 15_000; await cache.refresh();
  assert.deepEqual(asked.slice(2), [hex(101)]);  // 103 was checked 15 s ago: not yet retried
  written.add(hex(103)); ms = 60_000; await cache.refresh();
  assert.deepEqual(asked.slice(3), [hex(103)]);
  const ens = Object.fromEntries(cache.snapshot().captures.map((c) => [c.executor.tx_hash, c.proof.ens.record?.value ?? null]));
  assert.deepEqual(ens, { [hex(101)]: "sniper", [hex(102)]: "sniper", [hex(103)]: "sniper" });
  ms = 200_000; await cache.refresh();
  assert.equal(asked.length, 4); // found records are never read again
});

test("the snapshot carries per-capture proofs, Scout and Risk timeline entries and labelled rebate pools", async () => {
  const cache = createDeskCache({ source: source([101n]), firstBlock: 100n, indexId: "x", report: () => {} });
  await cache.refresh();
  const view = cache.snapshot();
  const [c] = view.captures;
  assert.deepEqual(c.collateral, { token: "WETH", amount: "3" });
  assert.deepEqual(c.liquidation.seized, { amount: "3", token: "WETH" });
  assert.deepEqual(c.proof.uniswap.flash.drawn, { amount: "2", token: "USDC" });
  assert.equal(c.proof.uniswap.donation.amount, "0.8");
  assert.equal(c.proof.particlecs.policy_version, "7");
  assert.equal(c.proof.particlecs.risk_signer, a(0x71));
  assert.deepEqual(c.timeline.map((e) => e.agent), ["scout", "risk", "executor", "split"]);
  assert.match(c.timeline[1].message, /policy v7/);
  assert.deepEqual(view.config.rebate_pools, [{ id, label: "Morpho · WETH/USDC 0.05%" }]);
  assert.ok(view.activity.some((e) => e.agent === "risk") && view.activity.some((e) => e.agent === "scout"));
});
