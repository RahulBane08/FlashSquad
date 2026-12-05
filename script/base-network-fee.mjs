import assert from "node:assert/strict";
import { parseAbi } from "viem";

const gasPriceOracle = "0x420000000000000000000000000000000000000f";
const abi = parseAbi(["function getOperatorFee(uint256 gasUsed) view returns (uint256)"]);

export async function baseNetworkFee(client, receipt) {
  assert.ok(receipt.l1Fee != null, `Missing Base posting fee for ${receipt.transactionHash}`);
  const executionWei = receipt.gasUsed * receipt.effectiveGasPrice;
  const l1DataWei = receipt.l1Fee;
  const operatorWei = await client.readContract({
    address: gasPriceOracle, abi, blockNumber: receipt.blockNumber, functionName: "getOperatorFee", args: [receipt.gasUsed],
  });
  return { executionWei, l1DataWei, operatorWei, totalWei: executionWei + l1DataWei + operatorWei };
}
