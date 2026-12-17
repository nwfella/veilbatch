// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @title IPriceOracle — price source for VeilBatch batch clearing.
/// @dev Price is expressed in "ticks": quote units (6 dp) per 1 base unit (6 dp), scaled by 1e6.
///      Example: BNB = $600 -> price = 600e6 -> 1 base unit (1e6) * 600e6 / 1e6 = 600e6 quote units.
interface IPriceOracle {
    /// @notice Returns the current clearing price in ticks. Must revert if the price is stale/missing.
    function readPriceTicks() external view returns (uint64);
}
