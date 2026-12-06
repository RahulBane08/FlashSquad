import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  concat, createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, erc20Abi,
  getCreate2Address, http, keccak256, parseAbi, stringToHex, toHex, zeroAddress, zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { normalize, packetToBytes } from "viem/ens";
import { agentRoles as roles, backfillWinner, createTrackRecorder, recordSettlement, resolveAgentDirectory, traceSettlement } from "./ens-directory.mjs";

const registrar = "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3";
const resolverFactory = "0xda70306c98e97ece36f997a21368e53298572991";
const resolverImplementation = "0x115eb53f0c60696633855f90b138178fb40b2b2c";
const paymentToken = "0x240b0316df57887dbbe58b586508b19e633a14aa";

const registrarAbi = parseAbi([
  "function isAvailable(string label) view returns(bool)",
  "function getRegisterPrice(string label,uint64 duration,address token) view returns(uint256,uint256)",
  "function makeCommitment(string label,address owner,bytes32 secret,address registry,address resolver,uint64 duration,bytes32 referrer) pure returns(bytes32)",
  "function commit(bytes32 commitment)",
  "function register(string label,address owner,bytes32 secret,address registry,address resolver,uint64 duration,address token,bytes32 referrer) returns(uint256)",
  "function MIN_COMMITMENT_AGE() view returns(uint256)",
  "function commitmentAt(bytes32 commitment) view returns(uint256)",
]);
const factoryAbi = parseAbi([
  "function proxyLogic() view returns(address)",
  "function deployProxy(address implementation,uint256 salt,bytes data) returns(address)",
  "function verifyContract(address proxy) view returns(address implementation)",
]);
const resolverAbi = parseAbi([
  "function initialize((address account,uint256 roleBitmap)[] grants,bytes[] calls)",
  "function setAddress(bytes name,uint256 coinType,bytes addressBytes)",
  "function setText(bytes name,string key,string value)",
  "function multicall(bytes[] data) returns(bytes[])",
]);

const rpc = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const client = createPublicClient({ chain: sepolia, transport: http(rpc, { timeout: 20_000 }) });
const label = process.env.ENS_LABEL ?? "flashsquad";
assert.match(label, /^[a-z0-9-]{5,63}$/);
const namespace = `${label}.eth`;

const read = (address, abi, functionName, args = []) => client.readContract({ address, abi, functionName, args });
function readKeys() {
  const keyPath = process.env.FLASHSQUAD_TEST_KEY_FILE;
  assert.ok(keyPath && (statSync(keyPath).mode & 0o077) === 0, "An owner-only test key file is required");
  return JSON.parse(readFileSync(keyPath, "utf8"));
}

async function provision() {
  const keys = readKeys();
  const owner = privateKeyToAccount(keys.owner);
  // Sniper gets a name once its key is in the file.
  const recipients = Object.fromEntries(Object.keys(roles).filter((role) => role !== "sniper" || keys.sniper).map(role => [
    role, privateKeyToAccount(keys[role === "exec" ? "executor" : role]).address,
  ]));
  const home = new URL(process.env.FLASHSQUAD_DEMO_URL);
  assert.equal(home.protocol, "https:", "Use the public HTTPS demo URL");
  assert.ok(await client.getBalance({ address: owner.address }) > 0n, `No Sepolia ETH in ${owner.address}`);
  const wallet = createWalletClient({ account: owner, chain: sepolia, transport: http(rpc) });
  async function send(address, abi, functionName, args) {
    const { request } = await client.simulateContract({ address, abi, functionName, args, account: owner });
    const hash = await wallet.writeContract(request);
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
    assert.equal(receipt.status, "success", `Failed ${functionName} (${hash})`);
    console.error(`${functionName}: ${hash}`);
  }
  const encode = (functionName, args) => encodeFunctionData({ abi: resolverAbi, functionName, args });
  const record = (name, key, value) => encode("setText", [toHex(packetToBytes(name)), key, value]);
  const values = Object.entries(roles).filter(([role]) => recipients[role]).map(([role, context]) => {
    const name = normalize(`${role}.${namespace}`);
    const endpoint = new URL(home);
    endpoint.hash = role;
    return { role, name, context, web: endpoint.toString(), address: recipients[role] };
  });
  const records = values.flatMap(({ name, address, context, web }) => [
    encode("setAddress", [toHex(packetToBytes(name)), 60n, address]),
    record(name, "agent-context", context),
    record(name, "agent-endpoint[web]", web),
  ]);

  const salt = BigInt(keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "address" }, { type: "uint256" }],
    [keccak256(stringToHex("OwnedResolver")), owner.address, 0n],
  )));
  const logic = await read(resolverFactory, factoryAbi, "proxyLogic");
  const outerSalt = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [owner.address, salt]));
  const initCode = concat(["0x3d604d80600a3d3981f3363d3d373d3d3d363d73", logic, "0x5af43d82803e903d91602b57fd5bf3", outerSalt]);
  const resolver = getCreate2Address({ from: resolverFactory, salt: outerSalt, bytecodeHash: keccak256(initCode) });
  const available = await read(registrar, registrarAbi, "isAvailable", [label]);
  if (!available) {
    assert.equal((await client.getEnsResolver({ name: namespace })).toLowerCase(), resolver.toLowerCase(),
      `${namespace} already exists with a different resolver`);
  }
  if (!(await client.getCode({ address: resolver }))?.length) {
    const ownerRoles = 0x1111111111111111111111111111111111111111111111111111111111111111n;
    await send(resolverFactory, factoryAbi, "deployProxy", [
      resolverImplementation, salt, encode("initialize", [[{ account: owner.address, roleBitmap: ownerRoles }], records]),
    ]);
  } else {
    assert.equal((await read(resolverFactory, factoryAbi, "verifyContract", [resolver])).toLowerCase(),
      resolverImplementation.toLowerCase());
    await send(resolver, resolverAbi, "multicall", [records]);
  }
  if (available) {
    const duration = 31_536_000n;
    const [price, premium] = await read(registrar, registrarAbi, "getRegisterPrice", [label, duration, paymentToken]);
    assert.ok(price + premium <= 10_000_000n, "Unexpected test USDC registration price");
    const tokenBalance = await read(paymentToken, erc20Abi, "balanceOf", [owner.address]);
    if (tokenBalance < price + premium) {
      await send(paymentToken, parseAbi(["function mint(address to,uint256 amount)"]), "mint", [owner.address, price + premium - tokenBalance]);
    }
    await send(paymentToken, erc20Abi, "approve", [registrar, price + premium]);
    const secret = toHex(randomBytes(32));
    const commitArgs = [label, owner.address, secret, zeroAddress, resolver, duration, zeroHash];
    const commitment = await read(registrar, registrarAbi, "makeCommitment", commitArgs);
    await send(registrar, registrarAbi, "commit", [commitment]);
    const [since, minAge] = await Promise.all([
      read(registrar, registrarAbi, "commitmentAt", [commitment]),
      read(registrar, registrarAbi, "MIN_COMMITMENT_AGE"),
    ]);
    for (let attempt = 0; (await client.getBlock()).timestamp < since + minAge; attempt++) {
      assert.ok(attempt < 30, "ENS registration commitment did not mature");
      await delay(4_000);
    }
    await send(registrar, registrarAbi, "register", [...commitArgs.slice(0, -1), paymentToken, zeroHash]);
  }
  let resolved = await resolveAgentDirectory(client, namespace);
  const matches = () => values.every(({ role, address, context, web }) => {
    const found = resolved[role];
    return found.address?.toLowerCase() === address.toLowerCase() && found.context === context && found.web === web;
  });
  for (let attempt = 0; attempt < 5 && !matches(); attempt++) {
    await delay(3_000);
    resolved = await resolveAgentDirectory(client, namespace);
  }
  for (const value of values) {
    const found = resolved[value.role];
    assert.equal(found.address?.toLowerCase(), value.address.toLowerCase());
    assert.equal(found.context, value.context);
    assert.equal(found.web, value.web);
  }
  return resolved;
}

const traceAt = process.argv.indexOf("--trace");
const recordAt = process.argv.indexOf("--record");
assert.ok(traceAt === -1 || recordAt === -1, "Use either --trace or --record");
const flag = recordAt !== -1 ? "--record" : "--trace";
const hashAt = Math.max(traceAt, recordAt);
const settlement = hashAt === -1 ? undefined : process.argv[hashAt + 1];
if (hashAt !== -1) assert.match(settlement ?? "", /^0x[0-9a-f]{64}$/i, `Pass ${flag} <settlement transaction hash>`);

assert.equal(await client.getChainId(), sepolia.id, "ENS setup requires Ethereum Sepolia");
if (hashAt !== -1) {
  const base = createPublicClient({ transport: http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org", { timeout: 20_000 }) });
  if (recordAt !== -1) {
    const account = privateKeyToAccount(readKeys().owner);
    const wallet = createWalletClient({ account, chain: sepolia, transport: http(rpc, { timeout: 20_000 }) });
    const receipt = await base.getTransactionReceipt({ hash: settlement });
    assert.equal(receipt.status, "success", "The transaction is not a successful settlement");
    const winner = backfillWinner({ receipt, winner: process.argv.find((a) => a.startsWith("--winner="))?.split("=")[1] });
    const record = createTrackRecorder(() => recordSettlement({ ensClient: client, client: base, wallet, namespace, receipt, winner }),
      (result) => result);
    const result = await record(settlement);
    if (result.status === "ENS_TRACK_RECORD_FAILED") throw new Error(result.error);
    console.log(JSON.stringify({ settlement, ...result }));
  } else {
    const trace = await traceSettlement({ ensClient: client, client: base, namespace, settlement });
    console.log(JSON.stringify(trace, (_, value) => (typeof value === "bigint" ? String(value) : value), 2));
  }
} else {
  const result = process.env.ENS_PUBLISH === "1" ? await provision() : await resolveAgentDirectory(client, namespace);
  console.log(JSON.stringify({ namespace, agents: result }, null, 2));
}
