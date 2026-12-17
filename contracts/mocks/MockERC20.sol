// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title MockERC20 — test-only ERC-20 with configurable decimals and an open mint faucet.
/// @dev Used on BSC testnet for the quote asset (USDC mock) and base asset (mWBNB mock).
contract MockERC20 is ERC20 {
    uint8 private immutable _decimals;
    uint256 public constant MAX_MINT = 1_000_000e6; // 1,000,000 tokens at 6 dp

    error AmountTooLarge(uint256 amount);

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    /// @notice Open faucet (testnets only).
    function mint(address to, uint256 amount) external {
        if (amount > MAX_MINT) revert AmountTooLarge(amount);
        _mint(to, amount);
    }
}
