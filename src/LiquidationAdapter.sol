// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ILiquidationLender, LiquidationMarket} from "./FlashLiquidationExecutor.sol";

interface ILiquidationAdapter {
    function assets() external view returns (IERC20 loan, IERC20 collateral);
    function liquidate(address borrower, uint256 amount, uint256 maxDebt)
        external
        returns (uint256 seized, uint256 repaid);
}

contract MorphoLiquidationAdapter is ILiquidationAdapter {
    using SafeERC20 for IERC20;

    error Unauthorized();
    error InvalidFill();

    address public immutable executor;
    ILiquidationLender public immutable lender;
    LiquidationMarket private market;

    constructor(address settlementExecutor, ILiquidationLender morpho, LiquidationMarket memory params) {
        executor = settlementExecutor;
        lender = morpho;
        market = params;
    }

    function assets() public view virtual returns (IERC20 loan, IERC20 collateral) {
        return (IERC20(market.loanToken), IERC20(market.collateralToken));
    }

    function marketId() external view returns (bytes32) {
        return keccak256(abi.encode(market));
    }

    function liquidate(address borrower, uint256 amount, uint256 maxDebt)
        external
        returns (uint256 seized, uint256 repaid)
    {
        if (msg.sender != executor) revert Unauthorized();
        IERC20 loan = IERC20(market.loanToken);
        IERC20 collateral = IERC20(market.collateralToken);
        uint256 loanBefore = loan.balanceOf(address(this));
        uint256 collateralBefore = collateral.balanceOf(address(this));
        loan.safeTransferFrom(executor, address(this), maxDebt);
        if (loan.balanceOf(address(this)) != loanBefore + maxDebt) revert InvalidFill();
        loan.forceApprove(address(lender), maxDebt);
        (seized, repaid) = lender.liquidate(market, borrower, amount, 0, "");
        loan.forceApprove(address(lender), 0);
        if (
            seized != amount || repaid == 0 || repaid > maxDebt
                || loan.balanceOf(address(this)) != loanBefore + maxDebt - repaid
                || collateral.balanceOf(address(this)) != collateralBefore + seized
        ) revert InvalidFill();
        if (repaid < maxDebt) loan.safeTransfer(executor, maxDebt - repaid);
        seized = _deliverCollateral(collateral, seized);
    }

    function _deliverCollateral(IERC20 collateral, uint256 seized) internal virtual returns (uint256) {
        collateral.safeTransfer(executor, seized);
        return seized;
    }
}
