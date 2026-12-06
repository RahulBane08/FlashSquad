// ENSIP-31 payment preference of each agent name (ENS `payment-preference` data record), read from Ethereum Sepolia.
// The decoder mirrors ../../script/ens-payment-preference.mjs; it is copied because deployed functions bundle only server/ and state/.
import { createPublicClient, decodeFunctionResult, encodeFunctionData, getAddress, hexToBytes, http, namehash, parseAbi, toHex } from "viem";
import { sepolia } from "viem/chains";
import { normalize, packetToBytes } from "viem/ens";

const dataAbi = parseAbi(["function data(bytes32 node,string key) view returns (bytes)"]);
const universalAbi = parseAbi(["function resolve(bytes name,bytes data) view returns (bytes,address)"]);
const knownTokens = {
  "0x4ad57a5253b95c38a3f1f37d1224f6faa3bfc58f": "DEMO_USDC",
  "0xba50cd2a20f6da35d788639e581bca8d0b5d4d5f": "USDC",
};
const knownChains = { 84532: "Base Sepolia" };
const shortAddress = (value) => `${value.slice(0, 6)}…${value.slice(-4)}`;

// Decodes the whole record; a malformed entry invalidates it, so this throws.
export function decodePreference(value) {
  const bytes = hexToBytes(value);
  const entries = [];
  for (let at = 0; at < bytes.length;) {
    if (bytes.length < at + 5) throw new Error("Malformed payment-preference: truncated entry");
    if (bytes[at] !== 0x00 || bytes[at + 1] !== 0x01) throw new Error("Malformed payment-preference: not ERC-7930 v1");
    if (bytes[at + 2] !== 0x00 || bytes[at + 3] !== 0x00) throw new Error("Malformed payment-preference: not an EVM chain");
    const chainLength = bytes[at + 4];
    if (chainLength === 0 || bytes.length < at + 5 + chainLength + 1) throw new Error("Malformed payment-preference: bad chain reference");
    const chainId = Number(BigInt(toHex(bytes.slice(at + 5, at + 5 + chainLength))));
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

export function createPreferenceReader(rpc = "https://ethereum-sepolia-rpc.publicnode.com") {
  const client = createPublicClient({ chain: sepolia, transport: http(rpc, { timeout: 10_000, retryCount: 0 }) });
  return async (name) => {
    const normalized = normalize(name);
    const call = encodeFunctionData({ abi: dataAbi, functionName: "data", args: [namehash(normalized), "payment-preference"] });
    const [result] = await client.readContract({ address: client.chain.contracts.ensUniversalResolver.address,
      abi: universalAbi, functionName: "resolve", args: [toHex(packetToBytes(normalized)), call] });
    return decodePreference(decodeFunctionResult({ abi: dataAbi, functionName: "data", data: result }));
  };
}

// Roster field: one group per chain, in record order, tokens named when known (address: true = show in mono). null when empty.
export function preferenceView(entries) {
  const groups = new Map();
  for (const { chainId, token } of entries ?? []) {
    const chain = knownChains[chainId] ?? `chain ${chainId}`;
    const label = token === undefined ? { text: "native" }
      : knownTokens[token.toLowerCase()] ? { text: knownTokens[token.toLowerCase()] } : { text: shortAddress(token), address: true };
    groups.set(chain, [...(groups.get(chain) ?? []), label]);
  }
  return groups.size ? [...groups].map(([chain, tokens]) => ({ chain, tokens })) : null;
}
