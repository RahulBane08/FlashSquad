// Re-pegs the Aave sale pool (WETH/USDC, fee 500) to the Aave oracle. Each liquidation sells seized WETH into this
// pool and nobody else trades it, so its price drifts below the oracle and the next liquidation's sale loses the bonus.
// The swap's price limit is the oracle price itself, so it stops there and never overshoots.
// Dry run by default; --send writes. The swap router is deployed once and remembered in ~/.flashsquad/.
// Usage: node script/aave-repeg.mjs [--send]
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, encodeAbiParameters, erc20Abi, getAddress, http, keccak256, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { oracleSqrtPriceX96, repegSwap } from "./aave-edge.mjs";
import { cappedTransport } from "./fee-cap.mjs";

const send = process.argv.includes("--send");
const home = process.env.HOME;
const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`;
const stateFile = process.env.FLASHSQUAD_REPEG_STATE ?? `${home}/.flashsquad/aave-repeg-state.json`;
const config = JSON.parse(readFileSync(new URL("../demo/aave-worker.json", import.meta.url), "utf8"));
const salePool = config.quotePolicy.salePool;
const executor = getAddress(config.quotePolicy.executor);
const oracle = getAddress("0x943b0dE18d4abf4eF02A85912F8fc07684C141dF");
const faucet = getAddress("0xD9145b5F45Ad4519c7ACcD6E0A4A82e83bB8A6Dc");
const weth = getAddress(salePool.currency0);
const usdc = getAddress(salePool.currency1);
assert.equal(weth, getAddress("0x4200000000000000000000000000000000000006"), "Sale pool currency0 must be WETH");
const maxFeePerGas = BigInt(process.env.FLASHSQUAD_REPEG_MAX_FEE_WEI ?? 50_000_000n); // 0.05 gwei; a fork rehearsal may raise it

const transport = cappedTransport(http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000 }), maxFeePerGas);
const client = createPublicClient({ chain: baseSepolia, transport });
const owner = createWalletClient({ account: privateKeyToAccount(JSON.parse(readFileSync(keyFile, "utf8")).owner), chain: baseSepolia, transport });
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const router = JSON.parse(readFileSync(new URL("../out/PoolSwapTest.sol/PoolSwapTest.json", import.meta.url), "utf8"));
const manager = await client.readContract({ address: executor, abi: parseAbi(["function manager() view returns (address)"]), functionName: "manager" });

const oracleAbi = parseAbi(["function getAssetPrice(address) view returns (uint256)"]);
const extsload = parseAbi(["function extsload(bytes32) view returns (bytes32)"]);
const poolId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
  [salePool.currency0, salePool.currency1, salePool.fee, salePool.tickSpacing, salePool.hooks]));
const stateSlot = BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, 6n])));
const slot = (offset) => client.readContract({ address: manager, abi: extsload, functionName: "extsload", args: [`0x${(stateSlot + offset).toString(16).padStart(64, "0")}`] });
const readPool = async () => {
  const [slot0, liquidity] = await Promise.all([slot(0n), slot(3n)]);
  return { sqrt: BigInt(slot0) & ((1n << 160n) - 1n), liquidity: BigInt(liquidity) & ((1n << 128n) - 1n) };
};
const priceOf = (sqrt) => (Number(sqrt) / 2 ** 96) ** 2 * 1e12;

const [wethUsd, usdcUsd] = await Promise.all([weth, usdc].map((asset) => client.readContract({ address: oracle, abi: oracleAbi, functionName: "getAssetPrice", args: [asset] })));
const target = oracleSqrtPriceX96({ wethUsd, usdcUsd });
const before = await readPool();
const swap = repegSwap({ currentSqrtPriceX96: before.sqrt, targetSqrtPriceX96: target });
// Input to reach the target at the current active liquidity, doubled plus a 1 USDC floor: liquidity can change at a
// tick boundary, or be zero outside the LP range. The price limit stops the swap at the target, and exact-input
// swaps leave any unused input with the sender, so overfunding costs nothing.
const needed = swap && (swap.zeroForOne
  ? before.liquidity * (1n << 96n) * (before.sqrt - target) / before.sqrt / target
  : before.liquidity * (target - before.sqrt) / (1n << 96n)) * 2n + 1_000_000n;
const report = { mode: send ? "sent" : "dry-run", pool: priceOf(before.sqrt).toFixed(2), oracle: (Number(wethUsd) / Number(usdcUsd)).toFixed(2),
  gapBps: Math.round((priceOf(before.sqrt) / (Number(wethUsd) / Number(usdcUsd)) - 1) * 10_000),
  swap: swap ? { side: swap.zeroForOne ? "sell WETH" : "buy WETH with USDC", input: String(needed) } : null };

// Above the oracle is left alone on purpose (the liquidation's own WETH sale lowers it): a no-op, not a failure.
if (swap?.zeroForOne) {
  console.log(JSON.stringify({ ...report, action: "none", reason: "pool above the oracle; the liquidation sale lowers it" }, null, 2));
  process.exit(0);
}

if (send && swap) {
  assert.ok(!swap.zeroForOne, "Pool is above the oracle: selling WETH is not automated, the liquidation sale itself lowers it");
  const tx = async (request) => {
    const hash = request.bytecode ? await owner.deployContract(request) : await owner.writeContract(request);
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    assert.equal(receipt.status, "success", hash);
    return receipt;
  };
  // One router per PoolManager: a router bound to another manager would swap in the wrong pool.
  state.routers ??= {};
  // Earlier runs saved one router as state.router; the manager check below still guards it.
  if (state.router && !Object.keys(state.routers).length) state.routers[manager.toLowerCase()] = state.router;
  let swapRouter = state.routers[manager.toLowerCase()];
  if (!swapRouter || !(await client.getCode({ address: swapRouter }))) {
    swapRouter = (await tx({ abi: router.abi, bytecode: router.bytecode.object, args: [manager] })).contractAddress;
    state.routers[manager.toLowerCase()] = swapRouter;
    writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  }
  assert.equal(getAddress(await client.readContract({ address: swapRouter, abi: parseAbi(["function manager() view returns (address)"]), functionName: "manager" })),
    getAddress(manager), "Swap router is bound to another PoolManager");
  // USDC sources, cheapest first: borrower A keeps the USDC it borrows each round (it is liquidated, never repaid),
  // then the faucet, which has a mint timelock. With the faucet locked, the swap runs on what is held and the
  // pegged check below says whether that was enough.
  const usdcOf = (address) => client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [address] });
  let held = await usdcOf(owner.account.address);
  if (held < needed) {
    const borrower = createWalletClient({ account: privateKeyToAccount(JSON.parse(readFileSync(process.env.FLASHSQUAD_AAVE_BORROWERS ?? `${home}/.flashsquad/aave-borrowers.json`, "utf8")).A),
      chain: baseSepolia, transport });
    const spare = await usdcOf(borrower.account.address);
    const take = spare < needed - held ? spare : needed - held;
    if (take > 0n) {
      const hash = await borrower.writeContract({ address: usdc, abi: erc20Abi, functionName: "transfer", args: [owner.account.address, take] });
      assert.equal((await client.waitForTransactionReceipt({ hash, timeout: 180_000 })).status, "success", hash);
      held += take;
    }
  }
  if (held < needed) {
    try {
      await tx({ address: faucet, abi: parseAbi(["function mint(address token,address to,uint256 amount) returns (uint256)"]),
        functionName: "mint", args: [usdc, owner.account.address, needed - held] });
      held = needed;
    } catch (error) {
      assert.ok(held > 0n, `No USDC to re-peg with and the faucet refused: ${error.shortMessage ?? error.message}`);
      report.faucet = `refused (${error.shortMessage ?? error.message}); swapping the ${held} held`;
    }
  }
  const budget = held < needed ? held : needed;
  await tx({ address: usdc, abi: erc20Abi, functionName: "approve", args: [swapRouter, budget] });
  const receipt = await tx({ address: swapRouter, abi: router.abi, functionName: "swap", args: [salePool,
    { zeroForOne: false, amountSpecified: -budget, sqrtPriceLimitX96: swap.sqrtPriceLimitX96 }, { takeClaims: false, settleUsingBurn: false }, "0x"] });
  const after = await readPool();
  Object.assign(report, { hash: receipt.transactionHash, poolAfter: priceOf(after.sqrt).toFixed(2), router: swapRouter,
    pegged: after.sqrt === target, activeLiquidity: String(after.liquidity) });
}
console.log(JSON.stringify(report, null, 2));
// A swap that ran out of input before the oracle price is a failure to rerun, not a success.
if (report.pegged === false) process.exit(1);
