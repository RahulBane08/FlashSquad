// Self-funding gas: the treasury turns the USDC it earned (its share of every Aave liquidation, plus the agents'
// inference payments) into ETH, so the existing gas top-ups (demo/aave-worker.json "funding") spend ETH the squad
// earned. Once the treasury holds at least 0.05 USDC it swaps all of it for WETH in our Uniswap v4 sale pool, never
// paying more than 3% above the Chainlink price, pool fee included (the swap's price limit), then unwraps all its WETH.
// The worker's gas top-ups send from the same treasury key. They fire only when an agent drops below its low balance
// and the treasury holds more than its reserve, so refuel runs only when no such top-up is near: none can start while
// refuel sends. Refuel also keeps Risk's gas (for its inference payments) topped up, off the liquidation path.
// Runs outside the liquidation path, every 30 minutes under the cloud supervisor. Dry run by default; --send swaps.
import { isqrt, oracleSqrtPriceX96 } from "./aave-edge.mjs";

export const minimumRefuel = 50_000n; // 0.05 USDC
export const maxPremiumBps = 300n; // pay at most 3% above the oracle price

// The swap's price limit: the oracle price raised by the premium (buying WETH with USDC moves the price up).
// Price is a square in sqrtPriceX96, so the limit is the oracle sqrt times sqrt(1 + premium).
// The pool fee (hundredths of a basis point) comes out of the premium, plus one basis point because the fee is taken
// from the input (it costs fee / (1 - fee)), so price plus fee stays within the premium.
export function refuelPriceLimit({ wethUsd, usdcUsd, premiumBps = maxPremiumBps, poolFee = 0 }) {
  const room = premiumBps - BigInt(poolFee) / 100n - (poolFee > 0 ? 1n : 0n);
  if (room <= 0n) throw new Error("The pool fee exceeds the refuel premium");
  const oracle = oracleSqrtPriceX96({ wethUsd, usdcUsd });
  return oracle * isqrt((10_000n + room) * 10n ** 20n) / 10n ** 12n;
}

// Refuel only when no worker gas top-up is near: every funded agent at least two gas margins above its low balance, or a
// treasury too close to the rule's reserve to send that top-up and its gas (then the worker cannot send it at all).
export const topupGasMargin = 10_000_000_000_000n; // 0.00001 ETH, far above one Base Sepolia transfer's gas
export function topupsQuiet(rules, balances, treasuryEth) {
  return rules.filter((rule) => rule.asset === "native" && rule.donorRole === "treasury").every((rule) => {
    const balance = balances[rule.recipientRole] ?? 0n;
    if (balance >= BigInt(rule.lowBalance) + 2n * topupGasMargin) return true;
    const need = BigInt(rule.targetBalance) - balance < BigInt(rule.maxTransfer) ? BigInt(rule.targetBalance) - balance : BigInt(rule.maxTransfer);
    return treasuryEth <= BigInt(rule.donorFloor) + need + topupGasMargin;
  });
}

// Risk's gas for paying its inference bill: refilled to the target when below the low mark, never below the reserve.
export const riskGas = Object.freeze({ low: 20_000_000_000_000n, target: 50_000_000_000_000n, reserve: 1_000_000_000_000_000n });
export function riskTopup({ riskEth, treasuryEth }) {
  if (riskEth >= riskGas.low) return 0n;
  const amount = riskGas.target - riskEth;
  return treasuryEth > riskGas.reserve + amount ? amount : 0n;
}

// The least WETH the swap may return: the oracle amount less the premium. Below it the refuel reports a failure.
export function minimumWethOut({ usdcIn, wethUsd, usdcUsd, premiumBps = maxPremiumBps }) {
  const atOracle = usdcIn * 10n ** 12n * usdcUsd / wethUsd;
  return atOracle * 10_000n / (10_000n + premiumBps);
}

async function main() {
  const assert = (await import("node:assert/strict")).default;
  const { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } = await import("node:fs");
  const { homedir } = await import("node:os");
  const { createPublicClient, createWalletClient, erc20Abi, getAddress, http, parseAbi } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { baseSepolia } = await import("viem/chains");
  const { cappedTransport } = await import("./fee-cap.mjs");
  const send = process.argv.includes("--send");
  const dir = `${homedir()}/.flashsquad`;
  const config = JSON.parse(readFileSync(new URL("../demo/aave-worker.json", import.meta.url), "utf8"));
  const pool = config.quotePolicy.salePool;
  const weth = getAddress(pool.currency0);
  const usdc = getAddress(pool.currency1);
  assert.equal(weth, getAddress("0x4200000000000000000000000000000000000006"), "Sale pool currency0 must be WETH");
  const keys = JSON.parse(readFileSync(process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${dir}/sepolia-keys.json`, "utf8"));
  const transport = cappedTransport(http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000, retryCount: 2 }),
    BigInt(config.submission.maxFeePerGasWei));
  const client = createPublicClient({ chain: baseSepolia, transport });
  const treasury = createWalletClient({ account: privateKeyToAccount(keys.treasury), chain: baseSepolia, transport });
  const address = treasury.account.address;
  const oracle = getAddress("0x943b0dE18d4abf4eF02A85912F8fc07684C141dF");
  const oracleAbi = parseAbi(["function getAssetPrice(address) view returns (uint256)"]);
  const wethAbi = parseAbi(["function withdraw(uint256)", "function balanceOf(address) view returns (uint256)"]);
  const routerAbi = JSON.parse(readFileSync(new URL("../out/PoolSwapTest.sol/PoolSwapTest.json", import.meta.url), "utf8")).abi;
  const manager = await client.readContract({ address: getAddress(config.quotePolicy.executor), abi: parseAbi(["function manager() view returns (address)"]), functionName: "manager" });
  // The swap router deployed by the re-peg script for this PoolManager (state file, else the cloud seed).
  const stateFile = `${dir}/aave-repeg-state.json`;
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : JSON.parse(readFileSync(new URL("../deploy/seed/aave-repeg-state.json", import.meta.url), "utf8"));
  const router = state.routers?.[manager.toLowerCase()] ?? state.router;
  assert.ok(router, "No swap router recorded for this PoolManager");
  assert.equal(getAddress(await client.readContract({ address: router, abi: parseAbi(["function manager() view returns (address)"]), functionName: "manager" })), getAddress(manager),
    "Swap router is bound to another PoolManager");

  const [usdcIn, ethBefore, wethHeld] = await Promise.all([
    client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
    client.getBalance({ address }),
    client.readContract({ address: weth, abi: wethAbi, functionName: "balanceOf", args: [address] }),
  ]);
  const report = { mode: send ? "sent" : "dry-run", treasury: address, usdc: Number(usdcIn) / 1e6, eth: Number(ethBefore) / 1e18 };
  const rules = config.funding ?? [];
  const recipients = Object.fromEntries(rules.map((rule) => [rule.recipientRole, privateKeyToAccount(keys[rule.recipientRole]).address]));
  const balances = Object.fromEntries(await Promise.all(Object.entries(recipients).map(async ([role, who]) => [role, await client.getBalance({ address: who })])));
  // A top-up near but not yet due could hold refuel back for as long as balances sit still: wait at most four runs (2 h).
  const waitFile = `${dir}/refuel-waits.json`;
  let waits = 0;
  try { waits = Number(JSON.parse(readFileSync(waitFile, "utf8")).waits) || 0; } catch {} // missing or damaged: start at 0
  const quiet = topupsQuiet(rules, balances, ethBefore);
  if (send) { writeFileSync(`${waitFile}.tmp`, JSON.stringify({ waits: quiet ? 0 : waits + 1 })); renameSync(`${waitFile}.tmp`, waitFile); }
  if (!quiet && waits < 4) { console.log(JSON.stringify({ event: "REFUEL", ...report, status: "TOPUP_DUE" })); return; }
  const riskAddress = privateKeyToAccount(keys.risk).address;
  const riskEth = await client.getBalance({ address: riskAddress });
  const refuel = usdcIn >= minimumRefuel || wethHeld > 0n;
  const [wethUsd, usdcUsd] = await Promise.all([weth, usdc].map((asset) => client.readContract({ address: oracle, abi: oracleAbi, functionName: "getAssetPrice", args: [asset] })));
  const limit = refuelPriceLimit({ wethUsd, usdcUsd, poolFee: pool.fee });
  const floor = minimumWethOut({ usdcIn, wethUsd, usdcUsd });
  Object.assign(report, { minimumEth: Number(floor) / 1e18, riskEth: Number(riskEth) / 1e18 });
  if (!send) {
    console.log(JSON.stringify({ event: "REFUEL", ...report, status: refuel ? "WOULD_SWAP" : "BELOW_MINIMUM",
      riskTopup: Number(riskTopup({ riskEth, treasuryEth: ethBefore })) / 1e18 }));
    return;
  }

  // The treasury key also pays gas top-ups from the Aave worker: wait out any transaction of its in flight.
  const idle = async () => {
    const [pending, latest] = await Promise.all(["pending", "latest"].map((blockTag) => client.getTransactionCount({ address, blockTag })));
    assert.equal(pending, latest, "The treasury has a transaction in flight; refuel retries next run");
  };
  const confirm = async (hash) => {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    assert.equal(receipt.status, "success", hash);
    return hash;
  };
  const tx = async (request) => { await idle(); return confirm(await treasury.writeContract(request)); };
  if (refuel) {
    // Below the minimum, only WETH left by an interrupted run is unwrapped.
    let approve = null;
    let swap = null;
    if (usdcIn >= minimumRefuel) {
      approve = await tx({ address: usdc, abi: erc20Abi, functionName: "approve", args: [router, usdcIn] });
      swap = await tx({ address: router, abi: routerAbi, functionName: "swap", args: [pool,
        { zeroForOne: false, amountSpecified: -usdcIn, sqrtPriceLimitX96: limit }, { takeClaims: false, settleUsingBurn: false }, "0x"] });
    }
    const wethAll = await client.readContract({ address: weth, abi: wethAbi, functionName: "balanceOf", args: [address] });
    const wethOut = wethAll - wethHeld;
    assert.ok(wethAll > 0n, `Swap ${swap} returned no WETH`);
    const unwrap = await tx({ address: weth, abi: wethAbi, functionName: "withdraw", args: [wethAll] });
    const usdcLeft = await client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [address] });
    const line = { ts: new Date().toISOString(), usdcIn: String(usdcIn - usdcLeft), ethOut: String(wethOut), approve, swap, unwrap,
      belowFloor: wethOut < floor };
    appendFileSync(process.env.FLASHSQUAD_REFUEL_LEDGER ?? `${dir}/refuel-ledger.ndjson`, `${JSON.stringify(line)}\n`);
    console.log(JSON.stringify({ event: "REFUELED", ...report, usdcSpent: Number(usdcIn - usdcLeft) / 1e6, ethOut: Number(wethOut) / 1e18, swap, unwrap }));
  } else console.log(JSON.stringify({ event: "REFUEL", ...report, status: "BELOW_MINIMUM" }));
  const amount = riskTopup({ riskEth, treasuryEth: await client.getBalance({ address }) });
  if (amount > 0n) {
    await idle();
    const hash = await confirm(await treasury.sendTransaction({ to: riskAddress, value: amount }));
    console.log(JSON.stringify({ event: "RISK_GAS_TOPUP", eth: Number(amount) / 1e18, tx: hash }));
  }
}

// A failed run is logged and exits cleanly, so the supervisor waits the full interval (no fast restart loop).
if (import.meta.url === `file://${process.argv[1]}`) {
  try { await main(); } catch (error) {
    console.log(JSON.stringify({ event: "REFUEL_FAILED", error: (error?.shortMessage ?? error?.message ?? String(error)).split("\n")[0] }));
  }
}
