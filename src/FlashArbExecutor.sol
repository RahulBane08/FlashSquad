// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TransientStateLibrary} from "v4-core/src/libraries/TransientStateLibrary.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "v4-core/src/types/BalanceDelta.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";

/// @notice Settle a bounded ERC-20 round trip through approved, hookless v4 pools.
contract FlashArbExecutor is IUnlockCallback {
    using SafeERC20 for IERC20;
    using BalanceDeltaLibrary for BalanceDelta;
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    using TransientStateLibrary for IPoolManager;

    uint256 public constant MAX_INPUT = 4_000 ether;
    uint256 public constant MAX_HOPS = 8;
    uint256 private constant BPS = 10_000;

    struct Recipients {
        address scout;
        address risk;
        address executor;
        address treasury;
    }

    struct SurplusSplit {
        uint16 lpBps;
        uint16 agentsBps;
        uint16 treasuryBps;
    }

    struct Trade {
        uint256 input;
        uint160 poolALimit;
        uint160 poolBLimit;
        uint256 minAfterDonation;
        uint256 deadline;
    }

    struct Hop {
        PoolId pool;
        uint160 priceLimit;
    }

    struct RouteTrade {
        uint256 input;
        Hop[] hops;
        uint256 minAfterDonation;
        uint256 deadline;
    }

    error InvalidConfiguration();
    error InvalidSurplusSplit();
    error UnauthorizedCaller(address caller);
    error InvalidInput(uint256 input);
    error InvalidMinimum();
    error TradeExpired(uint256 deadline);
    error PartialFill(uint8 leg, uint256 consumed, uint256 expected);
    error UnexpectedSwapDelta(uint8 leg);
    error UnexpectedDelta(int256 baseDelta, int256 intermediateDelta);
    error InsufficientSurplus(uint256 actual, uint256 minimum);
    error DonationTooSmall();
    error NoActiveLiquidity();
    error UnexpectedInventory(uint256 actual, uint256 expected);
    error InvalidHopCount(uint256 count);
    error UnsupportedPool(PoolId pool);
    error InvalidRoute(uint256 leg);
    error MissingRebatePool();

    event BackrunSettled(
        uint256 input,
        uint256 grossSurplus,
        uint256 lpDonation,
        uint256 scoutPayout,
        uint256 riskPayout,
        uint256 executorPayout,
        uint256 treasuryPayout
    );

    IPoolManager public immutable manager;
    address public immutable governedAccount;
    IERC20 public immutable baseToken;
    Currency public immutable intermediate;
    bool public immutable baseIsCurrency0;
    Recipients public recipients;
    SurplusSplit public surplusSplit;
    mapping(PoolId => PoolKey) private approvedPools;

    constructor(
        IPoolManager poolManager,
        address account,
        IERC20 demoUsdc,
        IERC20 demoWeth,
        Recipients memory payout,
        SurplusSplit memory split,
        PoolKey[] memory extraPools
    ) {
        if (
            address(poolManager).code.length == 0 || account == address(0)
                || address(demoUsdc).code.length == 0 || address(demoWeth).code.length == 0
                || demoUsdc == demoWeth || payout.scout == address(0) || payout.risk == address(0)
                || payout.executor == address(0) || payout.treasury == address(0)
        ) revert InvalidConfiguration();
        if (
            split.lpBps == 0 || split.lpBps >= BPS
                || uint256(split.lpBps) + split.agentsBps + split.treasuryBps != BPS
        ) revert InvalidSurplusSplit();

        manager = poolManager;
        governedAccount = account;
        baseToken = demoUsdc;
        intermediate = Currency.wrap(address(demoWeth));
        baseIsCurrency0 = address(demoUsdc) < address(demoWeth);
        recipients = payout;
        surplusSplit = split;
        (PoolKey memory poolA, PoolKey memory poolB) = poolKeys();
        approvedPools[poolA.toId()] = poolA;
        approvedPools[poolB.toId()] = poolB;
        for (uint256 i; i < extraPools.length; ++i) {
            PoolKey memory pool = extraPools[i];
            PoolId id = pool.toId();
            address token0 = Currency.unwrap(pool.currency0);
            address token1 = Currency.unwrap(pool.currency1);
            if (
                token0 >= token1 || token0.code.length == 0 || token1.code.length == 0 || address(pool.hooks) != address(0)
                    || pool.fee >= 1_000_000 || pool.tickSpacing < 1 || pool.tickSpacing > 32_767
                    || Currency.unwrap(approvedPools[id].currency1) != address(0)
            ) revert InvalidConfiguration();
            approvedPools[id] = pool;
        }
    }

    function poolKeys() public view returns (PoolKey memory poolA, PoolKey memory poolB) {
        Currency base = Currency.wrap(address(baseToken));
        (Currency currency0, Currency currency1) =
            baseIsCurrency0 ? (base, intermediate) : (intermediate, base);
        poolA = PoolKey(currency0, currency1, 500, 10, IHooks(address(0)));
        poolB = PoolKey(currency0, currency1, 3_000, 60, IHooks(address(0)));
    }

    function executeBackrun(Trade calldata trade) external returns (uint256 gross, uint256 donation) {
        if (msg.sender != governedAccount) revert UnauthorizedCaller(msg.sender);
        (PoolKey memory poolA, PoolKey memory poolB) = poolKeys();
        Hop[] memory hops = new Hop[](2);
        hops[0] = Hop(poolA.toId(), trade.poolALimit);
        hops[1] = Hop(poolB.toId(), trade.poolBLimit);
        return _execute(RouteTrade(trade.input, hops, trade.minAfterDonation, trade.deadline));
    }

    function executeRoute(RouteTrade calldata trade) external returns (uint256 gross, uint256 donation) {
        if (msg.sender != governedAccount) revert UnauthorizedCaller(msg.sender);
        if (trade.hops.length < 2 || trade.hops.length > MAX_HOPS) revert InvalidHopCount(trade.hops.length);
        return _execute(trade);
    }

    function _execute(RouteTrade memory trade) private returns (uint256 gross, uint256 donation) {
        if (trade.input == 0 || trade.input > MAX_INPUT) revert InvalidInput(trade.input);
        if (trade.minAfterDonation == 0) revert InvalidMinimum();
        if (block.timestamp > trade.deadline) revert TradeExpired(trade.deadline);

        uint256 balanceBefore = baseToken.balanceOf(address(this));
        (gross, donation) = abi.decode(manager.unlock(abi.encode(trade)), (uint256, uint256));
        uint256 remainder = gross - donation;
        uint256 each = gross * surplusSplit.agentsBps / (3 * BPS);
        // Treasury receives its share plus the rounding dust from the four other payouts.
        uint256 treasuryPayout = remainder - 3 * each;
        if (each > 0) {
            baseToken.safeTransfer(recipients.scout, each);
            baseToken.safeTransfer(recipients.risk, each);
            baseToken.safeTransfer(recipients.executor, each);
        }
        if (treasuryPayout > 0) baseToken.safeTransfer(recipients.treasury, treasuryPayout);
        uint256 balanceAfter = baseToken.balanceOf(address(this));
        if (balanceAfter != balanceBefore) revert UnexpectedInventory(balanceAfter, balanceBefore);
        emit BackrunSettled(trade.input, gross, donation, each, each, each, treasuryPayout);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert UnauthorizedCaller(msg.sender);
        RouteTrade memory trade = abi.decode(data, (RouteTrade));
        (PoolKey memory poolA,) = poolKeys();
        Currency base = Currency.wrap(address(baseToken));
        Currency[] memory currencies = _swapRoute(trade, base, poolA.toId());
        int256 baseDelta = manager.currencyDelta(address(this), base);
        for (uint256 i = 1; i < currencies.length; ++i) {
            int256 delta = manager.currencyDelta(address(this), currencies[i]);
            if (delta != 0) revert UnexpectedDelta(baseDelta, delta);
        }
        if (baseDelta <= 0) revert InsufficientSurplus(0, trade.minAfterDonation);

        uint256 gross = uint256(baseDelta);
        uint256 donation = gross * surplusSplit.lpBps / BPS;
        uint256 remainder = gross - donation;
        if (remainder < trade.minAfterDonation) revert InsufficientSurplus(remainder, trade.minAfterDonation);
        if (donation == 0) revert DonationTooSmall();
        if (manager.getLiquidity(poolA.toId()) == 0) revert NoActiveLiquidity();

        // The executor holds the credit. Its donation debits the same account in PoolManager.
        manager.donate(poolA, baseIsCurrency0 ? donation : 0, baseIsCurrency0 ? 0 : donation, "");
        manager.take(base, address(this), remainder);
        baseDelta = manager.currencyDelta(address(this), base);
        if (baseDelta != 0) revert UnexpectedDelta(baseDelta, 0);
        return abi.encode(gross, donation);
    }

    function _swapRoute(RouteTrade memory trade, Currency base, PoolId rebatePool)
        private
        returns (Currency[] memory currencies)
    {
        uint256 length = trade.hops.length;
        currencies = new Currency[](length);
        currencies[0] = base;
        PoolKey[] memory route = new PoolKey[](length);
        bool containsRebate;
        for (uint256 i; i < length; ++i) {
            PoolId id = trade.hops[i].pool;
            PoolKey memory pool = approvedPools[id];
            if (Currency.unwrap(pool.currency1) == address(0)) revert UnsupportedPool(id);
            if (i > 0 && PoolId.unwrap(id) == PoolId.unwrap(trade.hops[i - 1].pool)) revert InvalidRoute(i + 1);
            Currency current = currencies[i];
            if (!(current == pool.currency0 || current == pool.currency1)) revert InvalidRoute(i + 1);
            Currency next = current == pool.currency0 ? pool.currency1 : pool.currency0;
            if ((next == base) != (i + 1 == length)) revert InvalidRoute(i + 1);
            if (i + 1 < length) {
                for (uint256 j = 1; j <= i; ++j) {
                    if (currencies[j] == next) revert InvalidRoute(i + 1);
                }
                currencies[i + 1] = next;
            }
            route[i] = pool;
            if (PoolId.unwrap(id) == PoolId.unwrap(rebatePool)) containsRebate = true;
        }
        if (!containsRebate) revert MissingRebatePool();

        uint256 amount = trade.input;
        for (uint256 i; i < length; ++i) {
            amount = _swap(route[i], currencies[i] == route[i].currency0, amount, trade.hops[i].priceLimit, uint8(i + 1));
        }
    }

    function _swap(PoolKey memory key, bool zeroForOne, uint256 input, uint160 limit, uint8 leg)
        private
        returns (uint256 output)
    {
        BalanceDelta delta = manager.swap(key, SwapParams(zeroForOne, -int256(input), limit), "");
        int128 netIn = zeroForOne ? delta.amount0() : delta.amount1();
        int128 netOut = zeroForOne ? delta.amount1() : delta.amount0();
        if (netIn > 0 || netOut < 0) revert UnexpectedSwapDelta(leg);
        uint256 consumed = uint256(-int256(netIn));
        if (consumed != input) revert PartialFill(leg, consumed, input);
        if (netOut == 0) revert UnexpectedSwapDelta(leg);
        return uint256(uint128(netOut));
    }
}
