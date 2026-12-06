// ENSIP-31 payment preferences: each agent name declares, in its own ENS `payment-preference` data record (ENSIP-24),
// the assets and chains it wants to be paid in. The value is ERC-7930 interoperable addresses concatenated with no
// delimiter: version 0x0001, chain type 0x0000 (EVM), chain reference length + big-endian chain id, address length +
// address (length 0 = the chain's native asset). For the same asset, an earlier entry is the preferred chain.
// The Scout wallet reads the winner's record before it forwards a payout, and holds a payout the record does not accept.
// Usage (owner key, Ethereum Sepolia): node script/ens-payment-preference.mjs [--send]   (dry run by default)
import { concat, decodeFunctionResult, encodeFunctionData, getAddress, hexToBytes, namehash, parseAbi, toHex } from "viem";
import { normalize, packetToBytes } from "viem/ens";

export const preferenceKey = "payment-preference";
const dataAbi = parseAbi(["function data(bytes32 node,string key) view returns (bytes)"]);
const setDataAbi = parseAbi(["function setData(bytes name,string key,bytes value)", "function multicall(bytes[] data) returns(bytes[])"]);
const universalAbi = parseAbi(["function resolve(bytes name,bytes data) view returns (bytes,address)"]);

function chainBytes(chainId) {
  if (BigInt(chainId) <= 0n) throw new Error("Chain id must be positive");
  let hex = BigInt(chainId).toString(16);
  if (hex.length > 510) throw new Error("Chain id longer than 255 bytes");
  if (hex.length % 2) hex = `0${hex}`;
  return hexToBytes(`0x${hex}`);
}

// One ERC-7930 v1 EVM interoperable address; token undefined = the native asset.
export function encodeEntry({ chainId, token }) {
  const chain = chainBytes(chainId);
  const address = token === undefined ? new Uint8Array() : hexToBytes(getAddress(token));
  return concat([new Uint8Array([0x00, 0x01, 0x00, 0x00, chain.length]), chain, new Uint8Array([address.length]), address]);
}

export const encodePreference = (entries) => toHex(concat([new Uint8Array(), ...entries.map(encodeEntry)]));

// Decodes the whole record. A malformed entry invalidates the record (ENSIP-31), so this throws instead of skipping it.
export function decodePreference(value) {
  const bytes = hexToBytes(value);
  const entries = [];
  for (let at = 0; at < bytes.length;) {
    if (bytes.length < at + 5) throw new Error("Malformed payment-preference: truncated entry");
    if (bytes[at] !== 0x00 || bytes[at + 1] !== 0x01) throw new Error("Malformed payment-preference: not ERC-7930 v1");
    if (bytes[at + 2] !== 0x00 || bytes[at + 3] !== 0x00) throw new Error("Malformed payment-preference: not an EVM chain");
    const chainLength = bytes[at + 4];
    if (chainLength === 0 || bytes.length < at + 5 + chainLength + 1) throw new Error("Malformed payment-preference: bad chain reference");
    // Minimal big-endian (no leading zero byte), and exact as a JS number: a rounded id could match another chain.
    if (bytes[at + 5] === 0) throw new Error("Malformed payment-preference: non-minimal chain reference");
    const chainBig = BigInt(toHex(bytes.slice(at + 5, at + 5 + chainLength)));
    if (chainBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Malformed payment-preference: chain id out of range");
    const chainId = Number(chainBig);
    const addressAt = at + 5 + chainLength;
    const addressLength = bytes[addressAt];
    if (addressLength !== 0 && addressLength !== 20) throw new Error("Malformed payment-preference: bad address length");
    if (bytes.length < addressAt + 1 + addressLength) throw new Error("Malformed payment-preference: truncated address");
    const token = addressLength === 0 ? undefined : getAddress(toHex(bytes.slice(addressAt + 1, addressAt + 21)));
    entries.push(token === undefined ? { chainId } : { chainId, token });
    at = addressAt + 1 + addressLength;
  }
  return entries;
}

// True when the record lists this token on this chain. An empty record declares nothing, so nothing is accepted.
export const acceptsPayment = (entries, { chainId, token }) =>
  entries.some((entry) => entry.chainId === Number(chainId) && entry.token !== undefined && getAddress(entry.token) === getAddress(token));

// Reads one name's record through the ENS universal resolver (the name's resolver answers data(node, key)).
export async function readPreference(ensClient, name) {
  const normalized = normalize(name);
  const call = encodeFunctionData({ abi: dataAbi, functionName: "data", args: [namehash(normalized), preferenceKey] });
  const [result] = await ensClient.readContract({ address: ensClient.chain.contracts.ensUniversalResolver.address,
    abi: universalAbi, functionName: "resolve", args: [toHex(packetToBytes(normalized)), call] });
  return decodePreference(decodeFunctionResult({ abi: dataAbi, functionName: "data", data: result }));
}

// The demo payment preference: every agent is paid in the two Base Sepolia payout tokens the squad settles in.
export const demoPreference = Object.freeze([
  { chainId: 84532, token: "0x4aD57a5253B95C38A3f1f37D1224F6faA3BfC58f" }, // Morpho demo USDC
  { chainId: 84532, token: "0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f" }, // Aave USDC
]);

async function main() {
  const { readFileSync } = await import("node:fs");
  const { createPublicClient, createWalletClient, http } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { sepolia } = await import("viem/chains");
  const rpc = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
  const namespace = `${process.env.FLASHSQUAD_ENS_NAMESPACE ?? "flashsquad"}.eth`.replace(/\.eth\.eth$/, ".eth");
  const ensClient = createPublicClient({ chain: sepolia, transport: http(rpc, { timeout: 20_000 }) });
  const names = ["scout", "risk", "exec", "sniper"].map((role) => normalize(`${role}.${namespace}`));
  const value = encodePreference(demoPreference);
  const before = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readPreference(ensClient, name)])));
  const calls = names.filter((name) => encodePreference(before[name]) !== value).map((name) =>
    encodeFunctionData({ abi: setDataAbi, functionName: "setData", args: [toHex(packetToBytes(name)), preferenceKey, value] }));
  const report = { value, before, toWrite: calls.length };
  if (process.argv.includes("--send") && calls.length) {
    const keys = JSON.parse(readFileSync(process.env.FLASHSQUAD_TEST_KEY_FILE, "utf8"));
    const wallet = createWalletClient({ account: privateKeyToAccount(keys.owner), chain: sepolia, transport: http(rpc, { timeout: 20_000 }) });
    const resolver = await ensClient.getEnsResolver({ name: names[0] });
    const hash = await wallet.writeContract({ address: resolver, abi: setDataAbi, functionName: "multicall", args: [calls] });
    const receipt = await ensClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
    report.hash = hash;
    report.status = receipt.status;
    report.after = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readPreference(ensClient, name)])));
  }
  console.log(JSON.stringify(report, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
