// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ILiquidationLender, LiquidationMarket} from "./FlashLiquidationExecutor.sol";

/// @notice Seeded position used only for the deterministic demo.
contract FixtureLender is ILiquidationLender {
    using SafeERC20 for IERC20;

    address public immutable operator;
    IERC20 public immutable loan;
    IERC20 public immutable collateral;
    address public borrower;
    uint256 public debt;
    uint256 public seized;
    error InvalidPosition();

    constructor(IERC20 loanToken, IERC20 collateralToken, address fixtureOperator) {
        operator = fixtureOperator;
        loan = loanToken;
        collateral = collateralToken;
    }

    function seed(address account, uint256 repaid, uint256 collateralAmount) external {
        if (msg.sender != operator || account == address(0) || debt != 0 || repaid == 0 || collateralAmount == 0) {
            revert InvalidPosition();
        }
        borrower = account;
        debt = repaid;
        seized = collateralAmount;
        collateral.safeTransferFrom(msg.sender, address(this), collateralAmount);
    }

    function liquidate(
        LiquidationMarket calldata market,
        address account,
        uint256 amount,
        uint256 shares,
        bytes calldata data
    ) external returns (uint256, uint256) {
        if (
            account != borrower || amount != seized || debt == 0 || shares != 0 || data.length != 0
                || market.loanToken != address(loan) || market.collateralToken != address(collateral)
        ) revert InvalidPosition();
        uint256 principal = debt;
        debt = 0;
        seized = 0;
        loan.safeTransferFrom(msg.sender, address(this), principal);
        collateral.safeTransfer(msg.sender, amount);
        return (amount, principal);
    }
}
