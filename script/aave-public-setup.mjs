// Seeds a public Aave liquidation on Base Sepolia against the live modular executor.
// Two strategies (USDC debt / WETH collateral, and the reverse), two v4 pools, and two borrowers opened at maximum LTV,
// so a real ETH move in either direction makes one position eligible. Dry run by default; --send writes.
// Progress is saved after each step, so a rerun resumes instead of repeating transactions.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { GuardController } from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, getAddress, http, keccak256, parseAbi, parseEther, stringToHex, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "./fee-cap.mjs";
import { signModularAction } from "./modular-governance.mjs";
import { modularAbi } from "./modular-scout.mjs";

const send = process.argv.includes("--send");
const home = process.env.HOME;
const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`;
const stateFile = `${home}/.flashsquad/aave-setup-state.json`;
const borrowerFile = `${home}/.flashsquad/aave-borrowers.json`;
// The executor the Aave worker runs on, so a fresh setup lands where the worker looks.
const executor = getAddress(JSON.parse(readFileSync(new URL("../demo/aave-worker.json", import.meta.url), "utf8")).quotePolicy.executor);
const aavePool = getAddress("0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27");
const oracle = getAddress("0x943b0dE18d4abf4eF02A85912F8fc07684C141dF");
const faucet = getAddress("0xD9145b5F45Ad4519c7ACcD6E0A4A82e83bB8A6Dc");
const usdc = getAddress("0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f");
const weth = getAddress("0x4200000000000000000000000000000000000006");
const maxFeePerGas = 50_000_000n; // 0.05 gwei
const split = { lpBps: 8000, agentsBps: 1500, treasuryBps: 500 };
const amounts = {
  saleWeth: parseEther("0.04"), altWeth: parseEther("0.003"),
  collateralA: parseEther("0.015"), collateralB: 25_000_000n, borrowerGas: parseEther("0.0002"),
};

// Nothing above the cap is broadcast, whoever set the fee (viem, the node, or a Bloxchain SDK call).
const transport = cappedTransport(http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000 }), maxFeePerGas);
const client = createPublicClient({ chain: baseSepolia, transport });
const keys = JSON.parse(readFileSync(keyFile, "utf8"));
const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport });
const owner = wallet(keys.owner);
const setup = wallet(keys.setup);
const recovery = wallet(keys.recovery);
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
const artifact = (name) => JSON.parse(readFileSync(new URL(`../out/${name}.sol/${name}.json`, import.meta.url), "utf8"));

const wethAbi = parseAbi(["function deposit() payable"]);
const faucetAbi = parseAbi(["function mint(address token,address to,uint256 amount) returns (uint256)"]);
const oracleAbi = parseAbi(["function getAssetPrice(address) view returns (uint256)"]);
const aaveAbi = parseAbi([
  "function supply(address asset,uint256 amount,address onBehalfOf,uint16 referralCode)",
  "function borrow(address asset,uint256 amount,uint256 interestRateMode,uint16 referralCode,address onBehalfOf)",
  "function getUserAccountData(address user) view returns (uint256,uint256,uint256 availableBorrowsBase,uint256,uint256,uint256 healthFactor)",
]);
const managerAbi = parseAbi(["function initialize((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key,uint160 sqrtPriceX96) returns (int24)"]);

const plan = [];
async function step(name, action) {
  if (state[name]) return state[name];
  plan.push(name);
  if (!send) return null;
  const fees = await client.estimateFeesPerGas();
  assert.ok(fees.maxFeePerGas <= maxFeePerGas, `Gas price ${fees.maxFeePerGas} wei is above the ${maxFeePerGas} cap`);
  const result = await action();
  state[name] = result ?? true;
  save();
  console.log(`${name}: ${JSON.stringify(state[name])}`);
  return state[name];
}
async function tx(walletClient, request) {
  const hash = request.bytecode ? await walletClient.deployContract(request) : request.to && !request.abi
    ? await walletClient.sendTransaction(request) : await walletClient.writeContract(request);
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  assert.equal(receipt.status, "success", hash);
  return receipt;
}

// Pool price follows the Aave oracle at setup time. currency0 = WETH (lower address), currency1 = USDC.
assert.ok(BigInt(weth) < BigInt(usdc));
const [wethUsd, usdcUsd] = await Promise.all([weth, usdc].map((asset) =>
  client.readContract({ address: oracle, abi: oracleAbi, functionName: "getAssetPrice", args: [asset] })));
const rawPrice = Number(wethUsd * 10n ** 6n) / Number(usdcUsd * 10n ** 18n);
const tick = Math.floor(Math.log(rawPrice) / Math.log(1.0001));
const sqrtAt = (t) => BigInt(Math.floor(Math.sqrt(1.0001 ** t) * 2 ** 96));
const sqrtPriceX96 = BigInt(Math.floor(Math.sqrt(rawPrice) * 2 ** 96));
const pools = [
  { name: "sale", fee: 500, tickSpacing: 10, width: 200, weth: amounts.saleWeth },
  { name: "alternative", fee: 2500, tickSpacing: 50, width: 600, weth: amounts.altWeth },
].map((pool) => {
  const lower = Math.floor((tick - pool.width) / pool.tickSpacing) * pool.tickSpacing;
  const upper = Math.ceil((tick + pool.width) / pool.tickSpacing) * pool.tickSpacing;
  const [sa, sb] = [sqrtAt(lower), sqrtAt(upper)];
  const liquidity = pool.weth * sqrtPriceX96 * sb / ((sb - sqrtPriceX96) << 96n);
  const usdcNeeded = liquidity * (sqrtPriceX96 - sa) / (1n << 96n);
  return { ...pool, lower, upper, liquidity, usdcNeeded,
    key: { currency0: weth, currency1: usdc, fee: pool.fee, tickSpacing: pool.tickSpacing, hooks: "0x0000000000000000000000000000000000000000" } };
});
const strategies = [
  { name: "A", id: keccak256(stringToHex("FlashSquad Aave A: USDC debt, WETH collateral")), loan: usdc, collateral: weth },
  { name: "B", id: keccak256(stringToHex("FlashSquad Aave B: WETH debt, USDC collateral")), loan: weth, collateral: usdc },
];
const usdcForPools = pools.reduce((sum, pool) => sum + pool.usdcNeeded, 0n) * 11n / 10n;
const wethTotal = pools.reduce((sum, pool) => sum + pool.weth, 0n) * 11n / 10n + amounts.collateralA;

// Borrower keys live outside the repo, owner-only.
if (!existsSync(borrowerFile) && send) {
  writeFileSync(borrowerFile, JSON.stringify({ A: generatePrivateKey(), B: generatePrivateKey() }), { mode: 0o600 });
}
const borrowerKeys = existsSync(borrowerFile) ? JSON.parse(readFileSync(borrowerFile, "utf8")) : null;
const borrowers = borrowerKeys && { A: wallet(borrowerKeys.A), B: wallet(borrowerKeys.B) };

await step("mintUsdc", async () => (await tx(owner, { address: faucet, abi: faucetAbi, functionName: "mint",
  args: [usdc, owner.account.address, usdcForPools + amounts.collateralB] })).transactionHash);
await step("wrapWeth", async () => (await tx(owner, { address: weth, abi: wethAbi, functionName: "deposit", value: wethTotal })).transactionHash);
const router = await step("deployLiquidityRouter", async () => {
  const manager = await client.readContract({ address: executor, abi: modularAbi, functionName: "manager" });
  const { abi, bytecode } = artifact("PoolModifyLiquidityTest");
  return (await tx(owner, { abi, bytecode: bytecode.object, args: [manager] })).contractAddress;
});
for (const pool of pools) {
  await step(`initialize-${pool.name}`, async () => {
    const manager = await client.readContract({ address: executor, abi: modularAbi, functionName: "manager" });
    return (await tx(owner, { address: manager, abi: managerAbi, functionName: "initialize", args: [pool.key, sqrtPriceX96] })).transactionHash;
  });
  await step(`liquidity-${pool.name}`, async () => {
    for (const [token, amount] of [[weth, pool.weth * 11n / 10n], [usdc, pool.usdcNeeded * 11n / 10n]]) {
      await tx(owner, { address: token, abi: erc20Abi, functionName: "approve", args: [router, amount] });
    }
    const { abi } = artifact("PoolModifyLiquidityTest");
    return (await tx(owner, { address: router, abi, functionName: "modifyLiquidity", args: [pool.key,
      { tickLower: pool.lower, tickUpper: pool.upper, liquidityDelta: pool.liquidity, salt: toHex(0, { size: 32 }) }, "0x"] })).transactionHash;
  });
}

// Governed configuration: Recovery signs, Setup submits through the Bloxchain account.
const governed = await client.readContract({ address: executor, abi: modularAbi, functionName: "governedAccount" });
async function configure(name, args) {
  const data = encodeFunctionData({ abi: artifact("ModularLiquidationExecutor").abi, functionName: name, args });
  const envelope = await signModularAction({ context: { client, account: governed, executor }, chain: baseSepolia,
    wallet: recovery, data, operation: name, gasLimit: 1_500_000n });
  const guard = new GuardController(client, setup, governed, baseSepolia);
  const sent = await guard.requestAndApproveExecution(envelope, { from: setup.account.address, gas: 2_300_000n });
  return (await guard.waitForTransactionAndAssertInner(sent)).transactionHash ?? sent.hash ?? true;
}
for (const strategy of strategies) {
  const adapter = await step(`adapter-${strategy.name}`, async () => {
    const { abi, bytecode } = artifact("AaveV3LiquidationAdapter");
    return (await tx(owner, { abi, bytecode: bytecode.object, args: [executor, aavePool, strategy.loan, strategy.collateral] })).contractAddress;
  });
  await step(`register-${strategy.name}`, () => configure("registerStrategy", [strategy.id, adapter, pools[0].key]));
  for (const pool of pools) await step(`permit-${strategy.name}-${pool.name}`, () => configure("setPoolPermission", [strategy.id, pool.key, true]));
  await step(`split-${strategy.name}`, () => configure("updateSplit", [strategy.id, split]));
}

// Borrowers: A supplies WETH and borrows USDC; B supplies USDC and borrows WETH. Both at 99.9% of the borrow limit.
const fromBlock = await step("borrowFromBlock", async () => String(await client.getBlockNumber()));
// Base Sepolia WETH sits at its Aave borrow cap (BorrowCapExceeded, 2026-12-05), so only A opens; strategy B stays registered.
for (const [name, collateral, amount, debt] of [["A", weth, amounts.collateralA, usdc]]) {
  await step(`fund-${name}`, async () => {
    const to = borrowers[name].account.address;
    await tx(owner, { to, value: amounts.borrowerGas });
    return (await tx(owner, { address: collateral, abi: erc20Abi, functionName: "transfer", args: [to, amount] })).transactionHash;
  });
  await step(`open-${name}`, async () => {
    const borrower = borrowers[name];
    const user = borrower.account.address;
    await tx(borrower, { address: collateral, abi: erc20Abi, functionName: "approve", args: [aavePool, amount] });
    await tx(borrower, { address: aavePool, abi: aaveAbi, functionName: "supply", args: [collateral, amount, user, 0] });
    const [, , available] = await client.readContract({ address: aavePool, abi: aaveAbi, functionName: "getUserAccountData", args: [user] });
    const price = debt === usdc ? usdcUsd : wethUsd;
    const units = debt === usdc ? 10n ** 6n : 10n ** 18n;
    const borrowAmount = available * 999n / 1000n * units / price;
    const receipt = await tx(borrower, { address: aavePool, abi: aaveAbi, functionName: "borrow", args: [debt, borrowAmount, 2n, 0, user] });
    const [, , , , , healthFactor] = await client.readContract({ address: aavePool, abi: aaveAbi, functionName: "getUserAccountData", args: [user] });
    return { borrower: user, borrowed: String(borrowAmount), healthFactor: String(healthFactor), hash: receipt.transactionHash };
  });
}

console.log(JSON.stringify({
  mode: send ? "sent" : "dry-run", wethUsd: String(wethUsd), tick, executor, governed,
  pools: pools.map(({ name, lower, upper, weth: w, usdcNeeded }) => ({ name, lower, upper, weth: String(w), usdc: String(usdcNeeded) })),
  ownerSpendsWeth: String(wethTotal), ownerMintsUsdc: String(usdcForPools + amounts.collateralB), fromBlock,
  pending: plan,
}, null, 2));
