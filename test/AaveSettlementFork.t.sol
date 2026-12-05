// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {AaveV3LiquidationAdapter, IAaveV3LiquidationPool} from "../src/AaveV3LiquidationAdapter.sol";
import {FlashLiquidationExecutor} from "../src/FlashLiquidationExecutor.sol";
import {ModularLiquidationExecutor} from "../src/ModularLiquidationExecutor.sol";

interface IAaveForkViews {
    function getUserAccountData(address borrower)
        external
        view
        returns (uint256, uint256, uint256, uint256, uint256, uint256);
}

interface IAaveForkOracle {
    function getAssetPrice(address asset) external view returns (uint256);
}

contract AaveSettlementForkTest is Test {
    address private constant AAVE = 0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27;
    address private constant ORACLE = 0x943b0dE18d4abf4eF02A85912F8fc07684C141dF;
    address private constant BORROWER = 0x35E492D15DdC6F183eba9F605d2d55C33fbA7679;
    IERC20 private constant LOAN = IERC20(0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f);
    IERC20 private constant COLLATERAL = IERC20(0x4200000000000000000000000000000000000006);
    uint256 private constant DEBT = 52_078_250;
    uint256 private constant SEIZED = 47_624_530_686_501_390;
    bytes32 private constant STRATEGY = keccak256("Aave Base Sepolia fork");

    function testSettlesOfficialAavePositionThroughV4() public {
        string memory rpc = vm.envOr("BASE_SEPOLIA_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true, "Set BASE_SEPOLIA_FORK_RPC to run the Aave settlement fork");
            return;
        }
        vm.createSelectFork(rpc, 67_681_898);
        assertEq(block.chainid, 84532);
        (, uint256 originalDebt,,,, uint256 health) = IAaveForkViews(AAVE).getUserAccountData(BORROWER);
        assertGt(health, 1e18);

        PoolManager manager = new PoolManager(address(this));
        PoolKey memory sale = _seedExitPool(manager);
        ModularLiquidationExecutor desk = new ModularLiquidationExecutor(
            manager, address(this), FlashLiquidationExecutor.Recipients(address(1), address(2), address(3), address(4))
        );
        AaveV3LiquidationAdapter adapter =
            new AaveV3LiquidationAdapter(address(desk), IAaveV3LiquidationPool(AAVE), LOAN, COLLATERAL);
        desk.registerStrategy(STRATEGY, adapter, sale);
        desk.setPoolPermission(STRATEGY, sale, true);

        uint256 price = IAaveForkOracle(ORACLE).getAssetPrice(address(COLLATERAL));
        // A controlled shock to the forked oracle makes the position eligible for the real Pool implementation.
        vm.mockCall(
            ORACLE, abi.encodeCall(IAaveForkOracle.getAssetPrice, (address(COLLATERAL))), abi.encode(price * 4 / 5)
        );
        (,,,,, health) = IAaveForkViews(AAVE).getUserAccountData(BORROWER);
        assertLt(health, 1e18);

        ModularLiquidationExecutor.Step[] memory steps = new ModularLiquidationExecutor.Step[](1);
        steps[0] = ModularLiquidationExecutor.Step(sale, true, 0, 60e6, 0);
        ModularLiquidationExecutor.Plan memory plan = ModularLiquidationExecutor.Plan({
            strategyId: STRATEGY,
            version: desk.strategy(STRATEGY).version,
            borrower: BORROWER,
            liquidationAmount: DEBT,
            minCollateral: SEIZED,
            principal: DEBT,
            costReserve: 1e6,
            minNetSurplus: 5e6,
            deadline: block.timestamp + 60,
            steps: steps
        });
        assertEq(LOAN.balanceOf(address(desk)), 0);
        plan.minNetSurplus = 100e6;
        vm.expectRevert(ModularLiquidationExecutor.BelowMinimumSurplus.selector);
        desk.executePlan(plan);
        (, uint256 debtAfterRejection,,,,) = IAaveForkViews(AAVE).getUserAccountData(BORROWER);
        assertEq(debtAfterRejection, originalDebt);

        plan.minNetSurplus = 5e6;
        ModularLiquidationExecutor.Settlement memory result = desk.executePlan(plan);
        assertEq(result.debt, DEBT);
        assertEq(result.collateral, SEIZED);
        assertGe(result.netSurplus, plan.minNetSurplus);
        assertEq(result.donation, result.netSurplus * 72 / 100);
        (, uint256 debtAfter,,,,) = IAaveForkViews(AAVE).getUserAccountData(BORROWER);
        assertEq(debtAfter, 0);
        assertEq(LOAN.balanceOf(address(desk)), 0);
        assertEq(LOAN.balanceOf(address(adapter)), 0);
        assertEq(COLLATERAL.balanceOf(address(desk)), 0);
        assertEq(COLLATERAL.balanceOf(address(adapter)), 0);
        assertEq(LOAN.allowance(address(adapter), AAVE), 0);
        emit log_named_uint("LP donation in test USDC base units", result.donation);
    }

    function _seedExitPool(PoolManager manager) private returns (PoolKey memory sale) {
        sale = PoolKey(Currency.wrap(address(COLLATERAL)), Currency.wrap(address(LOAN)), 500, 10, IHooks(address(0)));
        // Token units make 1 WETH to 1,400 test USDC equivalent to 1,400e6 / 1e18.
        manager.initialize(sale, uint160(Math.sqrt((uint256(1_400e6) << 192) / 1 ether)));
        PoolModifyLiquidityTest lp = new PoolModifyLiquidityTest(manager);
        deal(address(COLLATERAL), address(this), 1000 ether);
        deal(address(LOAN), address(this), 1_000_000e6);
        assertTrue(COLLATERAL.approve(address(lp), type(uint256).max));
        assertTrue(LOAN.approve(address(lp), type(uint256).max));
        lp.modifyLiquidity(sale, ModifyLiquidityParams(-210_000, -195_000, 1e16, bytes32(0)), "");
    }
}
