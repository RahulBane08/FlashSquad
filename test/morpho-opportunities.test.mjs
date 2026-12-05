import assert from "node:assert/strict";
import test from "node:test";
import { sizeMorphoLiquidation } from "../script/morpho-sizing.mjs";
import { quoteMorphoOpportunities } from "../script/morpho-opportunities.mjs";

const address = (digit) => `0x${digit.repeat(40)}`;
const marketId = `0x${"a".repeat(64)}`;
const block = { number: 50n, timestamp: 2000n, hash: "snapshot" };

test("size caps seized collateral and rounds repayment as Morpho does", () => {
  assert.deepEqual(sizeMorphoLiquidation({
    shares: 780_000_000n, collateral: 1000n, totalBorrowAssets: 1380n, totalBorrowShares: 1_380_000_000n,
    price: 9n * 10n ** 35n, lltv: 8n * 10n ** 17n,
  }), [
    { seizedAssets: 230n, principal: 195n },
    { seizedAssets: 460n, principal: 390n },
    { seizedAssets: 921n, principal: 780n },
  ]);
});

test("quote uses the configured market, best absolute net and reviewed surplus floor", async () => {
  const calls = [];
  const policy = { executor: address("2"), arbInput: "10", baseCost: "2", combinedCost: "4", minimumNet: "5" };
  const client = {
    readContract: async ({ functionName }) => ({ lender: address("1"), marketId, governedAccount: address("3") })[functionName],
    getBlock: async ({ blockTag, blockNumber }) => blockTag === "latest" || blockNumber === 51n
      ? { ...block, number: 51n, hash: "review-block" } : block,
    simulateContract: async (call) => {
      const [trade] = call.args;
      assert.equal(call.account, address("3"));
      calls.push(trade);
      if (call.blockNumber === 51n) {
        assert.equal(trade.minNetSurplus, 11n);
        return { result: { netSurplus: 13n } };
      }
      assert.equal(call.blockNumber, block.number);
      return { result: {
        debt: trade.principal,
        sale: trade.principal + (trade.seizedAssets === 80n ? 12n : 4n),
        arbGain: trade.arbInput === 0n ? 0n : trade.reverseCycle ? 0n : 5n,
      } };
    },
  };
  const input = { client, morpho: address("1"), marketId, block, policy, positions: [
    { borrower: address("4"), sizes: [{ seizedAssets: 40n, principal: 30n }, { seizedAssets: 80n, principal: 60n }] },
    { borrower: address("5") },
  ] };
  const [result] = await quoteMorphoOpportunities(input);
  assert.equal(calls.length, 7);
  assert.deepEqual(result.review, { blockNumber: 51n, blockHash: "review-block", status: "SIMULATED", netSurplus: 13n });
  assert.equal(result.trials[0].mode, "LIQUIDATION_PLUS_ARB");
  assert.equal(result.best.trade.seizedAssets, 80n);
  assert.equal(result.best.expectedNet, 13n);
  assert.equal(result.best.trade.minNetSurplus, 11n);
  const expiredClient = { ...client, getBlock: async (options) => {
    const snapshot = await client.getBlock(options);
    return { ...snapshot, timestamp: 2120n };
  } };
  const [expired] = await quoteMorphoOpportunities({ ...input, client: expiredClient });
  assert.equal(expired.review.reason, "EXPIRED");
  assert.equal(calls.length, 13);
  await assert.rejects(quoteMorphoOpportunities({ ...input, morpho: address("9") }), /different Morpho market/);
});
