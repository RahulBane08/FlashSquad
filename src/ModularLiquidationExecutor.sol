// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "v4-core/src/types/BalanceDelta.sol";
import {FlashLiquidationExecutor} from "./FlashLiquidationExecutor.sol";
import {ILiquidationAdapter} from "./LiquidationAdapter.sol";

contract ModularLiquidationExecutor is IUnlockCallback, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using BalanceDeltaLibrary for BalanceDelta;
    using PoolIdLibrary for PoolKey;

    struct Strategy {
        ILiquidationAdapter adapter;
        IERC20 loan;
        IERC20 collateral;
        PoolKey rebatePool;
        FlashLiquidationExecutor.SurplusSplit split;
        uint64 version;
        bool enabled;
    }

    struct Step {
        PoolKey pool;
        bool zeroForOne;
        uint256 amountIn; // Zero uses the trade's available balance of the input token.
        uint256 minOut;
        uint160 priceLimit;
    }

    struct Plan {
        bytes32 strategyId;
        uint64 version;
        address borrower;
        uint256 liquidationAmount;
        uint256 minCollateral;
        uint256 principal;
        uint256 costReserve;
        uint256 minNetSurplus;
        uint256 deadline;
        Step[] steps;
        bool sniperWon; // The Sniper's route won: the Scout share is paid to the Sniper instead.
    }

    struct Settlement {
        uint256 collateral;
        uint256 debt;
        uint256 netSurplus;
        uint256 donation;
    }

    error Unauthorized();
    error InvalidConfiguration();
    error StalePolicy(uint64 planned, uint64 current);
    error InvalidPlan();
    error PoolNotApproved(bytes32 poolId);
    error InvalidFill();
    error BelowMinimumSurplus();
    error ResidualBalance(address token);

    event StrategyConfigured(bytes32 indexed strategyId, uint64 version, address adapter);
    event StrategyEnabled(bytes32 indexed strategyId, uint64 version, bool enabled);
    event RebatePoolUpdated(bytes32 indexed strategyId, bytes32 indexed poolId, uint64 version);
    event SplitUpdated(bytes32 indexed strategyId, uint64 version, uint16 lpBps, uint16 agentsBps, uint16 treasuryBps);
    event PoolPermissionUpdated(bytes32 indexed strategyId, bytes32 indexed poolId, uint64 version, bool enabled);
    event PlanSettled(
        bytes32 indexed strategyId,
        uint64 version,
        address indexed borrower,
        uint256 principal,
        uint256 debt,
        uint256 donation,
        uint256 netSurplus,
        uint256 costReserve,
        uint256 eachAgent,
        uint256 treasuryPayout
    );
    event SniperPaid(bytes32 indexed strategyId, address indexed sniper, uint256 amount);

    IPoolManager public immutable manager;
    address public immutable governedAccount;
    FlashLiquidationExecutor.Recipients public recipients;
    address public immutable sniper;
    mapping(bytes32 => Strategy) private strategies;
    mapping(bytes32 => mapping(bytes32 => bool)) public approvedPools;
    bytes32 private pending;

    constructor(
        IPoolManager poolManager,
        address account,
        FlashLiquidationExecutor.Recipients memory payout,
        address sniperRecipient
    ) {
        if (
            address(poolManager).code.length == 0 || account == address(0) || payout.scout == address(0)
                || payout.risk == address(0) || payout.executor == address(0) || payout.treasury == address(0)
                || sniperRecipient == address(0) || sniperRecipient == payout.scout
        ) revert InvalidConfiguration();
        manager = poolManager;
        governedAccount = account;
        recipients = payout;
        sniper = sniperRecipient;
    }

    modifier onlyGoverned() {
        if (msg.sender != governedAccount) revert Unauthorized();
        _;
    }

    function strategy(bytes32 id) external view returns (Strategy memory) {
        return strategies[id];
    }

    function registerStrategy(bytes32 id, ILiquidationAdapter adapter, PoolKey calldata rebatePool)
        external
        onlyGoverned
        nonReentrant
    {
        if (id == bytes32(0) || strategies[id].version != 0 || address(adapter).code.length == 0) {
            revert InvalidConfiguration();
        }
        (IERC20 loan, IERC20 collateral) = adapter.assets();
        if (address(loan).code.length == 0 || address(collateral).code.length == 0 || loan == collateral) {
            revert InvalidConfiguration();
        }
        _validatePool(rebatePool);
        if (
            Currency.unwrap(rebatePool.currency0) != address(loan)
                && Currency.unwrap(rebatePool.currency1) != address(loan)
        ) {
            revert InvalidConfiguration();
        }
        strategies[id] = Strategy(
            adapter, loan, collateral, rebatePool, FlashLiquidationExecutor.SurplusSplit(7200, 1800, 1000), 1, true
        );
        emit StrategyConfigured(id, 1, address(adapter));
    }

    function setStrategyEnabled(bytes32 id, bool enabled) external onlyGoverned nonReentrant {
        Strategy storage policy = strategies[id];
        if (policy.version == 0) revert InvalidConfiguration();
        policy.enabled = enabled;
        emit StrategyEnabled(id, ++policy.version, enabled);
    }

    function updateRebatePool(bytes32 id, PoolKey calldata pool) external onlyGoverned nonReentrant {
        Strategy storage policy = strategies[id];
        _validatePool(pool);
        if (
            policy.version == 0
                || (Currency.unwrap(pool.currency0) != address(policy.loan)
                    && Currency.unwrap(pool.currency1) != address(policy.loan))
        ) revert InvalidConfiguration();
        policy.rebatePool = pool;
        emit RebatePoolUpdated(id, PoolId.unwrap(pool.toId()), ++policy.version);
    }

    function updateSplit(bytes32 id, FlashLiquidationExecutor.SurplusSplit calldata split)
        external
        onlyGoverned
        nonReentrant
    {
        Strategy storage policy = strategies[id];
        if (
            policy.version == 0 || split.lpBps == 0 || split.lpBps >= 10_000
                || uint256(split.lpBps) + split.agentsBps + split.treasuryBps != 10_000
        ) revert InvalidConfiguration();
        policy.split = split;
        emit SplitUpdated(id, ++policy.version, split.lpBps, split.agentsBps, split.treasuryBps);
    }

    function setPoolPermission(bytes32 id, PoolKey calldata pool, bool enabled) external onlyGoverned nonReentrant {
        Strategy storage policy = strategies[id];
        if (policy.version == 0) revert InvalidConfiguration();
        _validatePool(pool);
        bytes32 poolId = PoolId.unwrap(pool.toId());
        approvedPools[id][poolId] = enabled;
        emit PoolPermissionUpdated(id, poolId, ++policy.version, enabled);
    }

    function executePlan(Plan calldata plan) external onlyGoverned nonReentrant returns (Settlement memory result) {
        Strategy storage policy = strategies[plan.strategyId];
        if (policy.version != plan.version) revert StalePolicy(plan.version, policy.version);
        if (
            !policy.enabled || plan.borrower == address(0) || plan.liquidationAmount == 0 || plan.minCollateral == 0
                || plan.principal == 0 || plan.principal > uint128(type(int128).max) || plan.minNetSurplus == 0
                || block.timestamp >= plan.deadline || plan.steps.length == 0 || plan.steps.length > 8
        ) revert InvalidPlan();

        bytes memory data = abi.encode(plan);
        pending = keccak256(data);
        result = abi.decode(manager.unlock(data), (Settlement));
        uint256 each = result.netSurplus * policy.split.agentsBps / 30_000;
        uint256 treasury = result.netSurplus - result.donation - 3 * each;
        if (each != 0) {
            policy.loan.safeTransfer(plan.sniperWon ? sniper : recipients.scout, each);
            policy.loan.safeTransfer(recipients.risk, each);
            if (plan.sniperWon) emit SniperPaid(plan.strategyId, sniper, each);
        }
        if (each + plan.costReserve != 0) policy.loan.safeTransfer(recipients.executor, each + plan.costReserve);
        if (treasury != 0) policy.loan.safeTransfer(recipients.treasury, treasury);
        emit PlanSettled(
            plan.strategyId,
            plan.version,
            plan.borrower,
            plan.principal,
            result.debt,
            result.donation,
            result.netSurplus,
            plan.costReserve,
            each,
            treasury
        );
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager) || pending == bytes32(0) || pending != keccak256(data)) {
            revert Unauthorized();
        }
        delete pending;
        Plan memory plan = abi.decode(data, (Plan));
        Strategy storage policy = strategies[plan.strategyId];

        IERC20[18] memory tokens;
        uint256[18] memory initial;
        tokens[0] = policy.loan;
        tokens[1] = policy.collateral;
        uint256 count = 2;
        for (uint256 i; i < plan.steps.length; ++i) {
            PoolKey memory pool = plan.steps[i].pool;
            bytes32 id = PoolId.unwrap(pool.toId());
            if (!approvedPools[plan.strategyId][id]) revert PoolNotApproved(id);
            count = _addToken(tokens, count, IERC20(Currency.unwrap(pool.currency0)));
            count = _addToken(tokens, count, IERC20(Currency.unwrap(pool.currency1)));
        }
        for (uint256 i; i < count; ++i) {
            initial[i] = tokens[i].balanceOf(address(this));
        }

        Currency loan = Currency.wrap(address(policy.loan));
        manager.take(loan, address(this), plan.principal);
        if (policy.loan.balanceOf(address(this)) != initial[0] + plan.principal) revert InvalidFill();
        Settlement memory result;
        policy.loan.forceApprove(address(policy.adapter), plan.principal);
        (result.collateral, result.debt) =
            policy.adapter.liquidate(plan.borrower, plan.liquidationAmount, plan.principal);
        policy.loan.forceApprove(address(policy.adapter), 0);
        if (
            result.debt == 0 || result.debt > plan.principal || result.collateral < plan.minCollateral
                || policy.loan.balanceOf(address(this)) != initial[0] + plan.principal - result.debt
                || policy.collateral.balanceOf(address(this)) != initial[1] + result.collateral
        ) revert InvalidFill();

        for (uint256 i; i < plan.steps.length; ++i) {
            _swap(plan.steps[i], tokens, initial);
        }
        for (uint256 i = 1; i < count; ++i) {
            if (tokens[i].balanceOf(address(this)) != initial[i]) revert ResidualBalance(address(tokens[i]));
        }
        uint256 required = initial[0] + plan.principal + plan.costReserve;
        uint256 finalBalance = policy.loan.balanceOf(address(this));
        if (finalBalance < required || finalBalance - required < plan.minNetSurplus) revert BelowMinimumSurplus();
        result.netSurplus = finalBalance - required;
        result.donation = result.netSurplus * policy.split.lpBps / 10_000;
        if (result.donation != 0) {
            bool loanFirst = policy.rebatePool.currency0 == loan;
            manager.donate(policy.rebatePool, loanFirst ? result.donation : 0, loanFirst ? 0 : result.donation, "");
        }
        _pay(loan, plan.principal + result.donation);
        return abi.encode(result);
    }

    function _swap(Step memory step, IERC20[18] memory tokens, uint256[18] memory initial) private {
        Currency input = step.zeroForOne ? step.pool.currency0 : step.pool.currency1;
        Currency output = step.zeroForOne ? step.pool.currency1 : step.pool.currency0;
        IERC20 token = IERC20(Currency.unwrap(input));
        uint256 index;
        while (tokens[index] != token) ++index;
        uint256 available = token.balanceOf(address(this)) - initial[index];
        uint256 amount = step.amountIn == 0 ? available : step.amountIn;
        if (amount == 0 || amount > available || amount > uint128(type(int128).max) || step.minOut == 0) {
            revert InvalidFill();
        }
        uint160 limit = step.priceLimit;
        if (limit == 0) limit = step.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
        BalanceDelta delta = manager.swap(step.pool, SwapParams(step.zeroForOne, -int256(amount), limit), "");
        int256 paid = step.zeroForOne ? delta.amount0() : delta.amount1();
        int256 received = step.zeroForOne ? delta.amount1() : delta.amount0();
        if (paid != -int256(amount) || received <= 0 || uint256(received) < step.minOut) revert InvalidFill();
        _pay(input, amount);
        IERC20 outToken = IERC20(Currency.unwrap(output));
        uint256 before = outToken.balanceOf(address(this));
        manager.take(output, address(this), uint256(received));
        if (outToken.balanceOf(address(this)) != before + uint256(received)) revert InvalidFill();
    }

    function _pay(Currency currency, uint256 amount) private {
        manager.sync(currency);
        IERC20(Currency.unwrap(currency)).safeTransfer(address(manager), amount);
        if (manager.settle() != amount) revert InvalidFill();
    }

    function _addToken(IERC20[18] memory tokens, uint256 count, IERC20 token) private pure returns (uint256) {
        for (uint256 i; i < count; ++i) {
            if (tokens[i] == token) return count;
        }
        tokens[count] = token;
        return count + 1;
    }

    function _validatePool(PoolKey calldata pool) private view {
        if (
            address(pool.hooks) != address(0) || Currency.unwrap(pool.currency0).code.length == 0
                || Currency.unwrap(pool.currency1).code.length == 0
        ) revert InvalidConfiguration();
    }
}
