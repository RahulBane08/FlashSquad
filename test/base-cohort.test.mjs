import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from "viem";
import { assessQuote, classifyReview, sampleReviewDelays, verifyCycle } from "../script/base-cohort.mjs";

const bot = "0x0000000000000000000000000000000000000001";
const venue = "0xf0f0f0f0fb0d738452efd03a28e8be14c76d5f73";
const weth = "0x4200000000000000000000000000000000000006";
const cbBtc = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const pool1 = "0x03bf20662f76312aec31ef28d4a024e1eca108af";
const pool2 = "0x5e3c5083f27654fac92126cb3fbd8773306cd90d";

function event(address, signature, indexed, values) {
  const abi = parseAbiItem(signature);
  return {
    address,
    topics: encodeEventTopics({ abi: [abi], args: indexed }),
    data: encodeAbiParameters(abi.inputs.filter((input) => !input.indexed), values),
  };
}

function fixture(lastInput = 300n) {
  const swap = (address, amount0, amount1) => event(address,
    "event Swap(address indexed sender,address indexed recipient,int256 amount0,int256 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick)",
    { sender: bot, recipient: bot }, [amount0, amount1, 1n, 1n, 0]);
  const elfomo = (from, to, amountIn, amountOut) => event(venue,
    "event ElfomoTrade(uint256 indexed quoteId,uint256 indexed partnerId,address executor,address receiver,address fromToken,address toToken,uint256 fromAmount,uint256 toAmount)",
    { quoteId: 1n, partnerId: 0n }, [bot, bot, from, to, amountIn, amountOut]);
  const transfer = (from, to, value) => event(weth,
    "event Transfer(address indexed from,address indexed to,uint256 value)", { from, to }, [value]);

  return {
    status: "success", to: bot,
    logs: [
      swap(pool2, 90n, -20n),
      elfomo(cbBtc, usdc, 20n, 300n),
      elfomo(usdc, weth, lastInput, 115n),
      transfer(venue, bot, 115n),
      transfer(bot, pool1, 100n),
      swap(pool1, -90n, 100n),
    ],
  };
}

test("receipt verification requires a closed, amount-matched cycle and actual WETH transfers", () => {
  assert.deepEqual(verifyCycle(fixture()), { amountIn: 100n, amountOut: 115n, gross: 15n });
  assert.equal(verifyCycle(fixture(299n)), null);
  const spoof = fixture();
  spoof.logs.splice(3, 1);
  assert.equal(verifyCycle(spoof), null);
});

test("survival requires clearing costs both before and after review", () => {
  const pass = assessQuote(100n, 120n, 5n, 3n, 4_000n);
  assert.deepEqual(pass, { gross: 20n, lpRebate: 6n, net: 6n, passes: true });
  const breakEven = assessQuote(100n, 110n, 5n, 3n, 4_000n);
  assert.equal(breakEven.net, 0n);
  assert.equal(classifyReview(pass, breakEven), "expired");
  assert.equal(classifyReview(breakEven, pass), "not-proposed");
  assert.equal(classifyReview(pass, pass), "survived");
});

test("delay samples use the same proposal and the first eligible block at each deadline", async () => {
  const timestamps = [100n, 100n, 101n, 101n, 102n, 105n, 108n];
  const sampled = await sampleReviewDelays(0n, 6n, async (block) => ({
    passes: block === 0n || block === 2n || block === 6n,
  }), async (block) => timestamps[Number(block)], [1n, 2n, 8n, 9n]);
  assert.deepEqual(sampled.reviews.map(({ delayedBlock, outcome }) => [delayedBlock, outcome]), [
    [2n, "survived"], [4n, "expired"], [6n, "survived"], [undefined, "unavailable"],
  ]);
});

test("an unprofitable starting quote uses one quote and no timestamp lookups", async () => {
  const assessed = [];
  const sample = await sampleReviewDelays(10n, 25n, async (block) => {
    assessed.push(block);
    return { passes: false };
  }, async () => assert.fail("Read a timestamp for a rejected quote"), [1n, 2n, 8n]);
  assert.deepEqual(assessed, [10n]);
  assert.deepEqual(sample.reviews, []);
});
