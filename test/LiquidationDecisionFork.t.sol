// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {MarketParams, IMorphoFixture} from "./PublicExitFork.t.sol";

interface IV3QuoterFactory {
    function factory() external view returns (IV3FactoryFixture);
}

interface IV3FactoryFixture {
    function getPool(address token0, address token1, uint24 fee) external view returns (address);
}

interface IV3PoolFixture {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 limit, bytes calldata data)
        external returns (int256, int256);
}

contract AtomicArbFixture {
    IMorphoFixture private constant MORPHO = IMorphoFixture(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    IPoolManager private constant MANAGER = IPoolManager(0x498581fF718922c3f8e6A244956aF099B2652b2b);
    address private constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address private constant CBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address private constant WETH = 0x4200000000000000000000000000000000000006;
    IV3QuoterFactory private constant QUOTER = IV3QuoterFactory(0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a);
    uint256 private constant PRINCIPAL = 167_968_260_210;
    uint256 public output;
    uint256 public rebate;

    address private swapPool;
    address private immutable tester;
    constructor(address caller) { tester = caller; }
    error BelowCostFloor();

    function run(uint256 costFloor, uint256 size, uint256 route) external {
        require(msg.sender == tester);
        MANAGER.unlock(abi.encode(costFloor, size, route));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(MANAGER));
        uint256 principal = PRINCIPAL;
        MANAGER.take(Currency.wrap(USDC), address(this), principal);
        require(IERC20(USDC).approve(address(MORPHO), principal));
        MarketParams memory market = MarketParams(
            USDC, CBTC, 0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9, 0x46415998764C29aB2a25CbeA6254146D50D22687, 0.86e18
        );
        (uint256 first, uint256 debt1) =
            MORPHO.liquidate(market, 0x8A385E87a2182A2a1a6B70e6a8c7501A9C63c1Eb, 336_975_164, 0, "");
        (uint256 second, uint256 debt2) =
            MORPHO.liquidate(market, 0x9C02733df76eeb6982E036CF81f917AfC507e24E, 7_856_440, 0, "");
        require(first + second == 344_831_604 && debt1 + debt2 == principal);
        uint256 weth = _swap(CBTC, WETH, 500, first + second);
        uint256 saleOutput = _swap(WETH, USDC, 3000, weth);
        (uint256 costFloor, uint256 size, uint256 route) = abi.decode(data, (uint256, uint256, uint256));
        uint256 cycleOutput = size == 0 ? 0 : _cycle(size, route);
        output = saleOutput + cycleOutput - size;

        if (output <= principal + costFloor) revert BelowCostFloor();
        rebate = (output - principal - costFloor) * 72 / 100;
        MANAGER.donate(lpPool(), rebate, 0, "");
        MANAGER.sync(Currency.wrap(USDC));
        require(IERC20(USDC).transfer(address(MANAGER), principal + rebate));
        require(MANAGER.settle() == principal + rebate);
        return "";
    }

    function _cycle(uint256 size, uint256 route) private returns (uint256) {
        if (route == 0) return _swap(WETH, USDC, 500, _swap(USDC, WETH, 3000, size));
        if (route == 1) return _swap(WETH, USDC, 3000, _swap(USDC, WETH, 500, size));
        if (route == 2) {
            uint256 cbBtc = _swap(WETH, CBTC, 500, _swap(USDC, WETH, 3000, size));
            return _swap(CBTC, USDC, 500, cbBtc);
        }
        uint256 weth = _swap(CBTC, WETH, 500, _swap(USDC, CBTC, 500, size));
        return _swap(WETH, USDC, 3000, weth);
    }

    function _swap(address tokenIn, address tokenOut, uint24 fee, uint256 amount) private returns (uint256) {
        swapPool = QUOTER.factory().getPool(tokenIn, tokenOut, fee);
        bool zeroForOne = tokenIn < tokenOut;
        (int256 change0, int256 change1) = IV3PoolFixture(swapPool).swap(
            address(this),
            zeroForOne,
            int256(amount),
            zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1,
            abi.encode(tokenIn, zeroForOne, amount)
        );
        swapPool = address(0);
        int256 received = zeroForOne ? change1 : change0;
        require(received < 0);
        return uint256(-received);
    }

    function uniswapV3SwapCallback(int256 delta0, int256 delta1, bytes calldata data) external {
        require(msg.sender == swapPool);
        (address token, bool zeroForOne, uint256 input) = abi.decode(data, (address, bool, uint256));
        require((zeroForOne ? delta0 : delta1) == int256(input));
        require(IERC20(token).transfer(msg.sender, input));
    }

    function lpPool() public pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(USDC), Currency.wrap(CBTC), 500, 10, IHooks(address(0)));
    }
}

contract LiquidationDecisionForkTest is Test {
    IERC20 private constant USDC = IERC20(0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913);
    IERC20 private constant CBTC = IERC20(0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf);
    IERC20 private constant WETH = IERC20(0x4200000000000000000000000000000000000006);
    uint256 private constant PRINCIPAL = 167_968_260_210;

    bytes32 private constant FORK_TX = 0xd2a24b24e76e58fa1c93e89f831b19e32b02e50247ba83dc55c840d27381ae4e;
    uint256 private constant COST_RESERVE = 7_016_276_688;
    uint256 private constant BASELINE_OUTPUT = 175_036_076_481;

    event Comparison(bytes32 state, uint256 size, uint256 route, uint256 proceeds, uint256 debt, uint256 cost);

    function testHistoricalLiquidationDecision() public {
        string memory rpc = vm.envOr("BASE_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true, "Set BASE_FORK_RPC for historical comparisons");
            return;
        }
        vm.createSelectFork(rpc, FORK_TX);
        _useObservedOracle();
        uint256 snapshot = vm.snapshotState();

        AtomicArbFixture baseline = new AtomicArbFixture(address(this));
        uint256 gasBefore = gasleft();
        baseline.run(COST_RESERVE, 0, 0);
        uint256 baseGas = gasBefore - gasleft();
        assertEq(baseline.output(), BASELINE_OUTPUT);
        assertEq(baseline.rebate(), 37_108_499);
        assertTrue(vm.revertToState(snapshot));
        emit Comparison(FORK_TX, 0, 0, BASELINE_OUTPUT, PRINCIPAL, COST_RESERVE);

        uint256[7] memory sizes = [uint256(1e6), 10e6, 25e6, 100e6, 1_000e6, 5_000e6, 25_000e6];
        for (uint256 route; route < 4; ++route) {
            for (uint256 i; i < sizes.length; ++i) {
                AtomicArbFixture fixture = new AtomicArbFixture(address(this));
                gasBefore = gasleft();
                // Measure candidate proceeds even when the cycle falls below the economic cost reserve.
                fixture.run(0, sizes[i], route);
                uint256 used = gasBefore - gasleft();
                uint256 extraGas = used > baseGas ? used - baseGas : 0;
                // Historical gas price and ETH mark, expressed in USDC micros per million gas.
                uint256 extraCost = (extraGas * 23_176_551 + 999_999) / 1_000_000;
                uint256 proceeds = fixture.output();
                assertEq(USDC.balanceOf(address(fixture)) + fixture.rebate() + PRINCIPAL, proceeds);
                assertEq(CBTC.balanceOf(address(fixture)), 0);
                assertEq(WETH.balanceOf(address(fixture)), 0);
                assertTrue(vm.revertToState(snapshot));
                emit Comparison(FORK_TX, sizes[i], route, proceeds, PRINCIPAL, COST_RESERVE + extraCost);
            }
        }
    }

    function _useObservedOracle() private {
        vm.mockCall(
            0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9,
            abi.encodeWithSignature("price()"),
            abi.encode(uint256(0x17e8559ed71e4444558e37debb0000000))
        );
    }

}
