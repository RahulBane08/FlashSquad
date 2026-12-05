// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "v4-core/src/types/BalanceDelta.sol";

struct LiquidationMarket {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

interface ILiquidationLender {
    function liquidate(
        LiquidationMarket calldata market,
        address borrower,
        uint256 seizedAssets,
        uint256 repaidShares,
        bytes calldata data
    ) external returns (uint256 seized, uint256 repaid);
}

contract FlashLiquidationExecutor is IUnlockCallback {
    using SafeERC20 for IERC20;
    using BalanceDeltaLibrary for BalanceDelta;

    struct Trade {
        address borrower;
        uint256 seizedAssets;
        uint256 principal;
        uint256 arbInput;
        bool reverseCycle;
        uint256 costReserve;
        uint256 minNetSurplus;
        uint256 deadline;
    }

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

    struct Settlement {
        uint256 collateral;
        uint256 debt;
        uint256 sale;
        uint256 arbGain;
        uint256 netSurplus;
        uint256 donation;
    }

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidTrade();
    error InvalidFill();
    error BelowMinimumSurplus();
    error ArbitrageUnprofitable();

    event LiquidationSettled(
        address indexed borrower,
        uint256 principal,
        uint256 collateral,
        uint256 debt,
        uint256 sale,
        uint256 arbGain,
        uint256 netSurplus,
        uint256 lpDonation,
        uint256 costReserve,
        uint256 eachAgent,
        uint256 treasuryPayout
    );

    IPoolManager public immutable manager;
    ILiquidationLender public immutable lender;
    address public immutable governedAccount;
    IERC20 private immutable loanToken;
    IERC20 private immutable collateralToken;
    bool private immutable loanFirst;
    LiquidationMarket private market;
    Recipients public recipients;
    SurplusSplit public surplusSplit;

    constructor(
        IPoolManager poolManager,
        ILiquidationLender marketLender,
        address account,
        LiquidationMarket memory liquidationMarket,
        Recipients memory payout,
        SurplusSplit memory split
    ) {
        if (
            address(poolManager).code.length == 0 || address(marketLender).code.length == 0 || account == address(0)
                || liquidationMarket.loanToken.code.length == 0 || liquidationMarket.collateralToken.code.length == 0
                || liquidationMarket.loanToken == liquidationMarket.collateralToken || payout.scout == address(0)
                || payout.risk == address(0) || payout.executor == address(0) || payout.treasury == address(0)
                || split.lpBps == 0 || split.lpBps >= 10_000
                || uint256(split.lpBps) + split.agentsBps + split.treasuryBps != 10_000
        ) revert InvalidConfiguration();
        manager = poolManager;
        lender = marketLender;
        governedAccount = account;
        market = liquidationMarket;
        loanToken = IERC20(liquidationMarket.loanToken);
        collateralToken = IERC20(liquidationMarket.collateralToken);
        loanFirst = liquidationMarket.loanToken < liquidationMarket.collateralToken;
        recipients = payout;
        surplusSplit = split;
    }

    function marketId() external view returns (bytes32) {
        return keccak256(abi.encode(market));
    }

    function poolKeys() public view returns (PoolKey memory salePool, PoolKey memory otherPool) {
        Currency loan = Currency.wrap(address(loanToken));
        Currency collateral = Currency.wrap(address(collateralToken));
        (Currency first, Currency second) = loanFirst ? (loan, collateral) : (collateral, loan);
        return
            (PoolKey(first, second, 500, 10, IHooks(address(0))), PoolKey(first, second, 3000, 60, IHooks(address(0))));
    }

    function executeLiquidation(Trade calldata trade) external returns (Settlement memory result) {
        if (msg.sender != governedAccount) revert Unauthorized();
        if (
            trade.borrower == address(0) || trade.seizedAssets == 0 || trade.principal == 0
                || trade.principal > uint256(uint128(type(int128).max)) || trade.minNetSurplus == 0
                || block.timestamp > trade.deadline
        ) revert InvalidTrade();

        result = abi.decode(manager.unlock(abi.encode(trade)), (Settlement));
        uint256 each = result.netSurplus * surplusSplit.agentsBps / 30_000;
        uint256 treasury = result.netSurplus - result.donation - 3 * each;
        Recipients memory payout = recipients;
        if (each != 0) {
            loanToken.safeTransfer(payout.scout, each);
            loanToken.safeTransfer(payout.risk, each);
        }
        if (each + trade.costReserve != 0) loanToken.safeTransfer(payout.executor, each + trade.costReserve);
        if (treasury != 0) loanToken.safeTransfer(payout.treasury, treasury);

        emit LiquidationSettled(
            trade.borrower,
            trade.principal,
            result.collateral,
            result.debt,
            result.sale,
            result.arbGain,
            result.netSurplus,
            result.donation,
            trade.costReserve,
            each,
            treasury
        );
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert Unauthorized();
        Trade memory trade = abi.decode(data, (Trade));
        Currency loan = Currency.wrap(address(loanToken));
        Currency collateral = Currency.wrap(address(collateralToken));

        manager.take(loan, address(this), trade.principal);
        uint256 borrowedBalance = loanToken.balanceOf(address(this));
        uint256 collateralBefore = collateralToken.balanceOf(address(this));
        loanToken.forceApprove(address(lender), trade.principal);
        Settlement memory result;
        (result.collateral, result.debt) = lender.liquidate(market, trade.borrower, trade.seizedAssets, 0, "");
        loanToken.forceApprove(address(lender), 0);
        if (
            result.collateral != trade.seizedAssets || result.debt == 0 || result.debt > trade.principal
                || borrowedBalance - loanToken.balanceOf(address(this)) != result.debt
                || collateralToken.balanceOf(address(this)) - collateralBefore != result.collateral
        ) revert InvalidFill();
        (PoolKey memory salePool, PoolKey memory otherPool) = poolKeys();
        result.sale = _swap(salePool, !loanFirst, result.collateral);
        if (trade.arbInput != 0) {
            if (trade.arbInput > result.sale) revert InvalidTrade();
            (PoolKey memory buyPool, PoolKey memory sellPool) =
                trade.reverseCycle ? (salePool, otherPool) : (otherPool, salePool);
            uint256 amount = _swap(buyPool, loanFirst, trade.arbInput);
            uint256 recovered = _swap(sellPool, !loanFirst, amount);
            if (recovered <= trade.arbInput) revert ArbitrageUnprofitable();
            result.arbGain = recovered - trade.arbInput;
        }
        uint256 proceeds = result.sale + result.arbGain;
        if (proceeds <= result.debt || proceeds - result.debt < trade.costReserve) revert BelowMinimumSurplus();
        result.netSurplus = proceeds - result.debt - trade.costReserve;
        if (result.netSurplus < trade.minNetSurplus) revert BelowMinimumSurplus();
        result.donation = result.netSurplus * surplusSplit.lpBps / 10_000;
        if (result.donation != 0) {
            manager.donate(salePool, loanFirst ? result.donation : 0, loanFirst ? 0 : result.donation, "");
        }

        manager.sync(collateral);
        collateralToken.safeTransfer(address(manager), result.collateral);
        if (manager.settle() != result.collateral) revert InvalidFill();

        uint256 unused = trade.principal - result.debt;
        if (unused != 0) {
            manager.sync(loan);
            loanToken.safeTransfer(address(manager), unused);
            if (manager.settle() != unused) revert InvalidFill();
        }

        // Sale proceeds and unused principal cover the initial draw in the PoolManager delta.
        manager.take(loan, address(this), result.netSurplus - result.donation + trade.costReserve);
        return abi.encode(result);
    }

    function _swap(PoolKey memory key, bool zeroForOne, uint256 amount) private returns (uint256 output) {
        if (amount == 0 || amount > uint256(uint128(type(int128).max))) revert InvalidFill();
        BalanceDelta delta = manager.swap(
            key,
            SwapParams(
                zeroForOne, -int256(amount), zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            ),
            ""
        );
        int256 inputDelta = zeroForOne ? delta.amount0() : delta.amount1();
        int256 outputDelta = zeroForOne ? delta.amount1() : delta.amount0();
        if (inputDelta != -int256(amount) || outputDelta <= 0) revert InvalidFill();
        output = uint256(outputDelta);
    }
}
