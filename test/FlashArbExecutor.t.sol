// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TransientStateLibrary} from "v4-core/src/libraries/TransientStateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "v4-core/src/types/BalanceDelta.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {FlashArbExecutor} from "../src/FlashArbExecutor.sol";
import {FixtureToken} from "../src/FixtureToken.sol";

abstract contract FlashArbExecutorTest is Test {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    using TransientStateLibrary for IPoolManager;

    uint256 private constant INPUT = 4_000 ether;
    uint160 private constant Q96 = uint160(1 << 96);
    address private constant GOVERNED = address(0xB100);
    address private constant SCOUT = address(0xB101);
    address private constant RISK = address(0xB102);
    address private constant EXEC = address(0xB103);
    address private constant TREASURY = address(0xB104);

    IPoolManager private manager;
    PoolModifyLiquidityTest private liquidityRouter;
    PoolSwapTest private swapRouter;
    FlashArbExecutor private tradeExecutor;
    FixtureToken private base;
    FixtureToken private weth;
    PoolKey private poolA;
    PoolKey private poolB;
    FlashArbExecutor.Trade private trade;

    function baseFirst() internal pure virtual returns (bool);

    function setUp() public {
        manager = new PoolManager(address(this));
        liquidityRouter = new PoolModifyLiquidityTest(manager);
        swapRouter = new PoolSwapTest(manager);
        FixtureToken one = new FixtureToken("FIXTURE_A", address(this));
        FixtureToken two = new FixtureToken("FIXTURE_B", address(this));
        (FixtureToken lower, FixtureToken higher) = address(one) < address(two) ? (one, two) : (two, one);
        (base, weth) = baseFirst() ? (lower, higher) : (higher, lower);
        tradeExecutor = _deployExecutor(4000, 1800, 4200);
        (poolA, poolB) = tradeExecutor.poolKeys();
        assertEq(tradeExecutor.baseIsCurrency0(), baseFirst());
        manager.initialize(poolA, Q96);
        manager.initialize(poolB, Q96);
        base.approve(address(liquidityRouter), type(uint256).max);
        weth.approve(address(liquidityRouter), type(uint256).max);
        weth.approve(address(swapRouter), type(uint256).max);
        ModifyLiquidityParams memory range = ModifyLiquidityParams(-6000, 6000, 100_000 ether, bytes32(0));
        liquidityRouter.modifyLiquidity(poolA, range, "");
        liquidityRouter.modifyLiquidity(poolB, range, "");
        swapRouter.swap(
            poolA,
            SwapParams(!baseFirst(), -10_000 ether, baseFirst() ? TickMath.MAX_SQRT_PRICE - 1 : TickMath.MIN_SQRT_PRICE + 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        (uint160 aStart,,,) = manager.getSlot0(poolA.toId());
        trade = FlashArbExecutor.Trade({
            input: INPUT,
            poolALimit: _limit(aStart, baseFirst()),
            poolBLimit: _limit(Q96, !baseFirst()),
            minAfterDonation: 100 ether,
            deadline: block.timestamp + 120
        });
    }

    function test_SettlesFromZeroInventoryAndConservesSurplus() public {
        _checkSettlement(4000, 1800, 4200);
    }

    function test_NonDefaultSplitChangesDonationAndPayouts() public {
        tradeExecutor = _deployExecutor(6000, 1500, 2500);
        _checkSettlement(6000, 1500, 2500);
    }

    function test_RejectsSplitThatDoesNotSumToTenThousand() public {
        vm.expectRevert(FlashArbExecutor.InvalidSurplusSplit.selector);
        _deployExecutor(4000, 1800, 4199);
    }

    function test_RejectsSplitWithoutLpShare() public {
        vm.expectRevert(FlashArbExecutor.InvalidSurplusSplit.selector);
        _deployExecutor(0, 1800, 8200);
    }

    function test_RejectsSplitThatLeavesNothingAfterDonation() public {
        vm.expectRevert(FlashArbExecutor.InvalidSurplusSplit.selector);
        _deployExecutor(10000, 0, 0);
    }

    function _checkSettlement(uint16 lpBps, uint16 agentsBps, uint16 treasuryBps) private {
        (uint16 configuredLp, uint16 configuredAgents, uint16 configuredTreasury) = tradeExecutor.surplusSplit();
        assertEq(configuredLp, lpBps);
        assertEq(configuredAgents, agentsBps);
        assertEq(configuredTreasury, treasuryBps);
        uint256 snapshot = vm.snapshotState();
        NoDonation control = new NoDonation(manager);
        uint256 gross = control.run(poolA, poolB, baseFirst(), trade);
        uint256 controlGrowth = _poolABaseGrowth();
        assertTrue(vm.revertToState(snapshot));

        assertEq(base.balanceOf(address(tradeExecutor)), 0);
        assertEq(weth.balanceOf(address(tradeExecutor)), 0);
        vm.prank(GOVERNED);
        (uint256 quotedGross, uint256 quotedDonation) = tradeExecutor.executeBackrun(trade);
        assertApproxEqAbs(gross, 415.508791242 ether, 1e10);
        uint256 donation = gross * lpBps / 10_000;
        assertEq(quotedGross, gross);
        assertEq(quotedDonation, donation);
        uint256 remainder = gross - donation;
        uint256 each = gross * agentsBps / 30_000;
        assertEq(base.balanceOf(SCOUT), each);
        assertEq(base.balanceOf(RISK), each);
        assertEq(base.balanceOf(EXEC), each);
        assertEq(base.balanceOf(TREASURY), remainder - 3 * each);
        assertEq(base.balanceOf(address(tradeExecutor)), 0);
        assertEq(weth.balanceOf(address(tradeExecutor)), 0);
        assertEq(manager.getNonzeroDeltaCount(), 0);
        assertEq(
            _poolABaseGrowth() - controlGrowth,
            (donation << 128) / 100_000 ether,
            "extra in-range LP fee growth equals donation, after Q128 rounding"
        );
    }

    function _deployExecutor(uint16 lpBps, uint16 agentsBps, uint16 treasuryBps)
        private
        returns (FlashArbExecutor)
    {
        return new FlashArbExecutor(
            manager,
            GOVERNED,
            base,
            weth,
            FlashArbExecutor.Recipients(SCOUT, RISK, EXEC, TREASURY),
            FlashArbExecutor.SurplusSplit(lpBps, agentsBps, treasuryBps),
            new PoolKey[](0)
        );
    }

    function test_RejectsDirectCall() public {
        vm.expectRevert(abi.encodeWithSelector(FlashArbExecutor.UnauthorizedCaller.selector, address(this)));
        tradeExecutor.executeBackrun(trade);
    }

    function test_RejectsDirectCallback() public {
        vm.expectRevert(abi.encodeWithSelector(FlashArbExecutor.UnauthorizedCaller.selector, address(this)));
        tradeExecutor.unlockCallback("");
    }

    function test_RejectsExpiredTrade() public {
        vm.warp(trade.deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(FlashArbExecutor.TradeExpired.selector, trade.deadline));
        vm.prank(GOVERNED);
        tradeExecutor.executeBackrun(trade);
    }

    function test_RejectsInputAboveCap() public {
        trade.input = INPUT + 1;
        vm.expectRevert(abi.encodeWithSelector(FlashArbExecutor.InvalidInput.selector, trade.input));
        vm.prank(GOVERNED);
        tradeExecutor.executeBackrun(trade);
    }

    function test_RejectsZeroMinimum() public {
        trade.minAfterDonation = 0;
        vm.expectRevert(FlashArbExecutor.InvalidMinimum.selector);
        vm.prank(GOVERNED);
        tradeExecutor.executeBackrun(trade);
    }

    function test_MinimumIsAfterDonationAndRevertsAllChanges() public {
        // Gross ~415 exceeds 300, but the ~249 post-donation remainder fails.
        trade.minAfterDonation = 300 ether;
        (uint160 aBefore,,,) = manager.getSlot0(poolA.toId());
        (uint160 bBefore,,,) = manager.getSlot0(poolB.toId());
        vm.expectPartialRevert(FlashArbExecutor.InsufficientSurplus.selector);
        vm.prank(GOVERNED);
        tradeExecutor.executeBackrun(trade);
        (uint160 aAfter,,,) = manager.getSlot0(poolA.toId());
        (uint160 bAfter,,,) = manager.getSlot0(poolB.toId());
        assertEq(aAfter, aBefore);
        assertEq(bAfter, bBefore);
        assertEq(base.balanceOf(TREASURY), 0);
    }

    function test_RejectsLegTwoPartialFillAtLimit() public {
        trade.poolBLimit = baseFirst() ? Q96 + Q96 / 1000 : Q96 - Q96 / 1000;
        vm.expectPartialRevert(FlashArbExecutor.PartialFill.selector);
        vm.prank(GOVERNED);
        tradeExecutor.executeBackrun(trade);
    }

    function test_ExecuteRouteSettlesTheTwoPoolFixture() public {
        FlashArbExecutor.RouteTrade memory route = _twoHopRoute();
        vm.prank(GOVERNED);
        (uint256 gross, uint256 donation) = tradeExecutor.executeRoute(route);
        assertApproxEqAbs(gross, 415.508791242 ether, 1e10);
        assertEq(donation, gross * 4 / 10);
        assertEq(manager.getNonzeroDeltaCount(), 0);
    }

    function test_ExecuteRouteRejectsDirectCall() public {
        FlashArbExecutor.RouteTrade memory route = _twoHopRoute();
        vm.expectRevert(abi.encodeWithSelector(FlashArbExecutor.UnauthorizedCaller.selector, address(this)));
        tradeExecutor.executeRoute(route);
    }

    function test_ExecuteRouteRejectsExpiredTrade() public {
        FlashArbExecutor.RouteTrade memory route = _twoHopRoute();
        vm.warp(route.deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(FlashArbExecutor.TradeExpired.selector, route.deadline));
        vm.prank(GOVERNED);
        tradeExecutor.executeRoute(route);
    }

    function test_ExecuteRouteRejectsAnUnsupportedPool() public {
        FlashArbExecutor.RouteTrade memory route = _twoHopRoute();
        PoolId unsupported = PoolId.wrap(bytes32(uint256(1)));
        route.hops[1].pool = unsupported;
        vm.expectRevert(abi.encodeWithSelector(FlashArbExecutor.UnsupportedPool.selector, unsupported));
        vm.prank(GOVERNED);
        tradeExecutor.executeRoute(route);
    }

    function test_ExecuteRouteRejectsMoreThanEightHops() public {
        FlashArbExecutor.RouteTrade memory route = _twoHopRoute();
        route.hops = new FlashArbExecutor.Hop[](9);
        vm.expectRevert(abi.encodeWithSelector(FlashArbExecutor.InvalidHopCount.selector, 9));
        vm.prank(GOVERNED);
        tradeExecutor.executeRoute(route);
    }

    function test_ExecuteRouteRejectsRepeatedPool() public {
        FlashArbExecutor.RouteTrade memory route = _twoHopRoute();
        route.hops[1].pool = route.hops[0].pool;
        vm.expectRevert(abi.encodeWithSelector(FlashArbExecutor.InvalidRoute.selector, 2));
        vm.prank(GOVERNED);
        tradeExecutor.executeRoute(route);
    }

    function _twoHopRoute() private view returns (FlashArbExecutor.RouteTrade memory route) {
        FlashArbExecutor.Hop[] memory hops = new FlashArbExecutor.Hop[](2);
        hops[0] = FlashArbExecutor.Hop(poolA.toId(), trade.poolALimit);
        hops[1] = FlashArbExecutor.Hop(poolB.toId(), trade.poolBLimit);
        route = FlashArbExecutor.RouteTrade(trade.input, hops, trade.minAfterDonation, trade.deadline);
    }

    function _poolABaseGrowth() private view returns (uint256) {
        (uint256 growth0, uint256 growth1) = manager.getFeeGrowthInside(poolA.toId(), -6000, 6000);
        return baseFirst() ? growth0 : growth1;
    }

    function _limit(uint160 sqrtPrice, bool zeroForOne) private pure returns (uint160) {
        return uint160(uint256(sqrtPrice) * (zeroForOne ? 94 : 106) / 100);
    }
}

contract BaseIsCurrency0Test is FlashArbExecutorTest {
    function baseFirst() internal pure override returns (bool) {
        return true;
    }
}

contract BaseIsCurrency1Test is FlashArbExecutorTest {
    function baseFirst() internal pure override returns (bool) {
        return false;
    }
}

/// @dev Same route and state, with no donation, to isolate the LP's extra fee growth.
contract NoDonation is IUnlockCallback {
    using BalanceDeltaLibrary for BalanceDelta;
    using TransientStateLibrary for IPoolManager;

    IPoolManager private immutable manager;

    constructor(IPoolManager poolManager) {
        manager = poolManager;
    }

    function run(PoolKey memory a, PoolKey memory b, bool baseFirst, FlashArbExecutor.Trade memory trade)
        external
        returns (uint256)
    {
        return abi.decode(manager.unlock(abi.encode(a, b, baseFirst, trade)), (uint256));
    }

    function unlockCallback(bytes calldata payload) external returns (bytes memory) {
        require(msg.sender == address(manager));
        (PoolKey memory a, PoolKey memory b, bool baseFirst, FlashArbExecutor.Trade memory trade) =
            abi.decode(payload, (PoolKey, PoolKey, bool, FlashArbExecutor.Trade));
        BalanceDelta first = manager.swap(a, SwapParams(baseFirst, -int256(trade.input), trade.poolALimit), "");
        int128 intermediate = baseFirst ? first.amount1() : first.amount0();
        manager.swap(b, SwapParams(!baseFirst, -int256(intermediate), trade.poolBLimit), "");
        Currency base = baseFirst ? a.currency0 : a.currency1;
        int256 gross = manager.currencyDelta(address(this), base);
        require(gross > 0);
        manager.take(base, address(this), uint256(gross));
        return abi.encode(uint256(gross));
    }
}
