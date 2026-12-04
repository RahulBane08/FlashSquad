const byId = (id) => document.getElementById(id);
const format = (value) => {
  const amount = BigInt(value);
  const cents = amount * 100n / 10n ** 18n;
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
    rebate: format(p.lpDonation), unit: "demo USDC", route, principal: format(p.principal), sale: format(p.sale),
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
  for (const panel of ["summary", "detail", "receipts"]) byId(panel).hidden = false;
  status(`${recorded ? "Recorded" : "Verified"} ${network} run on a seeded test market. Amounts use fixture tokens.`);
}

const api = new URL("/api/demo", location.href);
try {
  const recent = await fetch("./receipt.json");
  if (!recent.ok) throw new Error("No recorded receipt");
  display(await recent.json(), true);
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
    } catch (error) {
      status(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
}
