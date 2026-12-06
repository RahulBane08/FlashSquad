import assert from "node:assert/strict";
import test from "node:test";
import { oracleSqrtPriceX96 } from "../script/aave-edge.mjs";
import { maxPremiumBps, minimumRefuel, minimumWethOut, refuelPriceLimit, riskGas, riskTopup, topupGasMargin, topupsQuiet } from "../script/treasury-refuel.mjs";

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
  const limit = refuelPriceLimit({ wethUsd, usdcUsd, poolFee: 500 }); // 0.05% fee -> price limit at oracle +2.94%
  const priceRatio = Number(limit) ** 2 / Number(oracle) ** 2;
  assert.ok(Math.abs(priceRatio - 1.0294) < 1e-6, `limit is ${priceRatio}x the oracle price`);
  assert.ok(priceRatio / (1 - 0.0005) <= 1.03, "price plus the input fee stays within 3%");
  assert.throws(() => refuelPriceLimit({ wethUsd, usdcUsd, poolFee: 30_000 }), /exceeds/);
});

test("refuel waits while a worker gas top-up is near, unless the treasury cannot afford it (then none can fire)", () => {
  const rule = (recipientRole, lowBalance) => ({ donorRole: "treasury", recipientRole, asset: "native", lowBalance, targetBalance: "1000", maxTransfer: "400", donorFloor: "1000" });
  const rules = [rule("executor", "200"), rule("scout", "40")];
  const rich = 10n ** 18n;
  const m = 2n * topupGasMargin;
  assert.equal(topupsQuiet(rules, { executor: 200n + m, scout: 40n + m }, rich), true); // exactly two gas margins above
  assert.equal(topupsQuiet(rules, { executor: 199n + m, scout: 40n + m }, rich), false);
  assert.equal(topupsQuiet(rules, { executor: 900n }, rich), false); // unknown balance counts as empty
  // Executor empty: the worker would send min(target, maxTransfer) = 400 plus gas above the 1000 reserve.
  const edge = 1000n + 400n + topupGasMargin;
  const scoutOk = { scout: 40n + 2n * topupGasMargin };
  assert.equal(topupsQuiet(rules, { executor: 0n, ...scoutOk }, edge), true); // reserve + 1 wei case: worker cannot pay
  assert.equal(topupsQuiet(rules, { executor: 0n, ...scoutOk }, edge + 1n), false);
  assert.equal(topupsQuiet([{ donorRole: "scout", recipientRole: "risk", asset: "native", lowBalance: "9" }], {}, 0n), true);
});

test("Risk's gas is refilled to target below the low mark, never dipping the treasury below its reserve", () => {
  assert.equal(riskTopup({ riskEth: riskGas.low, treasuryEth: 10n ** 18n }), 0n);
  assert.equal(riskTopup({ riskEth: riskGas.low - 1n, treasuryEth: 10n ** 18n }), riskGas.target - riskGas.low + 1n);
  assert.equal(riskTopup({ riskEth: 0n, treasuryEth: riskGas.reserve + riskGas.target }), 0n);
  assert.equal(riskTopup({ riskEth: 0n, treasuryEth: riskGas.reserve + riskGas.target + 1n }), riskGas.target);
});
