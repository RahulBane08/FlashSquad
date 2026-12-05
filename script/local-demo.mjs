import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  BasicFactory, GuardController, GuardConfigActionType, GUARD_CONTROLLER_FUNCTION_SELECTORS as guardSelectors,
  GUARD_CONTROLLER_OPERATION_TYPES as guardOperations, InnerTransactionFailedError, MetaTransactionSigner, RoleConfigActionType,
  RuntimeRBAC, RUNTIME_RBAC_FUNCTION_SELECTORS as roleSelectors, RUNTIME_RBAC_OPERATION_TYPES as roleOperations,
  TxAction, decodeRevert, extractRevertData, encodeAddFunctionToRole, encodeAddTargetToWhitelist, encodeAddWallet, encodeCreateRole,
  encodeRegisterFunction, guardConfigBatchExecutionParams, roleConfigBatchExecutionParams,
} from "@bloxchain/sdk";
import {
  ContractFunctionRevertedError, createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, http,
  keccak256, parseAbiParameters, parseEther, parseEventLogs, stringToHex, toFunctionSelector, toFunctionSignature, toHex, zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia, foundry, sepolia } from "viem/chains";
import { DEFAULT_SURPLUS_SPLIT } from "./replay-policy.mjs";
import { loadModularMarket, quoteModularSize, reviewModularPlan, selectModularSearch } from "./modular-scout.mjs";
import { signReviewedModularPlan } from "./modular-governance.mjs";
import { createScoutRoutePolicy } from "./scout-route-policy.mjs";
import { scanMorphoMarket } from "./morpho-scout.mjs";
import { compareFixtureLiquidation } from "./liquidation-scout.mjs";
import { paidRoles, resolveAgentDirectory } from "./ens-directory.mjs";

const productName = process.env.DEMO_NAME ?? "FlashSquad";
const network = process.env.DEMO_NETWORK ?? "local";
const publicNetworks = {
  sepolia: { chain: sepolia, rpc: "https://ethereum-sepolia-rpc.publicnode.com", manager: "0xe03a1074c86cfedd5c142c4f04f1a1536e203543" },
  "base-sepolia": { chain: baseSepolia, rpc: "https://sepolia.base.org", manager: "0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408" },
};
const networkConfig = publicNetworks[network];
assert.ok(network === "local" || networkConfig, "Invalid demo network");
const publicDemo = Boolean(networkConfig);
const chain = networkConfig?.chain ?? foundry;
const modular = process.env.DEMO_STRATEGY === "modular";
const morphoArtifactFile = process.env.FLASHSQUAD_MORPHO_ARTIFACT;
const oracleArtifactFile = process.env.FLASHSQUAD_ORACLE_ARTIFACT;
const workerConfigFile = process.env.FLASHSQUAD_MORPHO_CONFIG_OUT;
const actualMorpho = Boolean(morphoArtifactFile || oracleArtifactFile);
if (actualMorpho) {
  assert.ok(modular && morphoArtifactFile && oracleArtifactFile,
    "The official Morpho fixture requires both artifacts and the modular demo");
  assert.ok(!publicDemo || (network === "base-sepolia" && workerConfigFile),
    "A public Morpho fixture requires Base Sepolia and a worker config output path");
}
if (workerConfigFile) assert.ok(actualMorpho && !existsSync(workerConfigFile), "Use a new output file for the Morpho fixture");
const liquidationDemo = publicDemo || modular || process.env.DEMO_STRATEGY === "liquidation";
const skewLiquidation = liquidationDemo && process.env.DEMO_LIQUIDATION_SKEW === "1";
const hopCount = Number(process.env.DEMO_HOPS ?? "2");
assert.ok(hopCount === 2 || hopCount === 4, "DEMO_HOPS must be 2 or 4");
const splitInput = process.env.SURPLUS_SPLIT_BPS ?? [
  DEFAULT_SURPLUS_SPLIT.lpBps, DEFAULT_SURPLUS_SPLIT.agentsBps, DEFAULT_SURPLUS_SPLIT.treasuryBps,
].join(",");
const splitValues = splitInput.split(",");
assert.equal(splitValues.length, 3, "Use LP, agents, treasury basis points");
assert.ok(splitValues.every((value) => /^[0-9]{1,5}$/.test(value)), "Enter three whole basis-point values");
const [lpBps, agentsBps, treasuryBps] = splitValues.map(Number);
assert.ok(lpBps > 0 && lpBps < 10_000 && lpBps + agentsBps + treasuryBps === 10_000,
  "The split must total 10,000 bps and reserve a share for LPs and the remaining recipients");
const surplusSplit = { lpBps, agentsBps, treasuryBps };
const q96 = 1n << 96n;
const skewAmount = parseEther(hopCount === 4 ? "16000" : "10000");
const candidateSizes = ["1000", "2500", "4000"].map((size) => parseEther(size));
const minimumSurplus = parseEther("100");
const modularArtifact = modular ? compiled("ModularLiquidationExecutor") : null;
const modularSelectors = ["executePlan", "registerStrategy", "setPoolPermission", "updateSplit",
  "setStrategyEnabled", "updateRebatePool"];
const modularSignatures = modularArtifact ? Object.fromEntries(modularSelectors.map((name) =>
  [name, toFunctionSignature(modularArtifact.abi.find((item) => item.type === "function" && item.name === name))])) : {};
const tradeSignature = modular ? modularSignatures.executePlan : liquidationDemo
  ? "executeLiquidation((address,uint256,uint256,uint256,bool,uint256,uint256,uint256))"
  : "executeRoute((uint256,(bytes32,uint160)[],uint256,uint256))";
const executeRoute = toFunctionSelector(tradeSignature);
const poolKeyTypes = parseAbiParameters("address, address, uint24, int24, address");
const poolId = ({ currency0, currency1, fee, tickSpacing, hooks }) =>
  keccak256(encodeAbiParameters(poolKeyTypes, [currency0, currency1, fee, tickSpacing, hooks]));
const signAction = TxAction.SIGN_META_REQUEST_AND_APPROVE;
const executeAction = TxAction.EXECUTE_META_REQUEST_AND_APPROVE;

function artifact(path) {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
}

function official(name) {
  return artifact(`../node_modules/@bloxchain/contracts/artifacts/${name}.json`);
}

function compiled(name, file = name) {
  return artifact(`../out/${file}.sol/${name}.json`);
}

function linkBytecode(contract, libraries) {
  const payload = typeof contract.bytecode === "string" ? contract.bytecode : contract.bytecode.object;
  let bytecode = payload.replace(/^0x/, "");
  for (const file of Object.values(contract.linkReferences ?? contract.bytecode.linkReferences ?? {})) {
    for (const [name, spots] of Object.entries(file)) {
      const address = libraries[name];
      assert.match(address ?? "", /^0x[0-9a-f]{40}$/i, `Missing library ${name}`);
      for (const { start, length } of spots) {
        assert.equal(length, 20);
        const offset = start * 2;
        bytecode = bytecode.slice(0, offset) + address.slice(2) + bytecode.slice(offset + length * 2);
      }
    }
  }
  assert.match(bytecode, /^[0-9a-f]+$/i, "Unlinked deployment bytecode");
  return `0x${bytecode}`;
}

async function localChain() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const anvil = spawn("anvil", [
    "--host", "127.0.0.1", "--port", String(port), "--chain-id", "31337",
    "--hardfork", "osaka", "--gas-limit", "100000000", "--silent",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let diagnostics = "";
  anvil.stderr.on("data", (bytes) => { diagnostics += bytes; });
  anvil.on("error", (error) => { diagnostics = error.message; });
  const url = `http://127.0.0.1:${port}`;
  const client = createPublicClient({ chain: foundry, transport: http(url, { retryCount: 0, timeout: 2000 }) });
  try {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (diagnostics || anvil.exitCode !== null) break;
      const chain = await client.getChainId().catch(() => null);
      if (chain !== null) {
        assert.equal(chain, foundry.id);
        return { client, url, anvil };
      }
      await delay(100);
    }
    throw new Error(`Local Anvil did not start. ${diagnostics.trim()}`);
  } catch (error) {
    anvil.kill();
    throw error;
  }
}

async function demo(client, url) {
  const keyNames = ["owner", "setup", "recovery", "risk", "executor", "scout", "lp", "treasury"];
  let storedKeys;
  if (publicDemo) {
    const keyPath = process.env.FLASHSQUAD_TEST_KEY_FILE;
    assert.ok(keyPath, "Set FLASHSQUAD_TEST_KEY_FILE to a private JSON file of dedicated test keys");
    assert.equal(statSync(keyPath).mode & 0o077, 0, "Test key file must be owner-only");
    storedKeys = JSON.parse(readFileSync(keyPath, "utf8"));
    for (const name of keyNames) assert.ok(/^0x[0-9a-fA-F]{64}$/.test(storedKeys[name] ?? ""), `Invalid ${name} key`);
  }
  const keys = Object.fromEntries(
    keyNames.map((name) => [name, privateKeyToAccount(storedKeys?.[name] ?? generatePrivateKey())]),
  );
  assert.equal(new Set(Object.values(keys).map(({ address }) => address)).size, keyNames.length);
  const namespace = publicDemo ? process.env.FLASHSQUAD_ENS_NAMESPACE : undefined;
  const ensClient = chain.id === sepolia.id ? client : createPublicClient({
    chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL ?? publicNetworks.sepolia.rpc),
  });
  const discovered = namespace ? await resolveAgentDirectory(ensClient, namespace) : null;
  if (discovered) {
    for (const [role, profile] of paidRoles.map((role) => [role, discovered[role]])) {
      const expected = keys[role === "exec" ? "executor" : role].address.toLowerCase();
      assert.equal(profile.address?.toLowerCase(), expected, `ENS address mismatch for ${profile.name}`);
      assert.ok(profile.context && profile.web, `Incomplete agent record for ${profile.name}`);
    }
  }
  if (!publicDemo) {
    await Promise.all(Object.values(keys).map(({ address }) =>
      client.request({ method: "anvil_setBalance", params: [address, toHex(parseEther("100"))] }),
    ));
  }
  const wallet = (account) => createWalletClient({ account, chain, transport: http(url) });
  const owner = wallet(keys.owner);
  const wait = async (hash) => client.waitForTransactionReceipt({
    hash, pollingInterval: publicDemo ? 2_000 : 25, timeout: publicDemo ? 180_000 : 10_000,
  });
  const send = async (sender, address, abi, functionName, args, gas) => {
    const receipt = await wait(await sender.writeContract({ address, abi, functionName, args, gas }));
    assert.equal(receipt.status, "success", `${functionName}: ${receipt.transactionHash}`);
    return receipt;
  };
  const deploy = async (contract, args = [], libraries = {}) => {
    const receipt = await wait(await owner.deployContract({
      abi: contract.abi, bytecode: linkBytecode(contract, libraries), args,
    }));
    assert.equal(receipt.status, "success");
    assert.ok(receipt.contractAddress, "Deployment has no address");
    return receipt.contractAddress;
  };
  const library = {};
  let factoryAddress;
  let factoryGas = 16_777_216n;
  if (publicDemo) {
    const catalog = artifact("../node_modules/@bloxchain/contracts/official-deployed-addresses.json");
    const supported = catalog.networks[network];
    assert.equal(supported.chainId, chain.id);
    const addresses = catalog.catalog.contracts;
    factoryAddress = addresses.BasicFactory.address;
    factoryGas = BigInt(supported.gas?.BasicFactory?.sendWithGasLimit ?? addresses.BasicFactory.gas.sendWithGasLimit);
    for (const [name, { address, linkTime }] of Object.entries(addresses)) {
      assert.ok((await client.getCode({ address }))?.length > 2, `Missing official ${name} contract`);
      if (linkTime) library[name] = address;
    }
    assert.ok((await client.getCode({ address: networkConfig.manager }))?.length > 2, "Missing official Uniswap PoolManager");
    const fee = await client.estimateFeesPerGas();
    const walletBalance = await client.getBalance({ address: keys.owner.address });
    const feeCap = fee.maxFeePerGas;
    const actorGas = modular ? { setup: 60_000_000n, executor: 20_000_000n, scout: 10_000_000n }
      : { setup: 10_000_000n, executor: 10_000_000n, scout: 10_000_000n };
    const required = feeCap * (factoryGas + 48_000_000n + (modular ? 60_000_000n : 0n));
    assert.ok(walletBalance >= required,
      `${chain.name} wallet ${keys.owner.address} has ${walletBalance} wei, estimated setup budget is ${required} wei`);
    for (const [role, gas] of Object.entries(actorGas)) {
      const actorReserve = feeCap * gas;
      const to = keys[role].address;
      const balance = await client.getBalance({ address: to });
      if (balance < actorReserve) {
        const funded = await wait(await owner.sendTransaction({ to, value: actorReserve - balance }));
        assert.equal(funded.status, "success", `Could not fund ${role}`);
      }
    }
  } else {
    for (const name of ["EngineBlox", "SecureOwnableDefinitions", "RuntimeRBACDefinitions", "GuardControllerDefinitions"]) {
      library[name] = await deploy(official(name), [], library);
    }
    const implementation = await deploy(official("BasicAccount"), [], library);
    factoryAddress = await deploy(official("BasicFactory"), [implementation]);
  }
  const factory = new BasicFactory(client, owner, factoryAddress, chain, factoryGas);
  const minted = await factory.cloneBlox({
    initialOwner: keys.owner.address,
    broadcaster: keys.setup.address,
    recovery: keys.recovery.address,
    timeLockPeriodSec: 86400n,
  }, { from: keys.owner.address });
  const governedAccount = factory.cloneAddressFromReceipt(await minted.wait());
  assert.ok(governedAccount);
  assert.equal(await factory.isClone(governedAccount), true);

  const managerArtifact = compiled("PoolManager");
  const manager = publicDemo ? networkConfig.manager : await deploy(managerArtifact, [keys.owner.address]);
  const fixtureArtifact = compiled("FixtureToken");
  const base = await deploy(fixtureArtifact, ["DEMO_USDC", keys.owner.address]);
  const weth = await deploy(fixtureArtifact, [liquidationDemo ? "DEMO_CBTC" : "DEMO_WETH", keys.owner.address]);
  const tokens = [base, weth];
  const extraPools = [];
  if (!liquidationDemo && hopCount === 4) {
    for (const label of ["DEMO_X", "DEMO_Y"]) {
      tokens.push(await deploy(fixtureArtifact, [label, keys.owner.address]));
    }
    for (let i = 1; i < tokens.length; ++i) {
      const [currency0, currency1] = [tokens[i], tokens[(i + 1) % tokens.length]]
        .map((address) => address.toLowerCase()).sort();
      extraPools.push({ currency0, currency1, fee: 500, tickSpacing: 10, hooks: zeroAddress });
    }
  }
  const liquidityArtifact = compiled("PoolModifyLiquidityTest");
  const liquidityRouter = await deploy(liquidityArtifact, [manager]);
  const swapArtifact = compiled("PoolSwapTest");
  const swapRouter = liquidationDemo && !skewLiquidation ? null : await deploy(swapArtifact, [manager]);
  const recipients = {
    scout: keys.scout.address, risk: keys.risk.address, executor: keys.executor.address, treasury: keys.treasury.address,
  };
  // The modular executor pays the Sniper's share directly when a plan says the Sniper won.
  const sniperPayee = privateKeyToAccount(storedKeys?.sniper ?? generatePrivateKey()).address;
  const sniperWins = process.env.DEMO_SNIPER_WIN === "1";
  const executorArtifact = modularArtifact ?? compiled(liquidationDemo ? "FlashLiquidationExecutor" : "FlashArbExecutor");
  const lenderArtifact = actualMorpho ? JSON.parse(readFileSync(morphoArtifactFile, "utf8"))
    : liquidationDemo ? compiled("FixtureLender") : null;
  const lender = lenderArtifact ? await deploy(lenderArtifact, actualMorpho ? [keys.owner.address] : [base, weth, keys.owner.address]) : null;
  const oracleArtifact = actualMorpho ? JSON.parse(readFileSync(oracleArtifactFile, "utf8")) : null;
  const oracle = oracleArtifact ? await deploy(oracleArtifact) : zeroAddress;
  const market = { loanToken: base, collateralToken: weth, oracle, irm: zeroAddress, lltv: actualMorpho ? parseEther("0.8") : 0n };
  const marketId = keccak256(encodeAbiParameters(parseAbiParameters("address,address,address,address,uint256"),
    [market.loanToken, market.collateralToken, market.oracle, market.irm, market.lltv]));
  const executor = await deploy(executorArtifact, modular ? [manager, governedAccount, recipients, sniperPayee]
    : liquidationDemo ? [manager, lender, governedAccount, market, recipients, surplusSplit]
      : [manager, governedAccount, base, weth, recipients, surplusSplit, extraPools]);
  if (!modular) {
    assert.deepEqual(await client.readContract({
      address: executor, abi: executorArtifact.abi, functionName: "surplusSplit",
    }), [lpBps, agentsBps, treasuryBps]);
  }
  const [currency0, currency1] = [base.toLowerCase(), weth.toLowerCase()].sort();
  const [poolA, poolB] = modular
    ? [{ currency0, currency1, fee: 500, tickSpacing: 10, hooks: zeroAddress },
      { currency0, currency1, fee: 3000, tickSpacing: 60, hooks: zeroAddress }]
    : await client.readContract({ address: executor, abi: executorArtifact.abi, functionName: "poolKeys" });
  const baseFirst = poolA.currency0.toLowerCase() === base.toLowerCase();
  const pools = extraPools.length ? [poolA, ...extraPools] : [poolA, poolB];
  const hops = pools.map((pool, i) => {
    const zeroForOne = pool.currency0.toLowerCase() === tokens[i].toLowerCase();
    const ratio = i === 0 ? (zeroForOne ? 95n : 105n) : (zeroForOne ? 94n : 106n);
    return { pool: poolId(pool), priceLimit: q96 * ratio / 100n };
  });
  for (const pool of pools) {
    await send(owner, manager, managerArtifact.abi, "initialize", [pool, q96]);
  }
  for (const token of tokens) {
    await send(owner, token, fixtureArtifact.abi, "approve", [liquidityRouter, parseEther("60000")]);
  }
  if (swapRouter) await send(owner, skewLiquidation ? base : weth, fixtureArtifact.abi, "approve", [swapRouter, skewAmount]);
  for (const pool of pools) {
    await send(owner, liquidityRouter, liquidityArtifact.abi, "modifyLiquidity", [
      pool, { tickLower: -6000, tickUpper: 6000, liquidityDelta: parseEther("100000"), salt: toHex(0, { size: 32 }) }, "0x",
    ]);
  }
  const setupWallet = wallet(keys.setup);
  const guard = new GuardController(client, setupWallet, governedAccount, chain);
  const rbac = new RuntimeRBAC(client, setupWallet, governedAccount, chain);
  const accountAbi = official("BasicAccount").abi;

  async function signRequest(key, target, handler, selector, executionParams, operationType, gasLimit) {
    const sdkSigner = new MetaTransactionSigner(client, wallet(key), governedAccount, chain);
    const metaParams = await guard.createMetaTxParams(governedAccount, handler, signAction, publicDemo ? 900n : 120n, 0n, key.address);
    const unsigned = await sdkSigner.createUnsignedMetaTransactionForNew({
      requester: key.address, target, value: 0n, gasLimit, operationType,
      executionSelector: selector, executionParams,
    }, metaParams);
    return sdkSigner.signMetaTransactionWithWallet(unsigned);
  }

  const guardDefinition = library.GuardControllerDefinitions;
  const operations = [
    { signature: tradeSignature, name: "ZeroCapTrade" },
    ...Object.entries(modularSignatures).filter(([name]) => name !== "executePlan").map(([name, signature]) => ({ signature, name })),
  ];
  for (let i = 0; i < operations.length; i += 2) {
    const guardData = guardConfigBatchExecutionParams(client, guardDefinition, operations.slice(i, i + 2)
      .flatMap(({ signature, name }) => [
        { actionType: GuardConfigActionType.REGISTER_FUNCTION,
          data: encodeRegisterFunction(client, guardDefinition, signature, name, [signAction, executeAction]) },
        { actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST,
          data: encodeAddTargetToWhitelist(client, guardDefinition, toFunctionSelector(signature), executor) },
      ]));
    const guardConfig = await signRequest(keys.owner, governedAccount, guardSelectors.GUARD_CONFIG_BATCH_META_SELECTOR,
      guardSelectors.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR, guardData, guardOperations.CONTROLLER_CONFIG_BATCH, 4_000_000n);
    const guardSent = await guard.guardConfigBatchRequestAndApprove(
      guardConfig, { from: keys.setup.address, gas: modular ? 5_000_000n : undefined },
    );
    await guard.waitForTransactionAndAssertInner(guardSent);
  }

  const roleDefinition = library.RuntimeRBACDefinitions;
  const handler = guardSelectors.REQUEST_AND_APPROVE_EXECUTION_SELECTOR;
  const configSelectors = operations.slice(1).map(({ signature }) => toFunctionSelector(signature));
  const roleGrants = [
    { name: "ZEROCAP_RISK", wallet: keys.risk.address, action: signAction, selectors: [executeRoute] },
    { name: "ZEROCAP_EXECUTOR", wallet: keys.executor.address, action: executeAction, selectors: [executeRoute] },
    ...(modular ? [
      { name: "FLASH_CONFIG_SIGNER", wallet: keys.recovery.address, action: signAction, selectors: configSelectors },
      { name: "FLASH_CONFIG_SUBMITTER", wallet: keys.setup.address, action: executeAction, selectors: configSelectors },
    ] : []),
  ].map((role) => {
    const roleHash = keccak256(stringToHex(role.name));
    return [
      { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(client, roleDefinition, role.name, 1n) },
      { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(client, roleDefinition, roleHash, role.wallet) },
      ...[handler, ...role.selectors].map((functionSelector) => ({
        actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
        data: encodeAddFunctionToRole(client, roleDefinition, roleHash, {
          functionSelector, grantedActionsBitmap: 1 << role.action,
        }),
      })),
    ];
  });
  const roleBatches = modular ? roleGrants : [roleGrants.flat()];
  for (const batch of roleBatches) {
    const roleConfig = await signRequest(keys.owner, governedAccount, roleSelectors.ROLE_CONFIG_BATCH_META_SELECTOR,
      roleSelectors.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR, roleConfigBatchExecutionParams(client, roleDefinition, batch),
      roleOperations.ROLE_CONFIG_BATCH, 6_000_000n);
    const roleSent = await rbac.roleConfigBatchRequestAndApprove(
      roleConfig, { from: keys.setup.address, gas: modular ? 7_000_000n : undefined },
    );
    await rbac.waitForTransactionAndAssertInner(roleSent);
  }
  const allowedTargets = await client.readContract({
    address: governedAccount, abi: accountAbi, functionName: "getFunctionWhitelistTargets",
    args: [executeRoute], account: keys.owner.address,
  });
  assert.deepEqual(allowedTargets.map((item) => item.toLowerCase()), [executor.toLowerCase()]);

  if (liquidationDemo) {
    const borrowerWallet = publicDemo && actualMorpho ? owner : wallet(keys.recovery);
    const borrower = borrowerWallet.account.address;
    const seededDebt = parseEther(actualMorpho ? "900" : "1000");
    const seededCollateral = parseEther("1200");
    let scanFrom;
    if (actualMorpho) {
      await send(owner, lender, lenderArtifact.abi, "enableIrm", [zeroAddress]);
      await send(owner, lender, lenderArtifact.abi, "enableLltv", [market.lltv]);
      const created = await send(owner, lender, lenderArtifact.abi, "createMarket", [market]);
      scanFrom = created.blockNumber;
      const supply = parseEther("10000");
      await send(owner, base, fixtureArtifact.abi, "approve", [lender, supply]);
      await send(owner, lender, lenderArtifact.abi, "supply", [market, supply, 0n, keys.owner.address, "0x"]);
      await send(owner, weth, fixtureArtifact.abi, "approve", [lender, seededCollateral]);
      await send(owner, lender, lenderArtifact.abi, "supplyCollateral", [market, seededCollateral, borrower, "0x"]);
      await send(borrowerWallet, lender, lenderArtifact.abi, "borrow", [market, seededDebt, 0n, borrower, borrower]);
      await send(owner, oracle, oracleArtifact.abi, "setPrice", [8n * 10n ** 35n]);
    } else {
      await send(owner, weth, fixtureArtifact.abi, "approve", [lender, seededCollateral]);
      await send(owner, lender, lenderArtifact.abi, "seed", [borrower, seededDebt, seededCollateral]);
    }
    const principal = seededDebt;
    const seizedAssets = seededCollateral;
    if (skewLiquidation) {
      await send(owner, swapRouter, swapArtifact.abi, "swap", [
        poolB, { zeroForOne: baseFirst, amountSpecified: -skewAmount,
          sqrtPriceLimitX96: baseFirst ? q96 / 2n : 2n * q96 },
        { takeClaims: false, settleUsingBurn: false }, "0x",
      ]);
    }

    if (modular) {
      const adapter = await deploy(compiled("MorphoLiquidationAdapter", "LiquidationAdapter"), [executor, lender, market]);
      const strategyId = keccak256(stringToHex("FlashSquad fixture"));
      const quoteCosts = { minimumNet: parseEther("10"), baseCost: parseEther("10"), combinedCost: parseEther("12"),
        arbInput: parseEther("100") };
      const requestFor = (key, name, args, gasLimit = 1_500_000n) => {
        const signature = modularSignatures[name];
        const data = encodeFunctionData({ abi: executorArtifact.abi, functionName: name, args });
        return signRequest(key, executor, handler, toFunctionSelector(signature), `0x${data.slice(10)}`,
          keccak256(stringToHex(name === "executePlan" ? "ZeroCapTrade" : name)), gasLimit);
      };
      async function submitConfig(request) {
        return guard.waitForTransactionAndAssertInner(
          await guard.requestAndApproveExecution(request, { from: keys.setup.address, gas: 2_300_000n }),
        );
      }
      const configure = async (name, args) => submitConfig(await requestFor(keys.recovery, name, args));
      await configure("registerStrategy", [strategyId, adapter, poolA]);
      await configure("setPoolPermission", [strategyId, poolA, true]);
      await configure("setPoolPermission", [strategyId, poolB, true]);
      const policy = () => client.readContract({
        address: executor, abi: executorArtifact.abi, functionName: "strategy", args: [strategyId],
      });
      const before = await policy();
      const block = await client.getBlock();
      const fixtureSize = { borrower, principal, seizedAssets };
      const scan = actualMorpho ? await scanMorphoMarket({
        client, morpho: lender, marketId, fromBlock: scanFrom, block, includeSizes: true,
      }) : null;
      const sizes = scan ? scan.positions.flatMap((position) =>
        (position.sizes ?? []).map((size) => ({ ...size, borrower: position.borrower }))) : [fixtureSize];
      assert.ok(sizes.length > 0, "No liquidatable Morpho position discovered");
      const initialSize = sizes[0];
      const plan = {
        strategyId, version: before.version, borrower: initialSize.borrower,
        liquidationAmount: initialSize.seizedAssets, minCollateral: initialSize.seizedAssets,
        principal: initialSize.principal, costReserve: parseEther("10"), minNetSurplus: parseEther("10"), deadline: block.timestamp + 900n,
        steps: [{ pool: poolA, zeroForOne: !baseFirst, amountIn: 0n, minOut: 1n, priceLimit: 0n }], sniperWon: false,
      };
      const stale = await requestFor(keys.risk, "executePlan", [plan]);
      const splitUpdate = await requestFor(keys.recovery, "updateSplit", [strategyId, surplusSplit]);
      const blockedConfig = await rejectBeforeSettlement(keys.executor, splitUpdate, "NoPermission");
      const configured = await submitConfig(splitUpdate);
      const current = await policy();
      assert.equal(current.version, before.version + 1n);
      assert.deepEqual(current.split, surplusSplit);

      if (workerConfigFile) {
        const config = {
          morpho: lender, marketId, fromBlock: scanFrom.toString(),
          quotePolicy: { executor, strategyId, salePool: poolA, alternativePool: poolB, ...quoteCosts },
        };
        writeFileSync(workerConfigFile, JSON.stringify(config, (_, value) => typeof value === "bigint" ? String(value) : value, 2)
          + "\n", { flag: "wx", mode: 0o600 });
        return { name: productName, chainId: chain.id, governedAccount, executor, adapter, lender, borrower,
          marketId, manager, scanFrom, strategyId, policyVersion: current.version, surplusSplit, workerConfigFile };
      }

      const simulate = (trade, blockNumber) => client.simulateContract({
        address: executor, abi: executorArtifact.abi, functionName: "executePlan", args: [trade],
        account: governedAccount, blockNumber,
      });
      await assert.rejects(simulate(plan), (error) =>
        error.walk?.((cause) => cause instanceof ContractFunctionRevertedError)?.data?.errorName === "StalePolicy");
      const tradeGuard = new GuardController(client, wallet(keys.executor), governedAccount, chain);
      const staleTx = await tradeGuard.requestAndApproveExecution(stale, { from: keys.executor.address, gas: 2_300_000n });
      await assert.rejects(tradeGuard.waitForTransactionAndAssertInner(staleTx, { abi: executorArtifact.abi }),
        (error) => error instanceof InnerTransactionFailedError && error.errorName === "StalePolicy");
      if (!actualMorpho) {
        assert.equal(await client.readContract({ address: lender, abi: lenderArtifact.abi, functionName: "debt" }), principal);
      }

      const quoteBlock = await client.getBlock();
      const context = await loadModularMarket({ chainId: chain.id,
        client, executor, strategyId, morpho: lender, marketId, salePool: poolA, alternativePool: poolB, block: quoteBlock,
      });
      const search = await selectModularSearch(context, createScoutRoutePolicy());
      const costs = { ...quoteCosts, deadlineSeconds: publicDemo ? 900n : 120n };
      let reviewed;
      for (const size of sizes) {
        const candidate = await quoteModularSize(context, size, costs, search);
        if (candidate.trade && (!reviewed || candidate.expectedNet > reviewed.expectedNet)) reviewed = candidate;
      }
      assert.ok(reviewed, "No route cleared the surplus floor");
      const lenderBalance = await client.readContract({
        address: base, abi: fixtureArtifact.abi, functionName: "balanceOf", args: [lender],
      });
      assert.equal(reviewed.mode, skewLiquidation ? "LIQUIDATION_PLUS_ARB" : "LIQUIDATION_ALONE");
      const veto = await reviewModularPlan(context, { ...reviewed.trade, minNetSurplus: parseEther("500") });
      assert.equal(veto.status, "REJECTED");
      assert.equal(veto.reason, "BelowMinimumSurplus");
      const { review, envelope: request } = await signReviewedModularPlan({
        context, trade: { ...reviewed.trade, sniperWon: sniperWins }, chain, riskWallet: wallet(keys.risk),
      });
      assert.equal(review.status, "SIMULATED");
      assert.ok(request);
      const blocked = await rejectBeforeSettlement(keys.scout, request, "NoPermission");
      const sent = await tradeGuard.requestAndApproveExecution(request, { from: keys.executor.address, gas: 2_300_000n });
      const receipt = await tradeGuard.waitForTransactionAndAssertInner(sent);
      const [settled] = parseEventLogs({
        abi: executorArtifact.abi, logs: receipt.logs.filter((log) => log.address.toLowerCase() === executor.toLowerCase()),
        eventName: "PlanSettled",
      });
      const payout = settled.args;
      assert.equal(payout.netSurplus, review.netSurplus);
      assert.equal(payout.donation, payout.netSurplus * BigInt(lpBps) / 10_000n);
      assert.equal(payout.eachAgent, payout.netSurplus * BigInt(agentsBps) / 30_000n);
      assert.equal(payout.donation + 3n * payout.eachAgent + payout.treasuryPayout, payout.netSurplus);
      const balance = (address, token) => client.readContract({
        address: token, abi: fixtureArtifact.abi, functionName: "balanceOf", args: [address],
      });
      assert.deepEqual(await Promise.all([
        balance(executor, base), balance(executor, weth), balance(adapter, base), balance(adapter, weth),
        balance(lender, base), balance(recipients.scout, base), balance(recipients.risk, base),
        balance(recipients.executor, base), balance(recipients.treasury, base), balance(sniperPayee, base),
      ]), [0n, 0n, 0n, 0n, lenderBalance + payout.debt, sniperWins ? 0n : payout.eachAgent, payout.eachAgent,
        payout.eachAgent + payout.costReserve, payout.treasuryPayout, sniperWins ? payout.eachAgent : 0n]);
      const sniperPaid = parseEventLogs({ abi: executorArtifact.abi, eventName: "SniperPaid",
        logs: receipt.logs.filter((log) => log.address.toLowerCase() === executor.toLowerCase()) });
      assert.deepEqual(sniperPaid.map(({ args }) => [args.sniper, args.amount]), sniperWins ? [[sniperPayee, payout.eachAgent]] : []);
      return { name: productName, environment: publicDemo ? network : "local-anvil", chainId: chain.id,
        market: actualMorpho ? "official Morpho Blue on a disposable chain" : "seeded test fixture",
        strategy: reviewed.mode, governedAccount, executor, adapter, lender, manager,
        discovery: search, riskReview: review, veto, discoveredBorrowers: scan?.discovered,
        strategyId, surplusSplit, policyVersion: current.version, configured: configured.transactionHash, blockedConfig,
        staleRejected: true, stale: { hash: staleTx.hash, reason: "StalePolicy" }, allowed: receipt.transactionHash, gasUsed: receipt.gasUsed, blocked, payout };
    }

    const quoteLiquidation = (trade) => client.simulateContract({
      address: executor, abi: executorArtifact.abi, functionName: "executeLiquidation",
      args: [trade], account: governedAccount,
    });
    const compareOn = (block) => compareFixtureLiquidation({
      client, executor, account: governedAccount, position: { borrower, principal, seizedAssets },
      block, expiresIn: publicDemo ? 900n : 120n,
    });
    const proposal = await compareOn(await client.getBlock());
    assert.equal(proposal.mode, skewLiquidation ? "LIQUIDATION_PLUS_ARB" : "LIQUIDATION_ALONE");
    const reviewed = await compareOn(await client.getBlock());
    assert.equal(reviewed.mode, proposal.mode);
    const trade = {
      ...reviewed.route,
      minNetSurplus: reviewed.minimumProceeds - principal - reviewed.route.costReserve,
    };
    const { result: simulated } = await quoteLiquidation(trade);
    const calldata = encodeFunctionData({ abi: executorArtifact.abi, functionName: "executeLiquidation", args: [trade] });
    const executionParams = `0x${calldata.slice(10)}`;
    const operation = keccak256(stringToHex("ZeroCapTrade"));
    const request = await signRequest(keys.risk, executor, handler, executeRoute, executionParams, operation, 1_400_000n);
    assert.equal(request.txRecord.params.executionParams, executionParams);
    assert.equal(request.txRecord.params.executionSelector, executeRoute);
    assert.equal(request.txRecord.params.target.toLowerCase(), executor.toLowerCase());
    const blocked = await rejectBeforeSettlement(keys.scout, request, "NoPermission");
    const tradeGuard = new GuardController(client, wallet(keys.executor), governedAccount, chain);
    const sent = await tradeGuard.requestAndApproveExecution(request, { from: keys.executor.address });
    const receipt = await tradeGuard.waitForTransactionAndAssertInner(sent);
    const settled = parseEventLogs({
      abi: executorArtifact.abi, eventName: "LiquidationSettled",
      logs: receipt.logs.filter((log) => log.address.toLowerCase() === executor.toLowerCase()),
    });
    assert.equal(settled.length, 1);
    const payout = settled[0].args;
    assert.equal(payout.principal, principal);
    assert.equal(payout.collateral, seizedAssets);
    assert.equal(payout.netSurplus, simulated.netSurplus);
    if (skewLiquidation) assert.ok(payout.arbGain > parseEther("2"));
    assert.equal(payout.lpDonation, payout.netSurplus * BigInt(lpBps) / 10_000n);
    assert.equal(payout.eachAgent, payout.netSurplus * BigInt(agentsBps) / 30_000n);
    assert.equal(payout.lpDonation + 3n * payout.eachAgent + payout.treasuryPayout, payout.netSurplus);
    const tokenBalance = (recipient, token = base) => client.readContract({
      address: token, abi: fixtureArtifact.abi, functionName: "balanceOf", args: [recipient],
    });
    assert.deepEqual(await Promise.all([
      tokenBalance(executor), tokenBalance(executor, weth), tokenBalance(lender),
      tokenBalance(recipients.scout), tokenBalance(recipients.risk), tokenBalance(recipients.executor),
      tokenBalance(recipients.treasury),
    ]), [0n, 0n, principal, payout.eachAgent, payout.eachAgent, payout.eachAgent + payout.costReserve, payout.treasuryPayout]);
    const donations = parseEventLogs({ abi: managerArtifact.abi, logs: receipt.logs, eventName: "Donate" });
    assert.equal(donations.length, 1);
    assert.equal(donations[0].args.id, poolId(poolA));
    assert.equal(baseFirst ? donations[0].args.amount0 : donations[0].args.amount1, payout.lpDonation);
    return {
      name: productName,
      environment: publicDemo ? (["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname) ? `${network}-fork` : network)
        : "local-anvil",
      chainId: chain.id, market: "seeded test fixture", agents: discovered,
      strategy: reviewed.mode, forcedPriceSkew: skewLiquidation, simulatedCandidates: 3,
      governedAccount, executor, lender, manager, surplusSplit,
      allowed: receipt.transactionHash, blocked, payout,
    };
  }

  const quote = (trade, blockNumber) => client.simulateContract({
    address: executor, abi: executorArtifact.abi, functionName: "executeRoute",
    args: [trade], account: governedAccount, blockNumber,
  });
  async function scout() {
    const block = await client.getBlock();
    const candidates = await Promise.all(candidateSizes.map(async (input) => {
      const trade = {
        input, hops, minAfterDonation: minimumSurplus, deadline: block.timestamp + 120n,
      };
      try {
        const { result: [gross, donation] } = await quote(trade, block.number);
        return { trade, afterDonation: gross - donation };
      } catch (error) {
        const revert = error.walk?.((cause) => cause instanceof ContractFunctionRevertedError);
        if (revert?.data?.errorName === "InsufficientSurplus") return null;
        throw error;
      }
    }));
    return candidates.reduce((best, candidate) =>
      candidate && (!best || candidate.afterDonation > best.afterDonation) ? candidate : best, null);
  }

  assert.equal(await scout(), null, "Balanced pools must produce no proposal");
  await send(owner, swapRouter, swapArtifact.abi, "swap", [
    poolA, { zeroForOne: !baseFirst, amountSpecified: -skewAmount,
      sqrtPriceLimitX96: baseFirst ? 2n * q96 : q96 / 2n },
    { takeClaims: false, settleUsingBurn: false }, "0x",
  ]);
  const proposal = await scout();
  assert.ok(proposal, "Scout found no profitable fixture trade");
  // Risk keeps a floor of 99% of the quote, subject to the strategy minimum.
  const retained = proposal.afterDonation * 99n / 100n;
  const trade = { ...proposal.trade, minAfterDonation: retained > minimumSurplus ? retained : minimumSurplus };
  const { result: [reviewedGross, reviewedDonation] } = await quote(trade);
  const reviewedSurplus = reviewedGross - reviewedDonation;
  assert.ok(reviewedSurplus >= trade.minAfterDonation);
  const calldata = encodeFunctionData({ abi: executorArtifact.abi, functionName: "executeRoute", args: [trade] });
  const executionParams = `0x${calldata.slice(10)}`;
  const operation = keccak256(stringToHex("ZeroCapTrade"));
  const makeTradeRequest = () => signRequest(keys.risk, executor, handler, executeRoute, executionParams, operation, 1_000_000n);
  const tradeGuard = new GuardController(client, wallet(keys.executor), governedAccount, foundry);
  const request = await makeTradeRequest();
  const signedTrade = request.txRecord.params;
  assert.equal(signedTrade.target.toLowerCase(), executor.toLowerCase());
  assert.equal(signedTrade.executionSelector, executeRoute);
  assert.equal(signedTrade.executionParams, executionParams);
  assert.equal(signedTrade.value, 0n);
  async function rejectBeforeSettlement(sender, envelope, expectedError) {
    const call = { address: governedAccount, abi: accountAbi, functionName: "requestAndApproveExecution", args: [envelope] };
    await assert.rejects(client.simulateContract({ ...call, account: sender.address }), (error) => {
      const data = extractRevertData(error);
      assert.equal(data ? decodeRevert(data)?.errorName : undefined, expectedError);
      return true;
    });
    const receipt = await wait(await wallet(sender).writeContract({ ...call, gas: 2_000_000n }));
    assert.equal(receipt.status, "reverted");
    assert.equal(receipt.logs.length, 0);
    return { hash: receipt.transactionHash, reason: expectedError };
  }
  const balance = (address, token = base) => client.readContract({
    address: token, abi: fixtureArtifact.abi, functionName: "balanceOf", args: [address],
  });
  assert.deepEqual(await Promise.all(tokens.map((token) => balance(executor, token))), tokens.map(() => 0n));
  const wrongSubmitter = await rejectBeforeSettlement(keys.scout, request, "NoPermission");
  assert.equal(await balance(keys.treasury.address), 0n);
  const submitted = await tradeGuard.requestAndApproveExecution(request, { from: keys.executor.address });
  const completed = await tradeGuard.waitForTransactionAndAssertInner(submitted);
  const settles = parseEventLogs({ abi: executorArtifact.abi,
    logs: completed.logs.filter((log) => log.address.toLowerCase() === executor.toLowerCase()), eventName: "BackrunSettled" });
  assert.equal(settles.length, 1);
  const payout = settles[0].args;
  assert.equal(payout.input, trade.input);
  assert.equal(payout.grossSurplus, reviewedGross);
  assert.equal(payout.lpDonation, reviewedDonation);
  assert.equal(payout.lpDonation, payout.grossSurplus * BigInt(lpBps) / 10_000n);
  const eachAgent = payout.grossSurplus * BigInt(agentsBps) / 30_000n;
  assert.equal(payout.scoutPayout, eachAgent);
  assert.equal(payout.riskPayout, eachAgent);
  assert.equal(payout.executorPayout, eachAgent);
  assert.equal(payout.lpDonation + payout.scoutPayout + payout.riskPayout + payout.executorPayout + payout.treasuryPayout,
    payout.grossSurplus);
  for (const [agent, field] of [["scout", "scoutPayout"], ["risk", "riskPayout"], ["executor", "executorPayout"], ["treasury", "treasuryPayout"]]) {
    assert.equal(await balance(keys[agent].address), payout[field]);
  }
  assert.deepEqual(await Promise.all(tokens.map((token) => balance(executor, token))), tokens.map(() => 0n));
  const swaps = parseEventLogs({ abi: managerArtifact.abi, logs: completed.logs, eventName: "Swap" });
  assert.deepEqual(swaps.map(({ args }) => args.id), hops.map((hop) => hop.pool));
  const donations = parseEventLogs({ abi: managerArtifact.abi, logs: completed.logs, eventName: "Donate" });
  assert.equal(donations.length, 1);
  assert.equal(donations[0].args.id, hops[0].pool);
  assert.equal(baseFirst ? donations[0].args.amount0 : donations[0].args.amount1, payout.lpDonation);

  const validFreshRequest = await makeTradeRequest();
  const wrongSignature = await keys.scout.sign({ hash: validFreshRequest.message });
  const wrongRiskSignature = await rejectBeforeSettlement(
    keys.executor, { ...validFreshRequest, signature: wrongSignature }, "InvalidSignature",
  );
  assert.equal(await balance(keys.treasury.address), payout.treasuryPayout);

  return {
    name: productName, environment: "local-anvil", chainId: foundry.id,
    ensRegistered: false, modelCalls: 0, hopCount,
    scout: { balancedCandidates: 0, quotesPerScan: candidateSizes.length, chosenInput: trade.input },
    risk: { reviewedSurplus, minimumAfterDonation: trade.minAfterDonation, signedDigest: request.message },
    governedAccount, executor, manager, surplusSplit,
    allowed: completed.transactionHash, tradeGasUsed: completed.gasUsed,
    denied: { wrongSubmitter, wrongRiskSignature }, payout,
  };
}

const connection = publicDemo
  ? { url: (network === "base-sepolia" ? process.env.BASE_SEPOLIA_RPC_URL : process.env.SEPOLIA_RPC_URL) ?? networkConfig.rpc }
  : await localChain();
const { url, anvil } = connection;
const client = connection.client ?? createPublicClient({ chain, transport: http(url, { timeout: 30_000 }) });
try {
  assert.equal(await client.getChainId(), chain.id, "RPC chain ID does not match the demo environment");
  console.log(JSON.stringify(await demo(client, url), (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
} finally {
  anvil?.kill();
}
