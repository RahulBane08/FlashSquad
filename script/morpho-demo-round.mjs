// One Morpho demo round on Base Sepolia, on cue: our oracle is set to the sale pool's price, the owner supplies demo
// cbBTC and borrows demo USDC at 99% of the 80% LLTV, then the oracle drops (default 5%) so the position is
// liquidatable and the running Morpho worker (demo/morpho-worker.json) settles it.
// Each step is read from chain state, so a rerun resumes, and a position waiting for the worker is left alone.
// Dry run by default; --send writes. Usage: node script/morpho-demo-round.mjs [--collateral=2000] [--drop-bps=500] [--send]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, encodeAbiParameters, erc20Abi, formatEther, getAddress, http, keccak256, parseAbi, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cappedTransport } from "./fee-cap.mjs";
import { isLiquidatable, maxBorrow, oraclePriceFromSqrt } from "./morpho-edge.mjs";

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const send = process.argv.includes("--send");
const collateralSize = parseEther(arg("collateral", "2000"));
const dropBps = BigInt(arg("drop-bps", "500"));
assert.ok(collateralSize > 0n, "--collateral must be above 0");
// 99% of LLTV needs just over a 1% drop to be liquidatable; above 20% the bad-debt branch of Morpho kicks in.
assert.ok(dropBps >= 200n && dropBps <= 2_000n, "--drop-bps must be between 200 and 2000");
const home = process.env.HOME;
const config = JSON.parse(readFileSync(new URL("../demo/morpho-worker.json", import.meta.url), "utf8"));
const morpho = getAddress(config.morpho);
const salePool = config.quotePolicy.salePool;
const maxFeePerGas = BigInt(process.env.FLASHSQUAD_ROUND_MAX_FEE_WEI ?? 50_000_000n); // 0.05 gwei; a fork rehearsal may raise it

const transport = cappedTransport(http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000 }), maxFeePerGas);
const client = createPublicClient({ chain: baseSepolia, transport });
const keyFile = process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${home}/.flashsquad/sepolia-keys.json`;
const owner = createWalletClient({ account: privateKeyToAccount(JSON.parse(readFileSync(keyFile, "utf8")).owner), chain: baseSepolia, transport });
const user = owner.account.address;

const marketTuple = "(address loanToken,address collateralToken,address oracle,address irm,uint256 lltv)";
const morphoAbi = parseAbi([
  `function idToMarketParams(bytes32) view returns ${marketTuple}`,
  "function position(bytes32 id,address user) view returns (uint256 supplyShares,uint128 borrowShares,uint128 collateral)",
  "function market(bytes32 id) view returns (uint128 totalSupplyAssets,uint128 totalSupplyShares,uint128 totalBorrowAssets,uint128 totalBorrowShares,uint128 lastUpdate,uint128 fee)",
  `function supplyCollateral(${marketTuple} marketParams,uint256 assets,address onBehalf,bytes data)`,
  `function borrow(${marketTuple} marketParams,uint256 assets,uint256 shares,address onBehalf,address receiver) returns (uint256,uint256)`,
]);
const oracleAbi = parseAbi(["function price() view returns (uint256)", "function setPrice(uint256)"]);
const extsload = parseAbi(["function extsload(bytes32) view returns (bytes32)"]);
const [loanToken, collateralToken, oracle, irm, lltv] = await client.readContract({ address: morpho, abi: morphoAbi, functionName: "idToMarketParams", args: [config.marketId] });
const params = { loanToken, collateralToken, oracle, irm, lltv };
assert.equal(getAddress(salePool.currency0), getAddress(collateralToken), "Sale pool currency0 must be the collateral");

async function saleSqrt() {
  const manager = await client.readContract({ address: getAddress(config.quotePolicy.executor), abi: parseAbi(["function manager() view returns (address)"]), functionName: "manager" });
  const id = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
    [salePool.currency0, salePool.currency1, salePool.fee, salePool.tickSpacing, salePool.hooks]));
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, 6n]));
  return BigInt(await client.readContract({ address: manager, abi: extsload, functionName: "extsload", args: [slot] })) & ((1n << 160n) - 1n);
}
async function read() {
  const [[, borrowShares, collateral], market, price] = await Promise.all([
    client.readContract({ address: morpho, abi: morphoAbi, functionName: "position", args: [config.marketId, user] }),
    client.readContract({ address: morpho, abi: morphoAbi, functionName: "market", args: [config.marketId] }),
    client.readContract({ address: oracle, abi: oracleAbi, functionName: "price" })]);
  const [, , totalBorrowAssets, totalBorrowShares] = market;
  // Morpho rounds borrowed assets up when checking health.
  const borrowed = totalBorrowShares === 0n ? 0n : (BigInt(borrowShares) * totalBorrowAssets + totalBorrowShares - 1n) / totalBorrowShares;
  const liquidatable = borrowShares > 0n && isLiquidatable({ collateral: BigInt(collateral), price, lltv, borrowed });
  const phase = borrowShares > 0n ? (liquidatable ? "waiting" : "drop") : BigInt(collateral) >= collateralSize ? "borrow" : "open";
  return { collateral: BigInt(collateral), borrowed, price, liquidatable, phase };
}
async function tx(request) {
  const hash = await owner.writeContract(request);
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  assert.equal(receipt.status, "success", hash);
  return receipt.transactionHash;
}
const setPrice = (price) => tx({ address: oracle, abi: oracleAbi, functionName: "setPrice", args: [price] });

const steps = {
  // Price the collateral at the sale pool, so the liquidation's sale clears near the oracle, then supply it.
  async open() {
    const base = oraclePriceFromSqrt(await saleSqrt());
    const hashes = [await setPrice(base)];
    const have = await client.readContract({ address: collateralToken, abi: erc20Abi, functionName: "balanceOf", args: [user] });
    assert.ok(have >= collateralSize, `Owner holds ${formatEther(have)} collateral, needs ${formatEther(collateralSize)}`);
    hashes.push(await tx({ address: collateralToken, abi: erc20Abi, functionName: "approve", args: [morpho, collateralSize] }));
    hashes.push(await tx({ address: morpho, abi: morphoAbi, functionName: "supplyCollateral", args: [params, collateralSize, user, "0x"] }));
    return hashes;
  },
  async borrow({ collateral, price }) {
    const amount = maxBorrow({ collateral, price, lltv });
    return { amount: formatEther(amount), hash: await tx({ address: morpho, abi: morphoAbi, functionName: "borrow", args: [params, amount, 0n, user, user] }) };
  },
  async drop({ price }) {
    const next = price * (10_000n - dropBps) / 10_000n;
    return { from: String(price), to: String(next), hash: await setPrice(next) };
  },
};

for (const address of [user]) {
  const [pending, latest] = await Promise.all(["pending", "latest"].map((blockTag) => client.getTransactionCount({ address, blockTag })));
  assert.equal(pending, latest, `${address} has a pending transaction: rerun once it lands`);
}
let state = await read();
const start = state.phase;
const sent = [];
while (send && state.phase !== "waiting") {
  const result = await steps[state.phase](state);
  console.log(`${state.phase}: ${JSON.stringify(result)}`);
  sent.push(state.phase);
  const next = await read();
  assert.notEqual(next.phase, state.phase, `${state.phase} did not move the round on`);
  state = next;
}
console.log(JSON.stringify({ mode: send ? "sent" : "dry-run", borrower: user, phaseAtStart: start, sent, phase: state.phase,
  collateral: formatEther(state.collateral), borrowed: formatEther(state.borrowed), oraclePrice: (Number(state.price) / 1e36).toFixed(4),
  liquidatable: state.liquidatable }, null, 2));
