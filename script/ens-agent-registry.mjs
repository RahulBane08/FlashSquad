// ENSIP-25: each agent's ENS name links to its entry in an ERC-8004 agent registry (AgentIdentity v2 on Ethereum
// Sepolia). The owner registers each agent once (agentURI = the agent's README section), then sets the text record
// agent-registration[<ERC-7930 registry address>][<agentId>] = "1" on the agent's name. A client verifies the link by
// reading that record and the registry entry. Registered ids are kept in ~/.flashsquad/agent-registry-state.json.
// Usage (owner key, Ethereum Sepolia): node script/ens-agent-registry.mjs [--send]   (dry run by default)
import { agentRoles } from "./ens-directory.mjs";
import { encodeEntry } from "./ens-payment-preference.mjs";
import { toHex } from "viem";

export const registry = Object.freeze({ chainId: 11155111, address: "0x8004A818BFB912233c491871b3d84c89A494BD9e" });

// The ENSIP-25 text record key for one registry entry.
export function registrationKey({ chainId, address }, agentId) {
  const id = String(agentId);
  if (!/^\d+$/.test(id)) throw new Error("agentId must be a decimal integer");
  return `agent-registration[${toHex(encodeEntry({ chainId, token: address }))}][${id}]`;
}

// The ERC-8004 registration file, stored fully on chain as a base64 data: URI. It names the agent's ENS name back, so
// the link verifies from either side: ENS record -> registry entry, and registry entry -> ENS name.
export function registrationFile(role, agentId, { chainId, address } = registry) {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: `${role}.flashsquad.eth`,
    description: `FlashSquad ${role} agent. ${agentRoles[role]}`,
    image: "",
    services: [
      { name: "ENS", endpoint: `${role}.flashsquad.eth`, version: "v1" },
      { name: "web", endpoint: "https://flashsquad.vercel.app/" },
    ],
    x402Support: false,
    active: true,
    registrations: [{ agentId: Number(agentId), agentRegistry: `eip155:${chainId}:${address}` }],
  };
}

export const registrationURI = (role, agentId) =>
  `data:application/json;base64,${Buffer.from(JSON.stringify(registrationFile(role, agentId))).toString("base64")}`;

async function main() {
  const assert = (await import("node:assert/strict")).default;
  const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
  const { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, parseAbi, parseEventLogs, zeroAddress } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { sepolia } = await import("viem/chains");
  const { normalize, packetToBytes } = await import("viem/ens");
  const rpc = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
  const send = process.argv.includes("--send");
  const stateFile = `${process.env.HOME}/.flashsquad/agent-registry-state.json`;
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  const client = createPublicClient({ chain: sepolia, transport: http(rpc, { timeout: 20_000 }) });
  const registryAbi = parseAbi(["function register(string agentURI) returns (uint256)", "function ownerOf(uint256) view returns (address)",
    "function tokenURI(uint256) view returns (string)", "function setAgentURI(uint256 agentId, string newURI)",
    "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"]);
  const resolverAbi = parseAbi(["function setText(bytes name,string key,string value)", "function multicall(bytes[] data) returns(bytes[])"]);
  const keys = JSON.parse(readFileSync(process.env.FLASHSQUAD_TEST_KEY_FILE, "utf8"));
  const owner = privateKeyToAccount(keys.owner);
  const wallet = createWalletClient({ account: owner, chain: sepolia, transport: http(rpc, { timeout: 20_000 }) });
  const roles = ["scout", "risk", "exec", "sniper"];
  const idle = async () => {
    const [pending, latest] = await Promise.all(["pending", "latest"].map((blockTag) => client.getTransactionCount({ address: owner.address, blockTag })));
    assert.equal(pending, latest, "The owner has a transaction in flight on Ethereum Sepolia (cloud ENS write?): retry in a minute");
  };
  const report = { registry, roles: {} };
  for (const role of roles) {
    if (state[role] === undefined && send) {
      await idle();
      const hash = await wallet.writeContract({ address: registry.address, abi: registryAbi, functionName: "register",
        args: [`https://github.com/RahulBane08/FlashSquad#${role}`] });
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
      assert.equal(receipt.status, "success", hash);
      const [minted] = parseEventLogs({ abi: registryAbi, eventName: "Transfer", logs: receipt.logs })
        .filter((log) => getAddress(log.address) === getAddress(registry.address) && log.args.from === zeroAddress);
      assert.ok(minted, `No registry entry minted in ${hash}`);
      state[role] = { agentId: String(minted.args.tokenId), tx: hash };
      writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
    }
    report.roles[role] = state[role] ?? null;
  }
  const names = Object.fromEntries(roles.map((role) => [role, normalize(`${role}.flashsquad.eth`)]));
  const missing = [];
  for (const role of roles) {
    if (!state[role]) continue;
    const key = registrationKey(registry, state[role].agentId);
    report.roles[role].key = key;
    if ((await client.getEnsText({ name: names[role], key })) !== "1") missing.push(role);
  }
  if (send && missing.length) {
    await idle();
    const calls = missing.map((role) => encodeFunctionData({ abi: resolverAbi, functionName: "setText",
      args: [toHex(packetToBytes(names[role])), registrationKey(registry, state[role].agentId), "1"] }));
    const resolver = await client.getEnsResolver({ name: names.scout });
    const hash = await wallet.writeContract({ address: resolver, abi: resolverAbi, functionName: "multicall", args: [calls] });
    assert.equal((await client.waitForTransactionReceipt({ hash, timeout: 180_000 })).status, "success", hash);
    report.ensTx = hash;
  }
  // Point each registry entry at its on-chain registration file (earlier entries pointed at the README).
  for (const role of roles) {
    if (!state[role]) continue;
    const uri = registrationURI(role, state[role].agentId);
    if (send && (await client.readContract({ address: registry.address, abi: registryAbi, functionName: "tokenURI", args: [BigInt(state[role].agentId)] })) !== uri) {
      await idle();
      const hash = await wallet.writeContract({ address: registry.address, abi: registryAbi, functionName: "setAgentURI", args: [BigInt(state[role].agentId), uri] });
      assert.equal((await client.waitForTransactionReceipt({ hash, timeout: 180_000 })).status, "success", hash);
      report.roles[role].uriTx = hash;
    }
  }
  // Verify both halves of the link: the registry entry exists, and the name's record points at it.
  for (const role of roles) {
    if (!state[role]) continue;
    const holder = await client.readContract({ address: registry.address, abi: registryAbi, functionName: "ownerOf", args: [BigInt(state[role].agentId)] });
    const uri = await client.readContract({ address: registry.address, abi: registryAbi, functionName: "tokenURI", args: [BigInt(state[role].agentId)] });
    report.roles[role].verified = getAddress(holder) === owner.address && uri === registrationURI(role, state[role].agentId)
      && (await client.getEnsText({ name: names[role], key: registrationKey(registry, state[role].agentId) })) === "1";
  }
  console.log(JSON.stringify(report, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
