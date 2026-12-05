// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ILiquidationAdapter} from "./LiquidationAdapter.sol";

interface IAaveV3LiquidationPool {
    function liquidationCall(
        address collateral,
        address debt,
        address borrower,
        uint256 debtToCover,
        bool receiveAToken
    ) external;
}

contract AaveV3LiquidationAdapter is ILiquidationAdapter {
    using SafeERC20 for IERC20;

    error Unauthorized();
    error InvalidFill();

    address public immutable executor;
    IAaveV3LiquidationPool public immutable pool;
    IERC20 private immutable loanToken;
    IERC20 private immutable collateralToken;

    constructor(address settlementExecutor, IAaveV3LiquidationPool aavePool, IERC20 loan, IERC20 collateral) {
        executor = settlementExecutor;
        pool = aavePool;
        loanToken = loan;
        collateralToken = collateral;
    }

    function assets() external view returns (IERC20 loan, IERC20 collateral) {
        return (loanToken, collateralToken);
    }

    function liquidate(address borrower, uint256 debtToCover, uint256 maxDebt)
        external
        returns (uint256 seized, uint256 repaid)
    {
        if (msg.sender != executor) revert Unauthorized();
        if (debtToCover == 0 || debtToCover > maxDebt) revert InvalidFill();
        uint256 loanBefore = loanToken.balanceOf(address(this));
        uint256 collateralBefore = collateralToken.balanceOf(address(this));
        loanToken.safeTransferFrom(executor, address(this), debtToCover);
        if (loanToken.balanceOf(address(this)) != loanBefore + debtToCover) revert InvalidFill();
        loanToken.forceApprove(address(pool), debtToCover);
        pool.liquidationCall(address(collateralToken), address(loanToken), borrower, debtToCover, false);
        loanToken.forceApprove(address(pool), 0);
        uint256 loanAfter = loanToken.balanceOf(address(this));
        if (loanAfter < loanBefore || loanAfter >= loanBefore + debtToCover) revert InvalidFill();
        repaid = loanBefore + debtToCover - loanAfter;
        seized = collateralToken.balanceOf(address(this)) - collateralBefore;
        if (seized == 0) revert InvalidFill();
        if (loanAfter != loanBefore) loanToken.safeTransfer(executor, loanAfter - loanBefore);
        collateralToken.safeTransfer(executor, seized);
    }
}
