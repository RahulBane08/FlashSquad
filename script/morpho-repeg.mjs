// Re-pegs the Morpho sale pool toward the alternative pool. Every Morpho liquidation sells seized collateral into the
// sale pool, so collateral there drifts cheaper than in the alternative pool round after round. Above --cap-bps the
// script buys collateral in the sale pool until the gap is --target-gap-bps: a gap remains, so the Sniper's arbitrage
// leg still has an edge to find. The swap's price limit is the target itself, so it stops there and never overshoots.
// A negative target (the demo cycle's liquidation-only rounds) lifts the sale pool above the alternative pool.
// Dry run by default; --send writes. Exit code 1 when a re-peg ran but did not reach the target.
// Usage: node script/morpho-repeg.mjs [--cap-bps=3000] [--target-gap-bps=1000] [--send]
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, encodeAbiParameters, erc20Abi, formatEther, getAddress, http, keccak256, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { repegSwap } from "./aave-edge.mjs";
import { cappedTransport } from "./fee-cap.mjs";
import { poolGapBps, sqrtForGap } from "./morpho-edge.mjs";

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const send = process.argv.includes("--send");
const capBps = BigInt(arg("cap-bps", "3000"));
const targetGapBps = BigInt(arg("target-gap-bps", "1000"));
assert.ok(targetGapBps > -10_000n && targetGapBps < capBps && capBps < 10_000n, "Need -10000 < --target-gap-bps < --cap-bps < 10000");
const home = process.env.HOME;
const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`;
const stateFile = process.env.FLASHSQUAD_REPEG_STATE ?? `${home}/.flashsquad/aave-repeg-state.json`;
const config = JSON.parse(readFileSync(new URL("../demo/morpho-worker.json", import.meta.url), "utf8"));
const { salePool, alternativePool } = config.quotePolicy;
const executor = getAddress(config.quotePolicy.executor);
const loanToken = getAddress(salePool.currency1);
assert.equal(getAddress(alternativePool.currency0), getAddress(salePool.currency0), "Both pools must price the same collateral");
assert.equal(getAddress(alternativePool.currency1), loanToken, "Both pools must price it in the same loan token");
const maxFeePerGas = BigInt(process.env.FLASHSQUAD_REPEG_MAX_FEE_WEI ?? 50_000_000n); // 0.05 gwei; a fork rehearsal may raise it

const transport = cappedTransport(http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000 }), maxFeePerGas);
const client = createPublicClient({ chain: baseSepolia, transport });
const manager = await client.readContract({ address: executor, abi: parseAbi(["function manager() view returns (address)"]), functionName: "manager" });
const extsload = parseAbi(["function extsload(bytes32) view returns (bytes32)"]);
const readPool = async (pool) => {
  const id = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
    [pool.currency0, pool.currency1, pool.fee, pool.tickSpacing, pool.hooks]));
  const base = BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, 6n])));
  const slot = (offset) => client.readContract({ address: manager, abi: extsload, functionName: "extsload",
    args: [`0x${(base + offset).toString(16).padStart(64, "0")}`] });
  const [slot0, liquidity] = await Promise.all([slot(0n), slot(3n)]);
  return { sqrt: BigInt(slot0) & ((1n << 160n) - 1n), liquidity: BigInt(liquidity) & ((1n << 128n) - 1n) };
};

const [sale, alternative] = await Promise.all([readPool(salePool), readPool(alternativePool)]);
assert.ok(sale.sqrt > 0n && alternative.sqrt > 0n, "Both pools must be initialized");
const gapBps = poolGapBps({ saleSqrtPriceX96: sale.sqrt, alternativeSqrtPriceX96: alternative.sqrt });
const target = sqrtForGap({ alternativeSqrtPriceX96: alternative.sqrt, targetGapBps });
// Only a gap above the cap triggers a re-peg; a negative gap (sale pool above the alternative) never does.
const swap = gapBps > capBps ? repegSwap({ currentSqrtPriceX96: sale.sqrt, targetSqrtPriceX96: target }) : null;
// Above the cap the sale pool is below the target, so the swap buys collateral (currency0) with the loan token.
if (swap) assert.equal(swap.zeroForOne, false, "A gap above the cap must re-peg by buying collateral");
// Loan-token input to reach the target at the current active liquidity, doubled plus a 1-token floor: liquidity can
// change at a tick boundary. The price limit stops the swap at the target, and unused exact input stays with the sender.
const needed = swap ? sale.liquidity * (target - sale.sqrt) / (1n << 96n) * 2n + 10n ** 18n : 0n;
const report = { mode: send ? "sent" : "dry-run", gapBps: String(gapBps), capBps: String(capBps), targetGapBps: String(targetGapBps),
  action: swap ? "repeg" : "none", input: swap ? formatEther(needed) : null };

if (send && swap) {
  const owner = createWalletClient({ account: privateKeyToAccount(JSON.parse(readFileSync(keyFile, "utf8")).owner), chain: baseSepolia, transport });
  const routerArtifact = JSON.parse(readFileSync(new URL("../out/PoolSwapTest.sol/PoolSwapTest.json", import.meta.url), "utf8"));
  const tx = async (request) => {
    const hash = request.bytecode ? await owner.deployContract(request) : await owner.writeContract(request);
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    assert.equal(receipt.status, "success", hash);
    return receipt;
  };
  // One swap router per PoolManager, shared with aave-repeg; a router bound to another manager would swap in the wrong pool.
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  state.routers ??= {};
  if (state.router && !Object.keys(state.routers).length) state.routers[manager.toLowerCase()] = state.router;
  let router = state.routers[manager.toLowerCase()];
  if (!router || !(await client.getCode({ address: router }))) {
    router = (await tx({ abi: routerArtifact.abi, bytecode: routerArtifact.bytecode.object, args: [manager] })).contractAddress;
    state.routers[manager.toLowerCase()] = router;
    writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  }
  assert.equal(getAddress(await client.readContract({ address: router, abi: parseAbi(["function manager() view returns (address)"]), functionName: "manager" })),
    getAddress(manager), "Swap router is bound to another PoolManager");
  const held = await client.readContract({ address: loanToken, abi: erc20Abi, functionName: "balanceOf", args: [owner.account.address] });
  assert.ok(held >= needed, `Owner holds ${formatEther(held)} of the loan token, the re-peg needs ${formatEther(needed)}`);
  const allowance = await client.readContract({ address: loanToken, abi: erc20Abi, functionName: "allowance", args: [owner.account.address, router] });
  if (allowance < needed) await tx({ address: loanToken, abi: erc20Abi, functionName: "approve", args: [router, needed] });
  const receipt = await tx({ address: router, abi: routerArtifact.abi, functionName: "swap", args: [salePool,
    { zeroForOne: false, amountSpecified: -needed, sqrtPriceLimitX96: swap.sqrtPriceLimitX96 }, { takeClaims: false, settleUsingBurn: false }, "0x"] });
  const after = await readPool(salePool);
  const gapAfter = poolGapBps({ saleSqrtPriceX96: after.sqrt, alternativeSqrtPriceX96: alternative.sqrt });
  Object.assign(report, { hash: receipt.transactionHash, gapAfterBps: String(gapAfter), pegged: gapAfter <= targetGapBps });
}
console.log(JSON.stringify(report));
// A swap that ran out of input before the target is a failure to rerun, not a success.
if (report.pegged === false) process.exit(1);
