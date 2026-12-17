// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title ConfWrapper — ERC-7984 confidential wrapper for a 6-decimal ERC-20.
/// @notice On BSC testnet this is used for cWBNB (over MockERC20 mWBNB) and for the local
///         test cUSDC stand-in; on BSC testnet the demo also uses the registry cUSDC wrapper.
/// @dev Wrapping: ERC-20 `approve(wrapper, amount)` then `wrap(to, amount)`.
///      Rate is 1 because the underlying uses 6 decimals (the wrapper's max).
contract ConfWrapper is ERC7984ERC20Wrapper, ZamaMultiChainConfig {
    constructor(
        IERC20 underlying_,
        string memory name_,
        string memory symbol_
    ) ERC7984ERC20Wrapper(underlying_) ERC7984(name_, symbol_, "") {}
}
