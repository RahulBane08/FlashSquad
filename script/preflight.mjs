import { execFileSync } from "node:child_process";

const rpcUrl = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const addresses = {
  poolManager: "0xe03a1074c86cfedd5c142c4f04f1a1536e203543",
  positionManager: "0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4",
  stateView: "0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c",
  quoter: "0x68afa8b853caa7a2d40b0f6aee5c4dbc147c8244",
  basicFactory: "0xd0b7fb73518a6f02a06213c909ecb9f410c48da8",
  basicAccount: "0xcd82b509a099b69e612ebc8c20bbe9f900b17402",
  ensRegistrar: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
  ensUniversalResolver: "0xeeeeeeeE14D718C2B47D9923Deab1335E144EeEe".toLowerCase(),
};

let requestId = 0;
async function rpc(method, params = []) {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`${method} HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error || payload.result === undefined) {
    throw new Error(`${method} RPC failed (${payload.error?.code ?? "missing result"})`);
  }
  return payload.result;
}

async function main() {
  const chain = await rpc("eth_chainId");
  if (BigInt(chain) !== 11155111n) throw new Error("RPC is not on Ethereum Sepolia");
  // Pin a finalized height so all calls can read the same state through a load-balanced RPC.
  const { number: block } = (await rpc("eth_getBlockByNumber", ["finalized", false])) ?? {};
  if (!/^0x[0-9a-f]+$/i.test(block ?? "")) throw new Error("RPC did not return a finalized block");
  const code = await Promise.all(Object.entries(addresses).map(async ([name, address]) => {
    const runtime = await rpc("eth_getCode", [address, block]);
    return [name, { address, bytes: (runtime.length - 2) / 2 }];
  }));
  const registeredLabel = process.env.ENS_LABEL ?? "flashsquad";
  if (!/^[a-z0-9-]{3,63}$/.test(registeredLabel)) throw new Error("Invalid ENS label");
  const callData = execFileSync("cast", ["calldata", "isAvailable(string)", registeredLabel], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  const available = await rpc("eth_call", [{ to: addresses.ensRegistrar, data: callData }, block]);
  if (!/^0x0{63}[01]$/.test(available)) throw new Error("Invalid ENS availability response");
  const fundingAddress = process.env.FIXTURE_OPERATOR_ADDRESS;
  if (fundingAddress && !/^0x[0-9a-f]{40}$/i.test(fundingAddress)) {
    throw new Error("Invalid fixture operator address");
  }
  const balance = fundingAddress ? await rpc("eth_getBalance", [fundingAddress, block]) : null;
  console.log(JSON.stringify({
    chainId: Number(chain),
    block: Number(block),
    contracts: Object.fromEntries(code),
    ens: { name: `${registeredLabel}.eth`, available: BigInt(available) === 1n },
    setupWalletWei: balance === null ? null : BigInt(balance).toString(),
    cloudflareCredentialsPresent: Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN),
  }, null, 2));
  if (code.some(([, entry]) => entry.bytes <= 0)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`Preflight failed: ${error.message}`);
  process.exitCode = 1;
});
