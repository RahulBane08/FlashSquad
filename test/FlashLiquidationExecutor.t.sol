// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {FixtureToken} from "../src/FixtureToken.sol";
import {FixtureLender} from "../src/FixtureLender.sol";
import {FlashLiquidationExecutor, LiquidationMarket} from "../src/FlashLiquidationExecutor.sol";

contract FlashLiquidationExecutorTest is Test {
    address private constant GOVERNED = address(1);
    address private constant SCOUT = address(2);
    address private constant RISK = address(3);
    address private constant EXEC = address(4);
    address private constant TREASURY = address(5);
    address private constant BORROWER = address(6);
    uint256 private constant DEBT = 1_000 ether;
    uint256 private constant SEIZED = 1_200 ether;
    uint256 private constant RESERVE = 10 ether;

    PoolManager private manager;
    FixtureToken private loan;
    FixtureToken private collateral;
    FixtureLender private lender;
    PoolModifyLiquidityTest private lp;
    FlashLiquidationExecutor private liquidator;
    FlashLiquidationExecutor.Trade private trade;

    function setUp() public {
        manager = new PoolManager(address(this));
        loan = new FixtureToken("DEMO_USDC", address(this));
        collateral = new FixtureToken("DEMO_CBTC", address(this));
        lender = new FixtureLender(loan, collateral, address(this));
        liquidator = new FlashLiquidationExecutor(
            manager,
            lender,
            GOVERNED,
            LiquidationMarket(address(loan), address(collateral), address(0), address(0), 0),
            FlashLiquidationExecutor.Recipients(SCOUT, RISK, EXEC, TREASURY),
            FlashLiquidationExecutor.SurplusSplit(7200, 1800, 1000)
        );
        (PoolKey memory sale, PoolKey memory alternative) = liquidator.poolKeys();
        uint160 price = uint160(1 << 96);
        manager.initialize(sale, price);
        manager.initialize(alternative, price);
        lp = new PoolModifyLiquidityTest(manager);
        loan.approve(address(lp), type(uint256).max);
        collateral.approve(address(lp), type(uint256).max);
        ModifyLiquidityParams memory position = ModifyLiquidityParams(-6000, 6000, 100_000 ether, bytes32(0));
        lp.modifyLiquidity(sale, position, "");
        lp.modifyLiquidity(alternative, position, "");
        collateral.approve(address(lender), SEIZED);
        lender.seed(BORROWER, DEBT, SEIZED);
        trade =
            FlashLiquidationExecutor.Trade(BORROWER, SEIZED, DEBT, 0, false, RESERVE, 100 ether, block.timestamp + 60);
    }

    function testRepaysDrawAndPaysLpsAgentsAndTreasury() public {
        trade.principal = DEBT + 25 ether;
        uint256 managerLoan = loan.balanceOf(address(manager));
        vm.prank(GOVERNED);
        FlashLiquidationExecutor.Settlement memory settled = liquidator.executeLiquidation(trade);

        uint256 each = settled.netSurplus * 6 / 100;
        assertEq(settled.debt, DEBT);
        assertEq(settled.collateral, SEIZED);
        assertEq(settled.sale - DEBT - RESERVE, settled.netSurplus);
        assertEq(settled.donation, settled.netSurplus * 72 / 100);
        assertEq(loan.balanceOf(SCOUT), each);
        assertEq(loan.balanceOf(RISK), each);
        assertEq(loan.balanceOf(EXEC), each + RESERVE);
        assertEq(loan.balanceOf(TREASURY) + settled.donation + 3 * each, settled.netSurplus);
        assertEq(loan.balanceOf(address(lender)), DEBT);
        assertEq(loan.balanceOf(address(manager)), managerLoan - settled.sale + settled.donation);
        assertEq(loan.balanceOf(address(liquidator)), 0);
        assertEq(collateral.balanceOf(address(liquidator)), 0);
        assertEq(loan.allowance(address(liquidator), address(lender)), 0);
    }

    function testDonationFollowsActiveLiquidity() public {
        (PoolKey memory sale,) = liquidator.poolKeys();
        ModifyLiquidityParams memory smaller = ModifyLiquidityParams(-6000, 6000, 50_000 ether, bytes32(uint256(1)));
        ModifyLiquidityParams memory inactive = ModifyLiquidityParams(1_000, 2_000, 10_000 ether, bytes32(uint256(2)));
        lp.modifyLiquidity(sale, smaller, "");
        lp.modifyLiquidity(sale, inactive, "");

        vm.prank(GOVERNED);
        uint256 donation = liquidator.executeLiquidation(trade).donation;
        assertGt(donation, 1 ether);

        smaller.liquidityDelta = 0;
        inactive.liquidityDelta = 0;
        uint256 largeRebate = _collectLoan(sale, ModifyLiquidityParams(-6000, 6000, 0, bytes32(0)));
        uint256 smallRebate = _collectLoan(sale, smaller);
        assertApproxEqAbs(largeRebate, smallRebate * 2, 1);
        assertApproxEqAbs(largeRebate + smallRebate, donation, 2);
        assertEq(_collectLoan(sale, inactive), 0);
    }

    function _collectLoan(PoolKey memory pool, ModifyLiquidityParams memory position) private returns (uint256) {
        uint256 beforeClaim = loan.balanceOf(address(this));
        lp.modifyLiquidity(pool, position, "");
        return loan.balanceOf(address(this)) - beforeClaim;
    }

    function testRollsBackPositionBelowMinimum() public {
        trade.minNetSurplus = 300 ether;
        vm.prank(GOVERNED);
        vm.expectRevert(FlashLiquidationExecutor.BelowMinimumSurplus.selector);
        liquidator.executeLiquidation(trade);
        assertEq(lender.debt(), DEBT);
        assertEq(collateral.balanceOf(address(lender)), SEIZED);
        assertEq(loan.balanceOf(TREASURY), 0);
    }

    function testRejectsDirectCallAndForgedCallback() public {
        vm.expectRevert(FlashLiquidationExecutor.Unauthorized.selector);
        liquidator.executeLiquidation(trade);
        vm.expectRevert(FlashLiquidationExecutor.Unauthorized.selector);
        liquidator.unlockCallback("");
    }

    function testRejectsAnArbitrageThatLosesMoney() public {
        trade.arbInput = 100 ether;
        vm.prank(GOVERNED);
        vm.expectRevert(FlashLiquidationExecutor.ArbitrageUnprofitable.selector);
        liquidator.executeLiquidation(trade);
        assertEq(lender.debt(), DEBT);
    }

    function testSettlesProfitableCycleInsideSameDraw() public {
        (, PoolKey memory alternative) = liquidator.poolKeys();
        PoolSwapTest swapRouter = new PoolSwapTest(manager);
        loan.approve(address(swapRouter), 10_000 ether);
        bool loanFirst = address(loan) < address(collateral);
        swapRouter.swap(
            alternative,
            SwapParams(loanFirst, -10_000 ether, loanFirst ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        trade.arbInput = 100 ether;
        trade.reverseCycle = true;
        vm.prank(GOVERNED);
        FlashLiquidationExecutor.Settlement memory result = liquidator.executeLiquidation(trade);
        assertGt(result.arbGain, 10 ether);
        assertEq(result.netSurplus, result.sale + result.arbGain - result.debt - RESERVE);
        assertEq(loan.balanceOf(address(liquidator)), 0);
        assertEq(collateral.balanceOf(address(liquidator)), 0);
    }
}
