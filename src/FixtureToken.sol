// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Fixed-supply token for the labeled testnet fixture.
contract FixtureToken is ERC20 {
    constructor(string memory ticker, address fixtureOperator) ERC20(ticker, ticker) {
        _mint(fixtureOperator, 1_000_000 ether);
    }
}
