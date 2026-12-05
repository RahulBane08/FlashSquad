import assert from "node:assert/strict";
import test from "node:test";
import { zeroAddress } from "viem";
import { scanMorphoMarket } from "../script/morpho-scout.mjs";

const address = (digit) => `0x${digit.repeat(40)}`;
const marketId = `0x${"0".repeat(64)}`;
const block = { number: 2_003n, hash: "snapshot" };
const log = (onBehalf) => ({ eventName: "Borrow", args: { id: marketId, onBehalf, receiver: address("9") } });

test("Morpho Scout discovers owners, accrues in simulation, and respects one-unit health boundaries", async () => {
  const windows = [];
  const client = {
    readContract: async (call) => {
      assert.equal(call.blockNumber, block.number);
      return [address("1"), address("2"), address("3"), zeroAddress, 800_000_000_000_000_000n];
    },
    getLogs: async ({ fromBlock, toBlock, events }) => {
      assert.ok(events.some(({ name }) => name === "Liquidate"));
      windows.push([fromBlock, toBlock]);
      return toBlock === block.number ? [log(address("4")), log(address("5")), log(address("6"))] : [log(address("4"))];
    },
    multicall: async ({ contracts, blockNumber, batchSize, allowFailure }) => {
      assert.equal(blockNumber, block.number);
      assert.equal(batchSize, 0);
      assert.equal(allowFailure, false);
      assert.deepEqual(contracts.map(({ functionName }) => functionName),
        ["accrueInterest", "market", "price", "position", "position", "position"]);
      return [undefined, [0n, 0n, 1000n, 1_000_000_000n], 10n ** 36n,
        [0n, 400_000_000n, 500n], [0n, 400_000_001n, 500n], [0n, 0n, 500n]];
    },
    getBlock: async () => block,
  };
  const result = await scanMorphoMarket({ client, morpho: address("a"), marketId, fromBlock: 1n, block });
  assert.deepEqual(windows, [[1n, 2000n], [2001n, 2003n]]);
  assert.equal(result.discovered, 3);
  assert.deepEqual(result.positions.map((row) => [row.borrower, row.debt, row.maxBorrow, row.liquidatable]), [
    [address("4"), 400n, 400n, false],
    [address("5"), 401n, 400n, true],
  ]);
});

test("Morpho Scout refuses a snapshot whose canonical hash changed during the scan", async () => {
  const client = {
    readContract: async () => [address("1"), address("2"), address("3"), zeroAddress, 1n],
    getLogs: async () => [],
    getBlock: async () => ({ ...block, hash: "different" }),
  };
  await assert.rejects(scanMorphoMarket({ client, morpho: address("a"), marketId, fromBlock: 1n, block }),
    /Morpho snapshot changed during scan/);
});
