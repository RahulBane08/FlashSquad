// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MorphoVaultLiquidationAdapter} from "../src/MorphoVaultLiquidationAdapter.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {FixtureToken} from "../src/FixtureToken.sol";
import {FixtureLender} from "../src/FixtureLender.sol";
import {FlashLiquidationExecutor, LiquidationMarket} from "../src/FlashLiquidationExecutor.sol";
import {MorphoLiquidationAdapter} from "../src/LiquidationAdapter.sol";
import {AaveV3LiquidationAdapter, IAaveV3LiquidationPool} from "../src/AaveV3LiquidationAdapter.sol";
import {ModularLiquidationExecutor} from "../src/ModularLiquidationExecutor.sol";

contract ModularLiquidationExecutorTest is Test {
    bytes32 private constant A = keccak256("A");
    bytes32 private constant B = keccak256("B");
    address private constant GOVERNED = address(0xCAFE);
    address private constant SCOUT = address(0x123);
    address private constant RISK = address(0x234);
    address private constant EXEC = address(0x345);
    address private constant TREASURY = address(0x456);
    address private constant SNIPER = address(0x678);
    address private constant BORROWER = address(0x567);
    uint256 private constant DEBT = 1000 ether;
    uint256 private constant SEIZED = 1200 ether;
    uint256 private constant RESERVE = 10 ether;

    PoolManager private manager;
    FixtureToken private loan;
    FixtureToken private collateral;
    FixtureLender private lender;
    MorphoLiquidationAdapter private adapter;
    ModularLiquidationExecutor private desk;
    PoolKey private sale;
    PoolKey private other;
    bool private loanFirst;

    function setUp() public {
        manager = new PoolManager(address(this));
        loan = new FixtureToken("DEMO_USDC", address(this));
        collateral = new FixtureToken("DEMO_CBTC", address(this));
        lender = new FixtureLender(loan, collateral, address(this));
        desk = new ModularLiquidationExecutor(
            manager, GOVERNED, FlashLiquidationExecutor.Recipients(SCOUT, RISK, EXEC, TREASURY), SNIPER
        );
        adapter = new MorphoLiquidationAdapter(
            address(desk), lender, LiquidationMarket(address(loan), address(collateral), address(0), address(0), 0)
        );
        loanFirst = address(loan) < address(collateral);
        Currency first = Currency.wrap(loanFirst ? address(loan) : address(collateral));
        Currency second = Currency.wrap(loanFirst ? address(collateral) : address(loan));
        sale = PoolKey(first, second, 500, 10, IHooks(address(0)));
        other = PoolKey(first, second, 3000, 60, IHooks(address(0)));
        manager.initialize(sale, uint160(1 << 96));
        manager.initialize(other, uint160(1 << 96));
        PoolModifyLiquidityTest lp = new PoolModifyLiquidityTest(manager);
        loan.approve(address(lp), type(uint256).max);
        collateral.approve(address(lp), type(uint256).max);
        ModifyLiquidityParams memory position = ModifyLiquidityParams(-6000, 6000, 100_000 ether, bytes32(0));
        lp.modifyLiquidity(sale, position, "");
        lp.modifyLiquidity(other, position, "");
        vm.startPrank(GOVERNED);
        desk.registerStrategy(A, adapter, sale);
        desk.registerStrategy(B, adapter, sale);
        desk.setPoolPermission(A, sale, true);
        desk.setPoolPermission(B, sale, true);
        desk.setPoolPermission(A, other, true);
        vm.stopPrank();
        collateral.approve(address(lender), type(uint256).max);
        lender.seed(BORROWER, DEBT, SEIZED);
    }

    function testUpdatesOnlyOneStrategyAndRejectsOldPlan() public {
        ModularLiquidationExecutor.Plan memory old = _plan(A, 1);
        ModularLiquidationExecutor.Plan memory independent = _plan(B, 1);
        vm.prank(GOVERNED);
        desk.updateSplit(A, FlashLiquidationExecutor.SurplusSplit(8000, 1500, 500));
        vm.prank(GOVERNED);
        vm.expectRevert(
            abi.encodeWithSelector(ModularLiquidationExecutor.StalePolicy.selector, old.version, old.version + 1)
        );
        desk.executePlan(old);
        assertEq(lender.debt(), DEBT);
        _check(8000, 1500, _plan(A, 1));

        lender.seed(BORROWER, DEBT, SEIZED);
        assertEq(desk.strategy(B).version, independent.version);
        _check(7200, 1800, independent);
    }

    function testReusesDrawForThreeLegRoute() public {
        PoolSwapTest router = new PoolSwapTest(manager);
        loan.approve(address(router), 10_000 ether);
        router.swap(
            other,
            SwapParams(loanFirst, -10_000 ether, loanFirst ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        ModularLiquidationExecutor.Plan memory plan = _plan(A, 3);
        plan.steps[1] = ModularLiquidationExecutor.Step(sale, loanFirst, 100 ether, 1, 0);
        plan.steps[2] = ModularLiquidationExecutor.Step(other, !loanFirst, 0, 110 ether, 0);
        _check(7200, 1800, plan);
    }

    function testPaysTheScoutShareToTheSniperOnlyWhenTheSniperWon() public {
        ModularLiquidationExecutor.Plan memory plan = _plan(A, 1);
        plan.sniperWon = true;
        vm.expectEmit(true, true, false, false, address(desk));
        emit ModularLiquidationExecutor.SniperPaid(A, SNIPER, 0);
        _check(7200, 1800, plan);
        assertGt(loan.balanceOf(SNIPER), 0);
    }

    function testRejectsAMissingSniperOrOneThatIsTheScout() public {
        FlashLiquidationExecutor.Recipients memory payees =
            FlashLiquidationExecutor.Recipients(SCOUT, RISK, EXEC, TREASURY);
        vm.expectRevert(ModularLiquidationExecutor.InvalidConfiguration.selector);
        new ModularLiquidationExecutor(manager, GOVERNED, payees, address(0));
        vm.expectRevert(ModularLiquidationExecutor.InvalidConfiguration.selector);
        new ModularLiquidationExecutor(manager, GOVERNED, payees, SCOUT);
        assertEq(new ModularLiquidationExecutor(manager, GOVERNED, payees, SNIPER).sniper(), SNIPER);
    }

    function testRollsBackOnBadStepOutputAndProfitFloor() public {
        ModularLiquidationExecutor.Plan memory plan = _plan(A, 1);
        plan.steps[0].minOut = 2_000 ether;
        vm.prank(GOVERNED);
        vm.expectRevert(ModularLiquidationExecutor.InvalidFill.selector);
        desk.executePlan(plan);

        plan.steps[0].minOut = 1;
        plan.minNetSurplus = 500 ether;
        vm.prank(GOVERNED);
        vm.expectRevert(ModularLiquidationExecutor.BelowMinimumSurplus.selector);
        desk.executePlan(plan);
        assertEq(lender.debt(), DEBT);
        assertEq(collateral.balanceOf(address(lender)), SEIZED);
        assertEq(loan.balanceOf(TREASURY), 0);
    }

    function testRejectsWrongActorsBadSplitAndForgedCallback() public {
        vm.expectRevert(ModularLiquidationExecutor.Unauthorized.selector);
        desk.updateSplit(A, FlashLiquidationExecutor.SurplusSplit(8000, 1500, 500));
        vm.prank(GOVERNED);
        vm.expectRevert(ModularLiquidationExecutor.InvalidConfiguration.selector);
        desk.updateSplit(A, FlashLiquidationExecutor.SurplusSplit(8000, 1500, 501));
        bytes memory forged = abi.encode(_plan(A, 1));
        vm.prank(address(manager));
        vm.expectRevert(ModularLiquidationExecutor.Unauthorized.selector);
        desk.unlockCallback(forged);
        vm.expectRevert(MorphoLiquidationAdapter.Unauthorized.selector);
        adapter.liquidate(BORROWER, SEIZED, DEBT);
    }

    function testRejectsPoolOutsideStrategyAndExpiredPlan() public {
        ModularLiquidationExecutor.Plan memory plan = _plan(B, 1);
        plan.steps[0].pool = other;
        vm.prank(GOVERNED);
        vm.expectPartialRevert(ModularLiquidationExecutor.PoolNotApproved.selector);
        desk.executePlan(plan);
        plan = _plan(A, 1);
        vm.warp(plan.deadline);
        vm.prank(GOVERNED);
        vm.expectRevert(ModularLiquidationExecutor.InvalidPlan.selector);
        desk.executePlan(plan);
    }

    function testAddsAaveAdapterWithoutChangingTheExecutor() public {
        AavePoolFixture pool = new AavePoolFixture(loan, collateral, BORROWER);
        AaveV3LiquidationAdapter aave = new AaveV3LiquidationAdapter(address(desk), pool, loan, collateral);
        collateral.transfer(address(pool), SEIZED);
        bytes32 id = keccak256("Aave");
        vm.startPrank(GOVERNED);
        desk.registerStrategy(id, aave, sale);
        desk.setPoolPermission(id, sale, true);
        vm.stopPrank();
        ModularLiquidationExecutor.Plan memory plan = _plan(id, 1);
        // The pool repays only its configured debt even when the requested amount is higher.
        plan.liquidationAmount = DEBT + 10 ether;
        vm.prank(GOVERNED);
        ModularLiquidationExecutor.Settlement memory result = desk.executePlan(plan);
        assertEq(result.debt, DEBT);
        assertEq(result.collateral, SEIZED);
        assertEq(result.donation, result.netSurplus * 72 / 100);
        assertEq(loan.balanceOf(address(pool)), DEBT);
        assertEq(loan.balanceOf(address(desk)), 0);
        assertEq(loan.balanceOf(address(aave)), 0);
        assertEq(collateral.balanceOf(address(aave)), 0);
        assertEq(loan.allowance(address(aave), address(pool)), 0);
        assertEq(lender.debt(), DEBT);
    }

    function testRedeemsSeizedVaultSharesBeforeSellingThroughSameExecutor() public {
        VaultFixture vault = new VaultFixture(collateral);
        collateral.approve(address(vault), 600 ether);
        uint256 shares = vault.deposit(600 ether, address(this));
        collateral.transfer(address(vault), 600 ether);
        uint256 underlying = vault.previewRedeem(shares);
        assertGt(underlying, shares);
        FixtureLender vaultLender = new FixtureLender(loan, vault, address(this));
        vault.approve(address(vaultLender), shares);
        vaultLender.seed(BORROWER, DEBT, shares);
        MorphoVaultLiquidationAdapter vaultAdapter = new MorphoVaultLiquidationAdapter(
            address(desk), vaultLender, LiquidationMarket(address(loan), address(vault), address(0), address(0), 0)
        );
        bytes32 id = keccak256("Vault");
        vm.startPrank(GOVERNED);
        desk.registerStrategy(id, vaultAdapter, sale);
        desk.setPoolPermission(id, sale, true);
        vm.stopPrank();
        ModularLiquidationExecutor.Plan memory plan = _plan(id, 1);
        plan.liquidationAmount = shares;
        plan.minCollateral = underlying + 1;
        vm.prank(GOVERNED);
        vm.expectRevert(ModularLiquidationExecutor.InvalidFill.selector);
        desk.executePlan(plan);
        assertEq(vaultLender.debt(), DEBT);
        plan.minCollateral = underlying;
        vm.prank(GOVERNED);
        ModularLiquidationExecutor.Settlement memory result = desk.executePlan(plan);
        assertEq(result.collateral, underlying);
        assertEq(result.debt, DEBT);
        assertEq(vault.balanceOf(address(vaultAdapter)), 0);
        assertEq(vault.balanceOf(address(desk)), 0);
        assertEq(collateral.balanceOf(address(desk)), 0);
        assertEq(loan.balanceOf(address(desk)), 0);
    }

    function testDoesNotSpendExistingExecutorBalances() public {
        loan.transfer(address(desk), 100 ether);
        collateral.transfer(address(desk), 200 ether);
        ModularLiquidationExecutor.Plan memory plan = _plan(A, 1);
        plan.steps[0].amountIn = SEIZED + 1;
        vm.prank(GOVERNED);
        vm.expectRevert(ModularLiquidationExecutor.InvalidFill.selector);
        desk.executePlan(plan);
        assertEq(loan.balanceOf(address(desk)), 100 ether);
        assertEq(collateral.balanceOf(address(desk)), 200 ether);
    }

    function _plan(bytes32 id, uint256 stepCount) private view returns (ModularLiquidationExecutor.Plan memory plan) {
        plan = ModularLiquidationExecutor.Plan(
            id,
            desk.strategy(id).version,
            BORROWER,
            SEIZED,
            SEIZED,
            DEBT + 25 ether,
            RESERVE,
            100 ether,
            block.timestamp + 60,
            new ModularLiquidationExecutor.Step[](stepCount),
            false
        );
        plan.steps[0] = ModularLiquidationExecutor.Step(sale, !loanFirst, 0, 1, 0);
    }

    function _check(uint256 lpBps, uint256 agentBps, ModularLiquidationExecutor.Plan memory plan) private {
        uint256 scoutBefore = loan.balanceOf(SCOUT);
        uint256 sniperBefore = loan.balanceOf(SNIPER);
        uint256 riskBefore = loan.balanceOf(RISK);
        uint256 execBefore = loan.balanceOf(EXEC);
        uint256 treasuryBefore = loan.balanceOf(TREASURY);
        vm.prank(GOVERNED);
        ModularLiquidationExecutor.Settlement memory result = desk.executePlan(plan);
        uint256 each = result.netSurplus * agentBps / 30_000;
        assertEq(result.debt, DEBT);
        assertEq(result.collateral, SEIZED);
        assertEq(result.donation, result.netSurplus * lpBps / 10_000);
        assertEq(loan.balanceOf(SCOUT) - scoutBefore, plan.sniperWon ? 0 : each);
        assertEq(loan.balanceOf(SNIPER) - sniperBefore, plan.sniperWon ? each : 0);
        assertEq(loan.balanceOf(RISK) - riskBefore, each);
        assertEq(loan.balanceOf(EXEC) - execBefore, each + RESERVE);
        assertEq(loan.balanceOf(TREASURY) - treasuryBefore, result.netSurplus - result.donation - 3 * each);
        assertEq(loan.balanceOf(address(desk)), 0);
        assertEq(collateral.balanceOf(address(desk)), 0);
        assertEq(loan.balanceOf(address(adapter)), 0);
        assertEq(collateral.balanceOf(address(adapter)), 0);
        assertEq(loan.allowance(address(desk), address(adapter)), 0);
        assertEq(loan.allowance(address(adapter), address(lender)), 0);
    }
}

contract AavePoolFixture is IAaveV3LiquidationPool {
    FixtureToken private immutable loan;
    FixtureToken private immutable collateral;
    address private immutable borrower;

    constructor(FixtureToken loanToken, FixtureToken collateralToken, address account) {
        loan = loanToken;
        collateral = collateralToken;
        borrower = account;
    }

    function liquidationCall(
        address collateralAsset,
        address debtAsset,
        address account,
        uint256 amount,
        bool receiveAToken
    ) external {
        require(collateralAsset == address(collateral) && debtAsset == address(loan) && borrower == account);
        require(amount >= 1000 ether && !receiveAToken);
        require(loan.transferFrom(msg.sender, address(this), 1000 ether));
        require(collateral.transfer(msg.sender, 1200 ether));
    }
}

contract VaultFixture is ERC4626 {
    constructor(IERC20 asset) ERC20("Fixture Vault Shares", "FV") ERC4626(asset) {}
}
