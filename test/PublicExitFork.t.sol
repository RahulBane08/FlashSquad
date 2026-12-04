// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "v4-core/src/types/BalanceDelta.sol";

struct MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

interface IMorphoFixture {
    function liquidate(
        MarketParams calldata market,
        address borrower,
        uint256 seizedAssets,
        uint256 repaidShares,
        bytes calldata callback
    ) external returns (uint256, uint256);
}

contract ForkFixture {
    using BalanceDeltaLibrary for BalanceDelta;
    IPoolManager private constant MANAGER = IPoolManager(0x498581fF718922c3f8e6A244956aF099B2652b2b);
    IMorphoFixture private constant MORPHO = IMorphoFixture(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    address private constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address private constant CBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address private immutable tester = msg.sender;
    uint256 private reserve;
    uint256 public output;
    uint256 public rebate;
    error BelowCostFloor();

    function run(uint256 floor) external returns (uint256 seized, uint256 paid) {
        require(msg.sender == tester);
        reserve = floor;
        MarketParams memory market = MarketParams(
            USDC, CBTC, 0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9, 0x46415998764C29aB2a25CbeA6254146D50D22687, 0.86e18
        );
        (seized, paid) =
            MORPHO.liquidate(market, 0x01B6d77100D680763536D079Da8B7A2D93DA30De, 0, 365_921_193_951_720, hex"01");
    }

    function onMorphoLiquidate(uint256 repaidAssets, bytes calldata) external {
        require(msg.sender == address(MORPHO));
        MANAGER.unlock(abi.encode(repaidAssets));
        require(IERC20(USDC).approve(address(MORPHO), repaidAssets));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(MANAGER));
        uint256 debt = abi.decode(data, (uint256));
        uint256 collateral = IERC20(CBTC).balanceOf(address(this));
        PoolKey memory key = PoolKey(Currency.wrap(USDC), Currency.wrap(CBTC), 500, 10, IHooks(address(0)));
        BalanceDelta changes =
            MANAGER.swap(key, SwapParams(false, -int256(collateral), TickMath.MAX_SQRT_PRICE - 1), "");
        require(int256(changes.amount1()) == -int256(collateral) && changes.amount0() > 0);
        output = uint256(int256(changes.amount0()));
        if (output <= debt + reserve) revert BelowCostFloor();
        rebate = (output - debt - reserve) * 4_000 / 10_000;
        MANAGER.donate(key, rebate, 0, "");
        MANAGER.take(key.currency0, address(this), output - rebate);
        MANAGER.sync(key.currency1);
        require(IERC20(CBTC).transfer(address(MANAGER), collateral));
        require(MANAGER.settle() == collateral);
        return "";
    }
}

contract PublicExitForkTest is Test {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;
    IPoolManager private constant MANAGER = IPoolManager(0x498581fF718922c3f8e6A244956aF099B2652b2b);
    IERC20 private constant USDC = IERC20(0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913);
    IERC20 private constant CBTC = IERC20(0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf);

    function setUp() public {
        string memory rpc = vm.envOr("BASE_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true, "Set BASE_FORK_RPC to run the historical fork replay");
            return;
        }
        vm.createSelectFork(rpc, bytes32(0x37b5915d43d898f8ade7e8b1f911cad23cde6bc4baaff69f9b23933fa7b96b0d));
    }

    function testLocalForkLiquidationAndDonation() public {
        ForkFixture fixture = new ForkFixture();
        assertEq(USDC.balanceOf(address(fixture)), 0);
        assertEq(CBTC.balanceOf(address(fixture)), 0);
        PoolKey memory key =
            PoolKey(Currency.wrap(address(USDC)), Currency.wrap(address(CBTC)), 500, 10, IHooks(address(0)));
        (uint256 feeGrowthBefore,) = MANAGER.getFeeGrowthGlobals(key.toId());
        uint256 beforeGas = gasleft();
        (uint256 seized, uint256 paid) = fixture.run(2_000_000);
        uint256 measured = beforeGas - gasleft();
        assertEq(seized, 855_045);
        assertEq(paid, 414_397_769);
        emit log_named_uint("Exit USDC", fixture.output());
        emit log_named_uint("Rebate USDC", fixture.rebate());
        emit log_named_uint("Executor remainder USDC", USDC.balanceOf(address(fixture)));
        assertGt(fixture.output(), paid + 2_000_000);
        assertEq(fixture.rebate(), (fixture.output() - paid - 2_000_000) * 4 / 10);
        assertEq(USDC.balanceOf(address(fixture)) + fixture.rebate() + paid, fixture.output());
        assertEq(CBTC.balanceOf(address(fixture)), 0);
        (uint256 feeGrowthAfter,) = MANAGER.getFeeGrowthGlobals(key.toId());
        assertGt(feeGrowthAfter, feeGrowthBefore);
        emit log_named_uint("Ungoverned fork call gas", measured);
    }

    function testLocalForkRejectsAboveAvailableSurplus() public {
        ForkFixture fixture = new ForkFixture();
        vm.expectRevert(ForkFixture.BelowCostFloor.selector);
        fixture.run(18_000_000);
        assertEq(USDC.balanceOf(address(fixture)), 0);
        assertEq(CBTC.balanceOf(address(fixture)), 0);
    }
}
