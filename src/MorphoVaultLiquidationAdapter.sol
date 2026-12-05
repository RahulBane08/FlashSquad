// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {ILiquidationLender, LiquidationMarket} from "./FlashLiquidationExecutor.sol";
import {MorphoLiquidationAdapter} from "./LiquidationAdapter.sol";

contract MorphoVaultLiquidationAdapter is MorphoLiquidationAdapter {
    IERC4626 public immutable vault;
    IERC20 private immutable underlying;

    constructor(address executor, ILiquidationLender morpho, LiquidationMarket memory params)
        MorphoLiquidationAdapter(executor, morpho, params)
    {
        vault = IERC4626(params.collateralToken);
        underlying = IERC20(vault.asset());
    }

    function assets() public view override returns (IERC20 loan, IERC20 collateral) {
        (loan,) = super.assets();
        return (loan, underlying);
    }

    function _deliverCollateral(IERC20, uint256 shares) internal override returns (uint256) {
        if (vault.maxRedeem(address(this)) < shares) revert InvalidFill();
        return vault.redeem(shares, executor, address(this));
    }
}
