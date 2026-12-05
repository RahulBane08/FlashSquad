import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, getAddress, http, parseAbi, parseEventLogs, serializeTransaction, size, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia, foundry } from "viem/chains";
import { modularAbi } from "./modular-scout.mjs";

const agents = ["scout", "risk", "executor"];
const payoutRoles = [...agents, "treasury"]; // order of recipients()
const executorAbi = parseAbi(["function recipients() view returns (address scout,address risk,address executor,address treasury)"]);
const min = (a, b) => a < b ? a : b;
const gasPriceOracle = "0x420000000000000000000000000000000000000f";
const oracleAbi = parseAbi(["function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)", "function getOperatorFee(uint256 gasUsed) view returns (uint256)"]);

// The treasury may fund an agent (it absorbs failed-attempt fees); only agents receive top-ups.
export function checkTopupRoles(donorRole, recipientRole) {
  assert.ok(payoutRoles.includes(donorRole) && agents.includes(recipientRole) && donorRole !== recipientRole,
    "Donor must be an agent or the treasury; recipient must be a different agent");
}

export function planAgentTopup({ recipientBalance, donorBalance, lowBalance, targetBalance, donorFloor, maxTransfer }) {
  assert.ok([recipientBalance, donorBalance, lowBalance, targetBalance, donorFloor, maxTransfer]
    .every((value) => typeof value === "bigint" && value >= 0n), "Use nonnegative atomic balances");
  assert.ok(lowBalance > 0n && targetBalance >= lowBalance && maxTransfer > 0n, "Invalid top-up limits");
  if (recipientBalance >= lowBalance) return { status: "FUNDED", amount: 0n };
  if (donorBalance <= donorFloor) return { status: "DONOR_RESERVE", amount: 0n };
  const amount = min(min(targetBalance - recipientBalance, donorBalance - donorFloor), maxTransfer);
  return { status: "TOPUP", amount };
}

export function readTopupLimits(config) {
  return Object.fromEntries(["lowBalance", "targetBalance", "donorFloor", "maxTransfer"].map((field) => {
    assert.ok(typeof config[field] === "string" && /^\d{1,36}$/.test(config[field]), `Invalid ${field}`);
    return [field, BigInt(config[field])];
  }));
}

// Reads both balances, plans the top-up and, with keys, sends and verifies it: on loopback Anvil, or on Base Sepolia under a fee cap.
export async function runAgentTopup({ client, transport, chainId, loopback, executor, strategyId, donorRole, recipientRole, asset, limits, keys, feeCap }) {
  checkTopupRoles(donorRole, recipientRole);
  assert.ok(asset === "payout" || asset === "native", "Choose the strategy payout token or native gas");
  assert.match(strategyId, /^0x[0-9a-f]{64}$/i, "Invalid strategy ID");
  const anvil = chainId === foundry.id && loopback;
  assert.ok(!keys || anvil || (chainId === baseSepolia.id && typeof feeCap === "bigint" && feeCap > 0n),
    "Sending a top-up requires loopback Anvil, or Base Sepolia with a fee cap");
  const blockNumber = (await client.getBlock({ blockTag: "latest" })).number;
  const [policy, recipients] = await Promise.all([
    client.readContract({ address: executor, abi: modularAbi, functionName: "strategy", args: [strategyId], blockNumber }),
    client.readContract({ address: executor, abi: executorAbi, functionName: "recipients", blockNumber }),
  ]);
  assert.ok(policy.version > 0n && policy.loan !== zeroAddress, "Unknown strategy");
  const donor = getAddress(recipients[payoutRoles.indexOf(donorRole)]);
  const recipient = getAddress(recipients[payoutRoles.indexOf(recipientRole)]);
  assert.ok(donor !== recipient && donor !== zeroAddress && recipient !== zeroAddress, "Invalid on-chain agent addresses");
  // The submission outbox owns the Executor's nonce, so no donor may share the Executor's address.
  assert.ok(donor !== getAddress(recipients[payoutRoles.indexOf("executor")]), "Donor shares the Executor address");
  const token = asset === "payout" ? policy.loan : null;
  const balance = (address, blockNumber) => token
    ? client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [address], blockNumber })
    : client.getBalance({ address, blockNumber });
  const [donorBalance, recipientBalance] = await Promise.all([balance(donor, blockNumber), balance(recipient, blockNumber)]);
  const proposal = planAgentTopup({ ...limits, donorBalance, recipientBalance });
  const report = { chainId, blockNumber, donor, recipient, token, donorBalance, recipientBalance, ...proposal };
  if (keys && proposal.amount > 0n) {
    const account = privateKeyToAccount(keys[donorRole]);
    assert.equal(account.address, donor, "Donor key does not match the on-chain payout role");
    const wallet = createWalletClient({ account, chain: anvil ? foundry : baseSepolia, transport });
    const request = token ? { address: token, abi: erc20Abi, functionName: "transfer", args: [recipient, proposal.amount] }
      : { to: recipient, value: proposal.amount };
    // A donor transaction still pending (e.g. a receipt wait that timed out) may already fund the recipient: wait for it.
    // The fee quote and the sent transaction use this same pending nonce, so the quoted size is the sent size.
    const [nonce, confirmedNonce] = await Promise.all(["pending", "latest"].map((blockTag) =>
      client.getTransactionCount({ address: donor, blockTag })));
    if (nonce !== confirmedNonce) return { ...report, status: "DONOR_PENDING", nonce, confirmedNonce };
    const fees = await client.estimateFeesPerGas();
    if (feeCap !== undefined && fees.maxFeePerGas > feeCap) return { ...report, status: "FEE_CAP", maxFeePerGas: fees.maxFeePerGas };
    const gas = token ? await client.estimateContractGas({ ...request, account }) : await client.estimateGas({ ...request, account });
    // On Base the donor also pays L1 posting and operator fees on top of execution gas; reserve their upper bounds.
    let required = gas * fees.maxFeePerGas;
    if (chainId === baseSepolia.id) {
      const data = token ? encodeFunctionData(request) : undefined;
      const unsigned = serializeTransaction({ chainId, type: "eip1559", to: token ?? recipient, value: token ? 0n : proposal.amount,
        data, gas, nonce, ...fees });
      const [l1Fee, operatorFee] = await Promise.all([
        client.readContract({ address: gasPriceOracle, abi: oracleAbi, functionName: "getL1FeeUpperBound", args: [BigInt(size(unsigned))] }),
        client.readContract({ address: gasPriceOracle, abi: oracleAbi, functionName: "getOperatorFee", args: [gas] }),
      ]);
      required += l1Fee + operatorFee;
    }
    const nativeBalance = await client.getBalance({ address: donor });
    assert.ok(nativeBalance >= required + (token ? 0n : limits.donorFloor + proposal.amount), "Donor would breach its gas reserve");
    assert.equal(await balance(donor), donorBalance, "Donor balance changed before transfer");
    assert.equal(await balance(recipient), recipientBalance, "Recipient balance changed before transfer");
    const hash = token ? await wallet.writeContract({ ...request, ...fees, gas, nonce })
      : await wallet.sendTransaction({ ...request, ...fees, gas, nonce });
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success", hash);
    if (token) {
      const events = parseEventLogs({ abi: erc20Abi, eventName: "Transfer",
        logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(token)) });
      assert.ok(events.some(({ args }) => args.from === donor && args.to === recipient && args.value === proposal.amount), hash);
      // A token that charges the sender extra would break the donor floor; the donor must lose exactly the amount.
      assert.equal(await balance(donor, receipt.blockNumber), donorBalance - proposal.amount, hash);
    }
    const after = await balance(recipient, receipt.blockNumber);
    assert.equal(after - recipientBalance, proposal.amount, hash);
    Object.assign(report, { status: "TOPUP_SENT", hash, recipientBalanceAfter: after });
  }
  return report;
}

function readFeeCap(config) {
  assert.ok(typeof config.maxFeePerGasWei === "string" && /^[1-9]\d{0,20}$/.test(config.maxFeePerGasWei), "Set maxFeePerGasWei to send a top-up");
  return BigInt(config.maxFeePerGasWei);
}

// RPC URLs can carry API keys, so any URL in an error is replaced before it is reported.
function failureMessage(error) {
  const text = error?.shortMessage ?? error?.message ?? String(error);
  return text.replace(/\b(?:https?|wss?):\/\/\S+/gi, "<rpc-url>");
}

// Runs every funding rule; a failed rule is reported and never stops the caller's scan.
export async function runFundingRules(rules, run, report) {
  for (const rule of rules) {
    const label = `${rule.donorRole}->${rule.recipientRole}`;
    try {
      const topup = await run(rule);
      if (topup.status !== "FUNDED") report({ status: "AGENT_FUNDING", rule: label, ...topup });
    } catch (error) {
      report({ status: "AGENT_FUNDING_FAILED", rule: label, error: failureMessage(error) });
    }
  }
}

async function main() {
  const [filename, mode] = process.argv.slice(2);
  assert.ok(filename && (process.argv.length === 3 || (process.argv.length === 4 && ["--apply-local", "--apply"].includes(mode))),
    "Pass a top-up JSON file with optional --apply-local (Anvil) or --apply (Base Sepolia, needs maxFeePerGasWei)");
  const config = JSON.parse(await readFile(filename, "utf8"));
  const limits = readTopupLimits(config);
  const url = new URL(process.env.FLASHSQUAD_AGENT_RPC_URL ?? "http://127.0.0.1:8545");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  assert.ok(loopback || url.protocol === "https:", "Remote RPC must use HTTPS");
  const transport = http(url.toString());
  const client = createPublicClient({ transport });
  const chainId = await client.getChainId();
  assert.ok(chainId === baseSepolia.id || (chainId === foundry.id && loopback), "Use Base Sepolia or loopback Anvil");
  assert.ok(mode !== "--apply-local" || (chainId === foundry.id && loopback), "Sending a top-up requires loopback Anvil");
  const feeCap = mode === "--apply" ? readFeeCap(config) : undefined;
  let keys;
  if (mode) {
    const path = process.env.FLASHSQUAD_AGENT_KEYS;
    assert.ok(path, "Set FLASHSQUAD_AGENT_KEYS to an owner-only file with the donor key");
    const info = await stat(path);
    assert.ok(info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0, "Agent keys must be owner-only");
    keys = JSON.parse(await readFile(path, "utf8"));
  }
  const report = await runAgentTopup({ client, transport, chainId, loopback, executor: config.executor, strategyId: config.strategyId,
    donorRole: config.donorRole, recipientRole: config.recipientRole, asset: config.asset, limits, keys, feeCap });
  console.log(JSON.stringify(report, (_, value) => typeof value === "bigint" ? value.toString() : value));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
