// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {FlashLiquidationExecutor, ILiquidationLender, LiquidationMarket} from "../src/FlashLiquidationExecutor.sol";
import {MorphoLiquidationAdapter} from "../src/LiquidationAdapter.sol";
import {ModularLiquidationExecutor} from "../src/ModularLiquidationExecutor.sol";

interface ICohortMarketReader {
    function idToMarketParams(bytes32 marketId) external view returns (LiquidationMarket memory);
}

contract MorphoCohortForkTest is Test {
    address private constant MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    IPoolManager private constant MANAGER = IPoolManager(0x498581fF718922c3f8e6A244956aF099B2652b2b);
    address private constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address private constant CBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    bytes32 private constant MARKET_ID = 0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836;

    function testCohortFirstPositiveQuoteSettlesAtParent() public {
        _check(
            66_381_725,
            0xab42752189e330a7bd3F60Ba5e479CF3eDcA2E02,
            25_183_842,
            10_362_020_096,
            3000,
            60,
            10_579_475_499,
            59_936_435
        );
    }

    function testCohortSecondPositiveQuoteSettlesAtParent() public {
        _check(
            66_381_726,
            0x22761D7a0CC9C3C289873f27dBE879B6859BBC05,
            10_003_233,
            4_115_881_039,
            500,
            10,
            4_172_970_334,
            45_898_312
        );
    }

    function _check(
        uint256 parentBlock,
        address borrower,
        uint256 seized,
        uint256 debt,
        uint24 fee,
        int24 tickSpacing,
        uint256 quotedOutput,
        uint256 modeledCosts
    ) private {
        string memory rpc = vm.envOr("BASE_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true, "Set BASE_FORK_RPC to replay the observed Morpho positions");
            return;
        }
        vm.createSelectFork(rpc, parentBlock);
        assertEq(block.chainid, 8453);
        LiquidationMarket memory market = ICohortMarketReader(MORPHO).idToMarketParams(MARKET_ID);
        assertEq(market.loanToken, USDC);
        assertEq(market.collateralToken, CBTC);
        PoolKey memory pool = PoolKey(Currency.wrap(USDC), Currency.wrap(CBTC), fee, tickSpacing, IHooks(address(0)));
        ModularLiquidationExecutor desk = new ModularLiquidationExecutor(
            MANAGER,
            address(this),
            FlashLiquidationExecutor.Recipients(address(1), address(2), address(3), address(4)),
            address(5)
        );
        MorphoLiquidationAdapter adapter =
            new MorphoLiquidationAdapter(address(desk), ILiquidationLender(MORPHO), market);
        desk.registerStrategy(MARKET_ID, adapter, pool);
        desk.setPoolPermission(MARKET_ID, pool, true);
        desk.updateSplit(MARKET_ID, FlashLiquidationExecutor.SurplusSplit(8000, 1500, 500));

        ModularLiquidationExecutor.Step[] memory steps = new ModularLiquidationExecutor.Step[](1);
        steps[0] = ModularLiquidationExecutor.Step(pool, false, 0, quotedOutput, 0);
        assertEq(IERC20(USDC).balanceOf(address(desk)), 0);
        ModularLiquidationExecutor.Settlement memory result = desk.executePlan(
            ModularLiquidationExecutor.Plan({
                strategyId: MARKET_ID,
                version: desk.strategy(MARKET_ID).version,
                borrower: borrower,
                liquidationAmount: seized,
                minCollateral: seized,
                principal: debt + debt / 1000 + 1,
                costReserve: modeledCosts,
                minNetSurplus: 1,
                deadline: block.timestamp + 60,
                steps: steps,
                sniperWon: false
            })
        );
        assertEq(result.collateral, seized);
        assertEq(result.debt + result.netSurplus + modeledCosts, quotedOutput);
        assertEq(result.donation, result.netSurplus * 8000 / 10_000);
        assertEq(IERC20(USDC).balanceOf(address(desk)), 0);
        assertEq(IERC20(CBTC).balanceOf(address(desk)), 0);
        assertEq(IERC20(USDC).balanceOf(address(adapter)), 0);
        emit log_named_uint("Repayment in USDC micros", result.debt);
        emit log_named_uint("Surplus after modeled operating cost in USDC micros", result.netSurplus);
        emit log_named_uint("LP donation in USDC micros", result.donation);
    }
}
