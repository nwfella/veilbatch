// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IPriceOracle} from "./interfaces/IPriceOracle.sol";

/// @title MockOracle — owner-posted price feed for testnets (BSC testnet stand-in for Chainlink/Pyth).
/// @notice `readPriceTicks()` reverts when no price was ever posted or when the last post is stale.
contract MockOracle is IPriceOracle, Ownable {
    uint64 public constant MIN_PRICE = 1e4; // 0.01 ticks
    uint64 public constant MAX_PRICE = 1_000e6; // 1,000.000000 ticks

    uint64 private _price;
    uint256 private _updatedAt;

    /// @notice Maximum age (seconds) of the last posted price before `readPriceTicks` reverts.
    uint256 public maxStaleness;

    event PriceSet(uint64 price, uint256 at);

    error PriceOutOfRange(uint64 price);
    error StalePrice(uint256 age, uint256 maxStaleness);
    error NoPrice();
    error ZeroMaxStaleness();

    constructor(uint64 initialPrice_, uint256 maxStaleness_) Ownable(msg.sender) {
        if (maxStaleness_ == 0) revert ZeroMaxStaleness();
        maxStaleness = maxStaleness_;
        _setPrice(initialPrice_);
    }

    function setPrice(uint64 price_) external onlyOwner {
        _setPrice(price_);
    }

    function setMaxStaleness(uint256 maxStaleness_) external onlyOwner {
        if (maxStaleness_ == 0) revert ZeroMaxStaleness();
        maxStaleness = maxStaleness_;
    }

    function latest() external view returns (uint64 price, uint256 updatedAt) {
        return (_price, _updatedAt);
    }

    /// @inheritdoc IPriceOracle
    function readPriceTicks() external view returns (uint64) {
        if (_updatedAt == 0) revert NoPrice();
        uint256 age = block.timestamp - _updatedAt;
        if (age > maxStaleness) revert StalePrice(age, maxStaleness);
        return _price;
    }

    function _setPrice(uint64 price_) private {
        if (price_ < MIN_PRICE || price_ > MAX_PRICE) revert PriceOutOfRange(price_);
        _price = price_;
        _updatedAt = block.timestamp;
        emit PriceSet(price_, block.timestamp);
    }
}
