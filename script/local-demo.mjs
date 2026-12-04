import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  BasicFactory, GuardController, GuardConfigActionType, GUARD_CONTROLLER_FUNCTION_SELECTORS as guardSelectors,
  GUARD_CONTROLLER_OPERATION_TYPES as guardOperations, MetaTransactionSigner, RoleConfigActionType,
  RuntimeRBAC, RUNTIME_RBAC_FUNCTION_SELECTORS as roleSelectors, RUNTIME_RBAC_OPERATION_TYPES as roleOperations,
  TxAction, decodeRevert, extractRevertData, encodeAddFunctionToRole, encodeAddTargetToWhitelist, encodeAddWallet, encodeCreateRole,
  encodeRegisterFunction, guardConfigBatchExecutionParams, roleConfigBatchExecutionParams,
} from "@bloxchain/sdk";
import {
  createPublicClient, createWalletClient, encodeFunctionData, http, keccak256, parseEther,
  parseEventLogs, stringToHex, toFunctionSelector, toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";

const productName = process.env.DEMO_NAME ?? "0xZeroCap";
const splitInput = process.env.SURPLUS_SPLIT_BPS ?? "4000,1800,4200";
const splitValues = splitInput.split(",");
assert.equal(splitValues.length, 3, "Use LP, agents, treasury basis points");
assert.ok(splitValues.every((value) => /^[0-9]{1,5}$/.test(value)), "Enter three whole basis-point values");
const [lpBps, agentsBps, treasuryBps] = splitValues.map(Number);
assert.ok(lpBps > 0 && lpBps < 10_000 && lpBps + agentsBps + treasuryBps === 10_000,
  "The split must total 10,000 bps and reserve a share for LPs and the remaining recipients");
const surplusSplit = { lpBps, agentsBps, treasuryBps };
const q96 = 1n << 96n;
const input = parseEther("4000");
const tradeSignature = "executeBackrun((uint256,uint160,uint160,uint256,uint256))";
const executeBackrun = toFunctionSelector(tradeSignature);
const signAction = TxAction.SIGN_META_REQUEST_AND_APPROVE;
const executeAction = TxAction.EXECUTE_META_REQUEST_AND_APPROVE;

function artifact(path) {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
}

function official(name) {
  return artifact(`../node_modules/@bloxchain/contracts/artifacts/${name}.json`);
}

function compiled(name) {
  return artifact(`../out/${name}.sol/${name}.json`);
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
  const keys = Object.fromEntries(
    ["owner", "setup", "recovery", "risk", "executor", "scout", "lp", "treasury"].map((name) =>
      [name, privateKeyToAccount(generatePrivateKey())]),
  );
  await Promise.all(Object.values(keys).map(({ address }) =>
    client.request({ method: "anvil_setBalance", params: [address, toHex(parseEther("100"))] }),
  ));
  const wallet = (account) => createWalletClient({ account, chain: foundry, transport: http(url) });
  const owner = wallet(keys.owner);
  const wait = async (hash) => client.waitForTransactionReceipt({ hash, pollingInterval: 25, timeout: 10000 });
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
  for (const name of ["EngineBlox", "SecureOwnableDefinitions", "RuntimeRBACDefinitions", "GuardControllerDefinitions"]) {
    library[name] = await deploy(official(name), [], library);
  }
  const implementation = await deploy(official("BasicAccount"), [], library);
  const factoryAddress = await deploy(official("BasicFactory"), [implementation]);
  const factory = new BasicFactory(client, owner, factoryAddress, foundry, 16_777_216n);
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
  const manager = await deploy(managerArtifact, [keys.owner.address]);
  const fixtureArtifact = compiled("FixtureToken");
  const base = await deploy(fixtureArtifact, ["DEMO_USDC", keys.owner.address]);
  const weth = await deploy(fixtureArtifact, ["DEMO_WETH", keys.owner.address]);
  const liquidityArtifact = compiled("PoolModifyLiquidityTest");
  const liquidityRouter = await deploy(liquidityArtifact, [manager]);
  const swapArtifact = compiled("PoolSwapTest");
  const swapRouter = await deploy(swapArtifact, [manager]);
  const executorArtifact = compiled("FlashArbExecutor");
  const executor = await deploy(executorArtifact, [
    manager, governedAccount, base, weth,
    { scout: keys.scout.address, risk: keys.risk.address, executor: keys.executor.address, treasury: keys.treasury.address },
    surplusSplit,
  ]);
  assert.deepEqual(await client.readContract({
    address: executor, abi: executorArtifact.abi, functionName: "surplusSplit",
  }), [lpBps, agentsBps, treasuryBps]);
  const [poolA, poolB] = await client.readContract({ address: executor, abi: executorArtifact.abi, functionName: "poolKeys" });
  const baseFirst = poolA.currency0.toLowerCase() === base.toLowerCase();
  for (const pool of [poolA, poolB]) {
    await send(owner, manager, managerArtifact.abi, "initialize", [pool, q96]);
  }
  for (const token of [base, weth]) {
    await send(owner, token, fixtureArtifact.abi, "approve", [liquidityRouter, parseEther("60000")]);
  }
  await send(owner, weth, fixtureArtifact.abi, "approve", [swapRouter, parseEther("10000")]);
  for (const pool of [poolA, poolB]) {
    await send(owner, liquidityRouter, liquidityArtifact.abi, "modifyLiquidity", [
      pool, { tickLower: -6000, tickUpper: 6000, liquidityDelta: parseEther("100000"), salt: toHex(0, { size: 32 }) }, "0x",
    ]);
  }
  await send(owner, swapRouter, swapArtifact.abi, "swap", [
    poolA, { zeroForOne: !baseFirst, amountSpecified: -parseEther("10000"),
      sqrtPriceLimitX96: baseFirst ? 2n * q96 : q96 / 2n },
    { takeClaims: false, settleUsingBurn: false }, "0x",
  ]);

  const setupWallet = wallet(keys.setup);
  const guard = new GuardController(client, setupWallet, governedAccount, foundry);
  const rbac = new RuntimeRBAC(client, setupWallet, governedAccount, foundry);
  const accountAbi = official("BasicAccount").abi;

  async function signRequest(key, target, handler, selector, executionParams, operationType, gasLimit) {
    const sdkSigner = new MetaTransactionSigner(client, wallet(key), governedAccount, foundry);
    const metaParams = await guard.createMetaTxParams(governedAccount, handler, signAction, 120n, 0n, key.address);
    const unsigned = await sdkSigner.createUnsignedMetaTransactionForNew({
      requester: key.address, target, value: 0n, gasLimit, operationType,
      executionSelector: selector, executionParams,
    }, metaParams);
    return sdkSigner.signMetaTransactionWithWallet(unsigned);
  }

  const guardDefinition = library.GuardControllerDefinitions;
  const guardData = guardConfigBatchExecutionParams(client, guardDefinition, [
    { actionType: GuardConfigActionType.REGISTER_FUNCTION,
      data: encodeRegisterFunction(client, guardDefinition, tradeSignature, "ZeroCapTrade", [signAction, executeAction]) },
    { actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST,
      data: encodeAddTargetToWhitelist(client, guardDefinition, executeBackrun, executor) },
  ]);
  const guardConfig = await signRequest(keys.owner, governedAccount, guardSelectors.GUARD_CONFIG_BATCH_META_SELECTOR,
    guardSelectors.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR, guardData, guardOperations.CONTROLLER_CONFIG_BATCH, 4_000_000n);
  const guardSent = await guard.guardConfigBatchRequestAndApprove(guardConfig, { from: keys.setup.address });
  await guard.waitForTransactionAndAssertInner(guardSent);

  const roleDefinition = library.RuntimeRBACDefinitions;
  const handler = guardSelectors.REQUEST_AND_APPROVE_EXECUTION_SELECTOR;
  const roleGrants = [
    { name: "ZEROCAP_RISK", wallet: keys.risk.address, action: signAction },
    { name: "ZEROCAP_EXECUTOR", wallet: keys.executor.address, action: executeAction },
  ].flatMap((role) => {
    const roleHash = keccak256(stringToHex(role.name));
    return [
      { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(client, roleDefinition, role.name, 1n) },
      { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(client, roleDefinition, roleHash, role.wallet) },
      ...[handler, executeBackrun].map((functionSelector) => ({
        actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
        data: encodeAddFunctionToRole(client, roleDefinition, roleHash, {
          functionSelector, grantedActionsBitmap: 1 << role.action,
        }),
      })),
    ];
  });
  const roleConfig = await signRequest(keys.owner, governedAccount, roleSelectors.ROLE_CONFIG_BATCH_META_SELECTOR,
    roleSelectors.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR, roleConfigBatchExecutionParams(client, roleDefinition, roleGrants),
    roleOperations.ROLE_CONFIG_BATCH, 6_000_000n);
  const roleSent = await rbac.roleConfigBatchRequestAndApprove(roleConfig, { from: keys.setup.address });
  await rbac.waitForTransactionAndAssertInner(roleSent);
  const allowedTargets = await client.readContract({
    address: governedAccount, abi: accountAbi, functionName: "getFunctionWhitelistTargets",
    args: [executeBackrun], account: keys.owner.address,
  });
  assert.deepEqual(allowedTargets.map((item) => item.toLowerCase()), [executor.toLowerCase()]);

  // The local harness uses the fixed-size scenario and an EVM simulation in place of live ENS and inference.
  const now = (await client.getBlock()).timestamp;
  const trade = {
    input, poolALimit: baseFirst ? q96 * 103n / 100n : q96 * 97n / 100n,
    poolBLimit: baseFirst ? q96 * 106n / 100n : q96 * 94n / 100n,
    minAfterDonation: parseEther("100"), deadline: now + 120n,
  };
  const encoded = encodeFunctionData({ abi: executorArtifact.abi, functionName: "executeBackrun", args: [trade] });
  await client.simulateContract({
    address: executor, abi: executorArtifact.abi, functionName: "executeBackrun",
    args: [trade], account: governedAccount,
  });
  const operation = keccak256(stringToHex("ZeroCapTrade"));
  const makeTradeRequest = () => signRequest(keys.risk, executor, handler, executeBackrun, `0x${encoded.slice(10)}`, operation, 1_000_000n);
  const tradeGuard = new GuardController(client, wallet(keys.executor), governedAccount, foundry);
  const request = await makeTradeRequest();
  async function rejectBeforeSettlement(sender, envelope, expectedError) {
    const call = { address: governedAccount, abi: accountAbi, functionName: "requestAndApproveExecution", args: [envelope] };
    await assert.rejects(client.simulateContract({ ...call, account: sender.address }), (error) => {
      const data = extractRevertData(error);
      assert.equal(data ? decodeRevert(data)?.errorName : undefined, expectedError);
      return true;
    });
    const receipt = await wait(await wallet(sender).writeContract({ ...call, gas: 1_500_000n }));
    assert.equal(receipt.status, "reverted");
    assert.equal(receipt.logs.length, 0);
    return { hash: receipt.transactionHash, reason: expectedError };
  }
  const balance = (address, token = base) => client.readContract({
    address: token, abi: fixtureArtifact.abi, functionName: "balanceOf", args: [address],
  });
  assert.equal(await balance(executor), 0n);
  assert.equal(await balance(executor, weth), 0n);
  const wrongSubmitter = await rejectBeforeSettlement(keys.scout, request, "NoPermission");
  assert.equal(await balance(keys.treasury.address), 0n);
  const submitted = await tradeGuard.requestAndApproveExecution(request, { from: keys.executor.address });
  const completed = await tradeGuard.waitForTransactionAndAssertInner(submitted);
  const settles = parseEventLogs({ abi: executorArtifact.abi,
    logs: completed.logs.filter((log) => log.address.toLowerCase() === executor.toLowerCase()), eventName: "BackrunSettled" });
  assert.equal(settles.length, 1);
  const payout = settles[0].args;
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
  assert.equal(await balance(executor), 0n);
  assert.equal(await balance(executor, weth), 0n);
  const donations = parseEventLogs({ abi: managerArtifact.abi, logs: completed.logs, eventName: "Donate" });
  assert.equal(donations.length, 1);
  assert.equal(baseFirst ? donations[0].args.amount0 : donations[0].args.amount1, payout.lpDonation);

  const validFreshRequest = await makeTradeRequest();
  const wrongSignature = await keys.scout.sign({ hash: validFreshRequest.message });
  const wrongRiskSignature = await rejectBeforeSettlement(
    keys.executor, { ...validFreshRequest, signature: wrongSignature }, "InvalidSignature",
  );
  assert.equal(await balance(keys.treasury.address), payout.treasuryPayout);

  return {
    name: productName, environment: "local-anvil", chainId: foundry.id,
    ensRegistered: false, inference: "local simulation only",
    governedAccount, executor, manager, surplusSplit,
    allowed: completed.transactionHash, tradeGasUsed: completed.gasUsed,
    denied: { wrongSubmitter, wrongRiskSignature }, payout,
  };
}

const { client, url, anvil } = await localChain();
try {
  console.log(JSON.stringify(await demo(client, url), (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
} finally {
  anvil.kill();
}
