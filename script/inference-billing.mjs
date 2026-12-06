// Inference billing: each AI agent pays for its own model calls from the USDC it earned.
// The lending workers append every Workers AI call to the usage file (script/inference-usage.mjs). Each run prices the
// new calls at Cloudflare's published per-token rates, adds them to what the agent owes, and the agent pays its bill in
// USDC to the treasury, which runs the model account. An agent without a key here, gas, or enough USDC carries its bill
// forward as owed. Runs outside the liquidation path, every 30 minutes under the cloud supervisor.
// Dry run by default; --send pays. State (file offset, owed amounts, an in-flight payment) is in ~/.flashsquad.
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { usageFile } from "./inference-usage.mjs";

// Cloudflare Workers AI list prices, micro-USD per million tokens (developers.cloudflare.com/workers-ai/platform/pricing,
// read 2026-12-06). USDC has 6 decimals, so micro-USD is USDC base units.
export const prices = Object.freeze({
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { input: 293_000n, output: 2_253_000n },
  "@cf/openai/gpt-oss-120b": { input: 350_000n, output: 750_000n },
});
export const billedAgents = Object.freeze(["scout", "sniper", "risk"]);
export const usdc = "0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f"; // Aave test USDC on Base Sepolia, the token agents earn on Aave
export const minimumPayment = 10_000n; // 0.01 USDC: smaller bills wait, so gas never exceeds the bill

// Cost of one call in USDC base units, as a fraction kept exact: numerator over 1e6 (per-million-token pricing).
export function callCostNumerator({ model, inputTokens, outputTokens }) {
  const price = prices[model];
  if (!price) return null;
  return BigInt(inputTokens) * price.input + BigInt(outputTokens) * price.output;
}

// Reads complete lines from offset on; a trailing partial line is left for the next run. A different file (new inode)
// or a shorter one means the file was replaced: read it from the start.
export function readUsage(file, offset, ino = null) {
  if (!existsSync(file)) return { entries: [], nextOffset: 0, ino: null, skipped: 0 };
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    const start = (ino !== null && stat.ino !== ino) || stat.size < offset ? 0 : offset;
    const buffer = Buffer.alloc(stat.size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const end = buffer.lastIndexOf(0x0a) + 1;
    const entries = [];
    let skipped = 0;
    for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line);
        if (typeof entry.agent === "string" && Number.isSafeInteger(entry.inputTokens) && Number.isSafeInteger(entry.outputTokens)
          && entry.inputTokens >= 0 && entry.outputTokens >= 0 && typeof entry.model === "string") entries.push(entry);
        else skipped++;
      } catch { skipped++; }
    }
    return { entries, nextOffset: start + end, ino: stat.ino, skipped };
  } finally { closeSync(fd); }
}

// Adds new calls to each billed agent's running total. Totals are kept as exact numerators (USDC base units x 1e6),
// so rounding happens once, when a bill is paid.
export function accrue(state, entries) {
  const next = { ...state, owed: { ...state.owed }, calls: { ...state.calls } };
  for (const entry of entries) {
    if (!billedAgents.includes(entry.agent)) continue;
    const cost = callCostNumerator(entry);
    if (cost === null) continue;
    next.owed[entry.agent] = String(BigInt(next.owed[entry.agent] ?? "0") + cost);
    next.calls[entry.agent] = (next.calls[entry.agent] ?? 0) + 1;
  }
  return next;
}

// What an agent pays now: its whole bill rounded up to a base unit, if it has at least that much USDC and the bill
// reaches the minimum. Otherwise nothing, and the bill carries forward.
export function billFor(owedNumerator, balance) {
  const due = (BigInt(owedNumerator) + 999_999n) / 1_000_000n;
  if (due < minimumPayment || balance < due) return { pay: 0n, due };
  return { pay: due, due };
}

export const emptyState = () => ({ offset: 0, ino: null, owed: {}, calls: {}, pending: {} });

// A payment signed by an earlier run, whose receipt we have not seen, is never forgotten: it could mine at any moment,
// and forgetting it would bill the same calls twice. Nonce used: wait for its receipt. Nonce unused: rebroadcast the
// same bytes. Until it resolves, that agent's bill waits (logged as PAYMENT_UNCONFIRMED); the others still pay.
export function recoveryStep({ receiptFound, nonceUsed }) {
  if (receiptFound) return "settle";
  return nonceUsed ? "wait" : "rebroadcast";
}

async function main() {
  const { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, keccak256 } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { baseSepolia } = await import("viem/chains");
  const { cappedTransport } = await import("./fee-cap.mjs");
  const { fsyncSync, linkSync, statSync, unlinkSync, writeSync } = await import("node:fs");
  const send = process.argv.includes("--send");
  const dir = `${homedir()}/.flashsquad`;
  const stateFile = process.env.FLASHSQUAD_INFERENCE_BILLING_STATE ?? `${dir}/inference-billing.json`;
  const ledgerFile = process.env.FLASHSQUAD_INFERENCE_LEDGER ?? `${dir}/inference-ledger.ndjson`;
  const keys = JSON.parse(readFileSync(process.env.FLASHSQUAD_TEST_KEY_FILE ?? `${dir}/sepolia-keys.json`, "utf8"));
  const maxFee = BigInt(JSON.parse(readFileSync(new URL("../demo/aave-worker.json", import.meta.url), "utf8")).submission.maxFeePerGasWei);
  const transport = cappedTransport(http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 30_000, retryCount: 2 }), maxFee);
  const client = createPublicClient({ chain: baseSepolia, transport });
  const treasury = privateKeyToAccount(keys.treasury).address;
  // Written to a temp file, flushed to disk, then renamed: a crash leaves the old state or the new, never half.
  const save = (state) => {
    const fd = openSync(`${stateFile}.tmp`, "w", 0o600);
    try { writeSync(fd, JSON.stringify(state, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(`${stateFile}.tmp`, stateFile);
    const folder = openSync(dirname(stateFile), "r");
    try { fsyncSync(folder); } finally { closeSync(folder); }
  };
  const log = (value) => console.log(JSON.stringify(value));
  // One billing run at a time (a manual run beside the supervisor's would read the same debt and pay it twice).
  if (send) {
    const lock = `${stateFile}.lock`;
    // The lock appears with its PID already inside (hard link of a written temp file), so it is never seen empty.
    const take = () => {
      const tmp = `${lock}.${process.pid}`;
      writeFileSync(tmp, String(process.pid), { mode: 0o600 });
      try { linkSync(tmp, lock); } finally { unlinkSync(tmp); }
    };
    try { take(); } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const holder = Number(readFileSync(lock, "utf8"));
      let alive = false;
      try { process.kill(holder, 0); alive = true; } catch {}
      if (alive) { log({ event: "INFERENCE_BILLING", status: "ANOTHER_RUN", pid: holder }); return; }
      // Taking over a dead holder's lock needs an exclusive claim named after that holder. Claims are never deleted, so
      // a run that saw the same dead holder, however late, can never take over a second time.
      // Keyed on the holder's PID and the lock file's inode: PIDs repeat after a container restart, a fresh lock's inode does not.
      const claim = `${lock}.claim-${holder}-${statSync(lock).ino}`;
      try { closeSync(openSync(claim, "wx", 0o600)); } catch { log({ event: "INFERENCE_BILLING", status: "ANOTHER_RUN" }); return; }
      if (Number(readFileSync(lock, "utf8")) !== holder) { log({ event: "INFERENCE_BILLING", status: "ANOTHER_RUN" }); return; }
      writeFileSync(lock, String(process.pid), { mode: 0o600 });
    }
    process.on("exit", () => { try { unlinkSync(lock); } catch {} });
  }
  const loaded = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  let state = { ...emptyState(), ...loaded, pending: loaded.pending && typeof loaded.pending === "object" ? loaded.pending : {} };

  // A payment counts only with a successful receipt for its own hash (viem may hand back a replacement's receipt).
  const settle = (pending, receipt) => {
    delete state.pending[pending.agent];
    if (receipt.status === "success") {
      state.owed[pending.agent] = String(BigInt(state.owed[pending.agent] ?? "0") - BigInt(pending.amount) * 1_000_000n);
      save(state);
      appendFileSync(ledgerFile, `${JSON.stringify({ ts: new Date().toISOString(), agent: pending.agent, amount: pending.amount, token: usdc, to: treasury, tx: pending.hash, calls: pending.calls })}\n`);
      log({ event: "INFERENCE_PAID", agent: pending.agent, usdc: Number(pending.amount) / 1e6, calls: pending.calls, tx: pending.hash });
    } else {
      save(state);
      log({ event: "INFERENCE_PAYMENT_REVERTED", agent: pending.agent, tx: pending.hash });
    }
  };
  const blocked = new Set();
  if (send) {
    for (const pending of Object.values(state.pending)) {
      const receipt = await client.getTransactionReceipt({ hash: pending.hash }).catch(() => null);
      const nonceUsed = !receipt && (await client.getTransactionCount({ address: pending.from, blockTag: "latest" })) > pending.nonce;
      const step = recoveryStep({ receiptFound: Boolean(receipt), nonceUsed, missedRuns: pending.missedRuns ?? 0 });
      if (step === "settle") { settle(pending, receipt); continue; }
      if (step === "rebroadcast") await client.sendRawTransaction({ serializedTransaction: pending.raw }).catch(() => {});
      pending.missedRuns = (pending.missedRuns ?? 0) + 1;
      save(state);
      blocked.add(pending.agent);
    }
  }

  const usage = readUsage(usageFile(), state.offset, state.ino);
  state = { ...accrue(state, usage.entries), offset: usage.nextOffset, ino: usage.ino };
  if (send) save(state);
  const report = { mode: send ? "sent" : "dry-run", newCalls: usage.entries.length, skipped: usage.skipped, agents: {} };

  for (const agent of billedAgents) {
    const owed = state.owed[agent] ?? "0";
    const entry = { calls: state.calls[agent] ?? 0, owedUsdc: Number((BigInt(owed) + 999_999n) / 1_000_000n) / 1e6 };
    report.agents[agent] = entry;
    if (blocked.has(agent)) { entry.status = "PAYMENT_UNCONFIRMED"; continue; }
    if (!keys[agent]) { entry.status = "OWED_NO_KEY"; continue; }
    const account = privateKeyToAccount(keys[agent]);
    const balance = await client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
    const { pay, due } = billFor(owed, balance);
    if (pay === 0n) { entry.status = due < minimumPayment ? "BELOW_MINIMUM" : "OWED_SHORT_OF_USDC"; continue; }
    if (!send) { entry.status = "WOULD_PAY"; entry.payUsdc = Number(pay) / 1e6; continue; }
    // Another sender of this key (a payout forward) may have a transaction in flight: never take its nonce.
    const [pendingNonce, latestNonce] = await Promise.all(["pending", "latest"].map((blockTag) => client.getTransactionCount({ address: account.address, blockTag })));
    if (pendingNonce !== latestNonce) { entry.status = "OWED_KEY_BUSY"; continue; }
    const wallet = createWalletClient({ account, chain: baseSepolia, transport });
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [treasury, pay] });
    let request;
    try {
      request = await wallet.prepareTransactionRequest({ to: usdc, data, chain: baseSepolia, nonce: latestNonce });
    } catch (error) { entry.status = "OWED_NO_GAS"; entry.error = (error.shortMessage ?? error.message).split("\n")[0]; continue; }
    if (request.maxFeePerGas > maxFee) { entry.status = "OWED_FEE_CAP"; continue; }
    const eth = await client.getBalance({ address: account.address });
    if (eth < request.gas * request.maxFeePerGas) { entry.status = "OWED_NO_GAS"; continue; }
    const raw = await wallet.signTransaction(request);
    // Journal the signed payment before broadcasting, so a crash can never pay the same bill twice.
    const pending = { agent, amount: String(pay), hash: keccak256(raw), raw, nonce: request.nonce, from: account.address, calls: entry.calls, missedRuns: 0 };
    state.pending[agent] = pending;
    save(state);
    await client.sendRawTransaction({ serializedTransaction: raw }).catch(() => {});
    const receipt = await client.waitForTransactionReceipt({ hash: pending.hash, timeout: 120_000 }).catch(() => null);
    if (receipt?.transactionHash?.toLowerCase() === pending.hash.toLowerCase()) {
      settle(pending, receipt);
      entry.status = receipt.status === "success" ? "PAID" : "PAYMENT_REVERTED";
      entry.payUsdc = Number(pay) / 1e6;
    } else entry.status = "PAYMENT_UNCONFIRMED";
  }
  log({ event: "INFERENCE_BILLING", ...report });
}

// A failed run is logged and exits cleanly, so the supervisor waits the full interval (no fast restart loop). Its state
// is journaled, so the next run picks up exactly where this one stopped.
if (import.meta.url === `file://${process.argv[1]}`) {
  try { await main(); } catch (error) {
    console.log(JSON.stringify({ event: "INFERENCE_BILLING_FAILED", error: (error?.shortMessage ?? error?.message ?? String(error)).split("\n")[0] }));
  }
}
