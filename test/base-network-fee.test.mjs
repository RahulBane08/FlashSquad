import assert from "node:assert/strict";
import test from "node:test";
import { baseNetworkFee } from "../script/base-network-fee.mjs";

test("Base network fees reconcile execution, posting, and operator costs at the receipt block", async () => {
  const client = { readContract: async ({ blockNumber, functionName, args }) => {
    assert.equal(blockNumber, 123n);
    assert.equal(functionName, "getOperatorFee");
    assert.deepEqual(args, [100n]);
    return 37n;
  } };
  const fees = await baseNetworkFee(client, { blockNumber: 123n, gasUsed: 100n, effectiveGasPrice: 7n, l1Fee: 83n });
  assert.deepEqual(fees, { executionWei: 700n, l1DataWei: 83n, operatorWei: 37n, totalWei: 820n });
});

test("a missing Base posting fee cannot be booked as zero", async () => {
  const client = { readContract: async () => assert.fail("Missing receipt data should fail first") };
  await assert.rejects(baseNetworkFee(client, { transactionHash: "sample" }), /Missing Base posting fee for sample/);
});
