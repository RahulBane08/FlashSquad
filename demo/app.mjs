const byId = (id) => document.getElementById(id);
const format = (value) => {
  const amount = BigInt(value);
  const cents = (amount * 100n + 5n * 10n ** 17n) / 10n ** 18n;
  return `${(cents / 100n).toLocaleString("en-US")}.${String(cents % 100n).padStart(2, "0")}`;
};
const receiptRoot = {
  "base-sepolia": "https://sepolia.basescan.org/tx/",
  sepolia: "https://sepolia.etherscan.io/tx/",
};
const status = (text, error = false) => {
  byId("status").textContent = text;
  byId("status").classList.toggle("error", error);
};
const receipt = (id, value, environment) => {
  if (!/^0x[0-9a-f]{64}$/i.test(value)) throw new Error("Invalid transaction hash");
  const origin = receiptRoot[environment];
  const target = byId(id);
  if (!origin) {
    target.textContent = value;
    return;
  }
  const link = document.createElement("a");
  link.href = origin + value;
  link.textContent = value;
  target.replaceChildren(link);
};
function display(data, recorded) {
  const p = data.payout;
  const split = data.surplusSplit;
  const network = {
    "base-sepolia": "Base Sepolia", sepolia: "Ethereum Sepolia", "local-anvil": "Local Anvil",
    "sepolia-fork": "Ethereum Sepolia fork", "base-sepolia-fork": "Base Sepolia fork",
  }[data.environment];
  if (!network || !p || !data.blocked || !split) throw new Error("Demo receipt is incomplete");
  const route = data.strategy === "LIQUIDATION_PLUS_ARB" ? "Liquidation plus arbitrage" : "Liquidation alone";
  for (const [key, value] of Object.entries({
    rebate: format(p.lpDonation), unit: "demo USDC", route, principal: format(p.principal), sale: format(p.sale), arb: format(p.arbGain),
    surplus: format(p.netSurplus), "lp-label": `LPs · ${split.lpBps / 100}%`, "lp-value": format(p.lpDonation),
    "agent-label": `Agents · ${split.agentsBps / 100}%`, "agent-value": format(BigInt(p.eachAgent) * 3n),
    "treasury-label": `Treasury · ${split.treasuryBps / 100}%`, "treasury-value": format(p.treasuryPayout),
    "scout-decision": `Compared ${data.simulatedCandidates} routes and selected ${route.toLowerCase()}`,
    "blocked-label": `Blocked Scout request · ${data.blocked.reason}`,
  })) byId(key).textContent = value;
  const bars = byId("distribution").children;
  [split.lpBps, split.agentsBps, split.treasuryBps].forEach((share, i) => { bars[i].style.flexGrow = String(share); });
  receipt("allowed", data.allowed, data.environment);
  receipt("blocked", data.blocked.hash, data.environment);
  byId("arb-row").hidden = BigInt(p.arbGain) === 0n;
  for (const panel of ["summary", "detail", "receipts"]) byId(panel).hidden = false;
  status(`${recorded ? "Recorded" : "Verified"} ${network} run on a seeded test market. Amounts use fixture tokens.${data.forcedPriceSkew ? " We skewed the second pool for this run." : ""}`);
}

const api = new URL("/api/demo", location.href);
try {
  const recent = await fetch("./receipt.json");
  if (!recent.ok) throw new Error("No recorded receipt");
  const baseline = await recent.json();
  display(baseline, true);
  const extra = await fetch("./combined.json").catch(() => null);
  if (extra?.ok) {
    const combined = await extra.json();
    const aloneButton = byId("alone-case");
    const combinedButton = byId("combined-case");
    for (const [button, next] of [[aloneButton, baseline], [combinedButton, combined]]) {
      button.addEventListener("click", () => {
        aloneButton.setAttribute("aria-pressed", String(button === aloneButton));
        combinedButton.setAttribute("aria-pressed", String(button === combinedButton));
        display(next, true);
      });
    }
    byId("scenarios").hidden = false;
  }
} catch {
  status("No recorded demo receipt is available.", true);
}

if (["127.0.0.1", "localhost", "[::1]"].includes(location.hostname)) {
  const button = byId("run");
  button.hidden = false;
  button.addEventListener("click", async () => {
    button.disabled = true;
    status("Starting a local chain and checking settlement…");
    try {
      const response = await fetch(api, { method: "POST" });
      if (!response.ok) throw new Error("The local run did not complete. Check the server output.");
      display(await response.json(), false);
      for (const id of ["alone-case", "combined-case"]) byId(id).setAttribute("aria-pressed", "false");
    } catch (error) {
      status(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
  const verify = byId("verify-ens");
  verify.hidden = false;
  verify.addEventListener("click", async () => {
    const output = byId("identity-status");
    verify.disabled = true;
    output.textContent = "Resolving the three names on Ethereum Sepolia…";
    try {
      const result = await fetch("/api/agents");
      if (!result.ok) throw new Error("Live ENS verification is unavailable.");
      const { directory } = await result.json();
      const names = Object.values(directory).map(({ name }) => name);
      if (names.length !== 3) throw new Error("The agent directory is incomplete.");
      output.textContent = `Verified against the signed Base Sepolia transaction: ${names.join(", ")}.`;
    } catch (error) {
      output.textContent = error.message;
    } finally {
      verify.disabled = false;
    }
  });
}
