import assert from "node:assert/strict";
import test from "node:test";
import { oracleSqrtPriceX96 } from "../script/aave-edge.mjs";
import { maxPremiumBps, minimumRefuel, minimumWethOut, refuelPriceLimit, topupsQuiet } from "../script/treasury-refuel.mjs";

// Aave oracle prices are 8-decimal USD: ETH $1406.02, USDC $1.00.
const wethUsd = 140_602_000_000n;
const usdcUsd = 100_000_000n;

test("the swap's price limit is the oracle price plus 3%, never more", () => {
  const oracle = oracleSqrtPriceX96({ wethUsd, usdcUsd });
  const limit = refuelPriceLimit({ wethUsd, usdcUsd });
  const priceRatio = Number(limit) ** 2 / Number(oracle) ** 2; // price is the square of sqrtPriceX96
  assert.ok(Math.abs(priceRatio - 1.03) < 1e-6, `limit is ${priceRatio}x the oracle price`);
  assert.ok(limit > oracle);
  assert.equal(maxPremiumBps, 300n);
});

test("the minimum WETH out is the oracle amount less the 3% premium", () => {
  // 0.112772 USDC at $1406.02 = 0.0000802066 WETH; less 3% (÷1.03) = 0.0000778705 WETH.
  const out = minimumWethOut({ usdcIn: 112_772n, wethUsd, usdcUsd });
  assert.equal(out, 112_772n * 10n ** 12n * usdcUsd / wethUsd * 10_000n / 10_300n);
  assert.ok(Math.abs(Number(out) / 1e18 - 0.0000778705) < 1e-10, String(out));
  assert.equal(minimumRefuel, 50_000n);
});

test("the pool fee comes out of the 3% premium", () => {
  const oracle = oracleSqrtPriceX96({ wethUsd, usdcUsd });
  const limit = refuelPriceLimit({ wethUsd, usdcUsd, poolFee: 500 }); // 0.05% fee -> price limit at oracle +2.95%
  const priceRatio = Number(limit) ** 2 / Number(oracle) ** 2;
  assert.ok(Math.abs(priceRatio - 1.0295) < 1e-6, `limit is ${priceRatio}x the oracle price`);
  assert.throws(() => refuelPriceLimit({ wethUsd, usdcUsd, poolFee: 30_000 }), /exceeds/);
});

test("refuel waits while any treasury gas top-up is near", () => {
  const rules = [
    { donorRole: "treasury", recipientRole: "executor", asset: "native", lowBalance: "200" },
    { donorRole: "treasury", recipientRole: "scout", asset: "native", lowBalance: "40" },
  ];
  assert.equal(topupsQuiet(rules, { executor: 250n, scout: 50n }), true); // exactly a quarter above
  assert.equal(topupsQuiet(rules, { executor: 249n, scout: 500n }), false);
  assert.equal(topupsQuiet(rules, { executor: 900n }), false); // unknown balance counts as empty
  assert.equal(topupsQuiet([{ donorRole: "scout", recipientRole: "risk", asset: "native", lowBalance: "9" }], {}), true);
});
