import assert from "node:assert/strict";
import test from "node:test";
import { parseEther } from "viem";
import { compareFixtureLiquidation } from "../script/liquidation-scout.mjs";

const position = {
  borrower: "0x0000000000000000000000000000000000000001",
  principal: parseEther("1000"),
  seizedAssets: parseEther("1200"),
};
const block = { number: 42n, timestamp: 1000n, hash: "seen-block" };

test("Scout pins every route to the same block and compares after incremental cost", async () => {
  const seen = [];
  const decision = await compareFixtureLiquidation({
    position, block, expiresIn: 120n,
    client: { simulateContract: async (call) => {
      const [trade] = call.args;
      assert.equal(call.blockNumber, 42n);
      assert.equal(trade.deadline, 1120n);
      seen.push([trade.arbInput, trade.reverseCycle]);
      return { result: {
        sale: parseEther("1100"),
        arbGain: parseEther(!trade.arbInput ? "0" : trade.reverseCycle ? "3" : "1"),
        debt: position.principal,
      } };
    } },
  });
  assert.deepEqual(seen, [[0n, false], [parseEther("100"), false], [parseEther("100"), true]]);
  assert.equal(decision.mode, "LIQUIDATION_PLUS_ARB");
  assert.equal(decision.route.reverseCycle, true);
  assert.equal(decision.addedNet, parseEther("1"));
});

test("Scout surfaces RPC failures instead of marking them unprofitable", async () => {
  const outage = new Error("RPC unavailable");
  await assert.rejects(compareFixtureLiquidation({
    position, block, expiresIn: 120n,
    client: { simulateContract: async () => { throw outage; } },
  }), (error) => error === outage);
});
