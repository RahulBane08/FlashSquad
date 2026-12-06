// One demo round on Base Sepolia Aave: borrower A reopens at maximum LTV, then withdraws collateral until its health
// factor sits just above 1 (default 1.002). The next small ETH tick down makes it liquidatable, and the running worker
// takes it. Dry run by default; --send writes. Each step is chosen from chain state (nextPhase), so a rerun after
// any interruption resumes at the right step, and a parked position is left alone until it is liquidated.
// Usage: node script/aave-demo-round.mjs [--collateral=0.01] [--target-hf=10020] [--send]
// FLASHSQUAD_ROUND_MAX_FEE_WEI raises the gas-price cap for a fork's default fees.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, erc20Abi, formatEther, getAddress, http, parseAbi, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "./fee-cap.mjs";
import { borrowUnits, edgeWithdrawWei, healthFactorBps, nextPhase } from "./aave-edge.mjs";

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const send = process.argv.includes("--send");
const collateral = parseEther(arg("collateral", "0.01"));
const targetHfBps = BigInt(arg("target-hf", "10020"));
// Checked before any transaction, so a bad argument never leaves a half-opened position behind.
// Below ~0.005 WETH, what a liquidation leaves behind (~13% of it) could pass for a supplied round in nextPhase.
assert.ok(collateral >= parseEther("0.005"), "--collateral must be at least 0.005");
assert.ok(targetHfBps > 10_000n && targetHfBps < 10_150n, "--target-hf must be above 10000 (Aave rejects HF <= 1) and below 10150");
const home = process.env.HOME;
const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`;
const borrowerFile = process.env.FLASHSQUAD_AAVE_BORROWERS ?? `${home}/.flashsquad/aave-borrowers.json`;
const aavePool = getAddress("0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27");
const oracle = getAddress("0x943b0dE18d4abf4eF02A85912F8fc07684C141dF");
const usdc = getAddress("0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f");
const weth = getAddress("0x4200000000000000000000000000000000000006");
const maxFeePerGas = BigInt(process.env.FLASHSQUAD_ROUND_MAX_FEE_WEI ?? 50_000_000n); // 0.05 gwei; a fork rehearsal may raise it
const borrowerGasFloor = parseEther("0.0001");
const borrowerGasTopup = parseEther("0.0002");

// Nothing above the cap is broadcast, whoever set the fee (viem, the node, or a Bloxchain SDK call).
const transport = cappedTransport(http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000 }), maxFeePerGas);
const client = createPublicClient({ chain: baseSepolia, transport });
const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport });
const owner = wallet(JSON.parse(readFileSync(keyFile, "utf8")).owner);
const borrower = wallet(JSON.parse(readFileSync(borrowerFile, "utf8")).A);
const user = borrower.account.address;

const aaveAbi = parseAbi([
  "function supply(address asset,uint256 amount,address onBehalfOf,uint16 referralCode)",
  "function borrow(address asset,uint256 amount,uint256 interestRateMode,uint16 referralCode,address onBehalfOf)",
  "function withdraw(address asset,uint256 amount,address to) returns (uint256)",
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase,uint256 totalDebtBase,uint256 availableBorrowsBase,uint256 currentLiquidationThreshold,uint256 ltv,uint256 healthFactor)",
]);
const oracleAbi = parseAbi(["function getAssetPrice(address) view returns (uint256)"]);
const wethAbi = parseAbi(["function deposit() payable"]);
const price = (asset) => client.readContract({ address: oracle, abi: oracleAbi, functionName: "getAssetPrice", args: [asset] });
const wethOf = (address) => client.readContract({ address: weth, abi: erc20Abi, functionName: "balanceOf", args: [address] });

async function read() {
  const [[collateralBase, debtBase, availableBorrowsBase, thresholdBps, , healthFactor], wethUsd, walletWei] = await Promise.all([
    client.readContract({ address: aavePool, abi: aaveAbi, functionName: "getUserAccountData", args: [user] }),
    price(weth), wethOf(user)]);
  const position = { collateralBase, debtBase, availableBorrowsBase, thresholdBps, healthFactor, wethUsd, walletWei };
  const withdrawWei = debtBase > 0n ? edgeWithdrawWei({ collateralBase, debtBase, thresholdBps, targetHfBps, collateralPriceBase: wethUsd }) : 0n;
  const phase = nextPhase({ walletWei, collateralWei: collateral, collateralBase, roundCollateralBase: collateral * wethUsd / 10n ** 18n,
    debtBase, withdrawWei });
  return { ...position, withdrawWei, phase };
}

// The fee that passed the cap is the fee the transaction is signed with.
async function tx(walletClient, request) {
  const fees = await client.estimateFeesPerGas();
  assert.ok(fees.maxFeePerGas <= maxFeePerGas, `Gas price ${fees.maxFeePerGas} wei is above the ${maxFeePerGas} cap`);
  const pinned = { ...request, type: "eip1559", maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
  // Aave's borrow ran out of gas at the plain estimate on a fork rehearsal (63/64 forwarding), so add 30% headroom.
  const estimate = request.abi ? await client.estimateContractGas({ ...pinned, account: walletClient.account })
    : await client.estimateGas({ ...pinned, account: walletClient.account });
  pinned.gas = estimate * 13n / 10n;
  const hash = request.abi ? await walletClient.writeContract(pinned) : await walletClient.sendTransaction(pinned);
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  assert.equal(receipt.status, "success", hash);
  return receipt.transactionHash;
}

const steps = {
  async fund() {
    const hashes = [];
    const held = await wethOf(owner.account.address);
    if (held < collateral) hashes.push(await tx(owner, { address: weth, abi: wethAbi, functionName: "deposit", value: collateral - held }));
    hashes.push(await tx(owner, { address: weth, abi: erc20Abi, functionName: "transfer", args: [user, collateral] }));
    return hashes;
  },
  async supply() {
    await tx(borrower, { address: weth, abi: erc20Abi, functionName: "approve", args: [aavePool, collateral] });
    return tx(borrower, { address: aavePool, abi: aaveAbi, functionName: "supply", args: [weth, collateral, user, 0] });
  },
  async borrow({ availableBorrowsBase }) {
    const amount = borrowUnits({ availableBorrowsBase, debtPriceBase: await price(usdc), debtDecimals: 6 });
    return { amount: String(amount), hash: await tx(borrower, { address: aavePool, abi: aaveAbi, functionName: "borrow", args: [usdc, amount, 2n, 0, user] }) };
  },
  // Sized from a fresh read. If the feed ticks down before it lands, Aave rejects it, and a rerun sizes it again.
  async withdraw({ withdrawWei }) {
    return { amount: String(withdrawWei), hash: await tx(borrower, { address: aavePool, abi: aaveAbi, functionName: "withdraw", args: [weth, withdrawWei, user] }) };
  },
};

// A transaction still pending from an interrupted run would not show in chain state yet: wait for it instead of repeating it.
for (const address of [owner.account.address, user]) {
  const [pending, latest] = await Promise.all(["pending", "latest"].map((blockTag) => client.getTransactionCount({ address, blockTag })));
  assert.equal(pending, latest, `${address} has a pending transaction: rerun once it lands`);
}

let state = await read();
const start = state.phase;
const sent = [];
while (send && state.phase !== "parked") {
  // Every borrower step needs gas, including a rerun that resumes past fund.
  if (await client.getBalance({ address: user }) < borrowerGasFloor) console.log(`gas: ${await tx(owner, { to: user, value: borrowerGasTopup })}`);
  const result = await steps[state.phase](state);
  console.log(`${state.phase}: ${JSON.stringify(result)}`);
  sent.push(state.phase);
  // One round per run: if the worker liquidates the position right after the withdrawal, do not open the next one.
  if (state.phase === "withdraw") { state = await read(); break; }
  const next = await read();
  // Every step must move the round on; otherwise stop rather than send the same step twice.
  assert.notEqual(next.phase, state.phase, `${state.phase} did not move the round on`);
  state = next;
}

const hfBps = state.debtBase > 0n ? healthFactorBps(state) : null;
console.log(JSON.stringify({
  mode: send ? "sent" : "dry-run", borrower: user, collateralWeth: formatEther(collateral), targetHfBps: String(targetHfBps),
  phaseAtStart: start, sent, phase: state.phase, healthFactor: String(state.healthFactor), ethUsd: String(state.wethUsd),
  // The ETH drop that makes the position liquidatable: 1 - 1/HF.
  dropToLiquidatePct: hfBps === null ? null : (100 - 1e6 / Number(hfBps)).toFixed(3),
}, null, 2));
