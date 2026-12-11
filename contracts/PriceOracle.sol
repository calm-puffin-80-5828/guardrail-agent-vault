// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable.sol";
import "./IPriceOracle.sol";

/// @title PriceOracle
/// @notice Owner-updated price feed for mock stock tokens.
///         Prices are quoted in mUSDC (6 decimals) per whole stock token
///         (stock tokens use 18 decimals), e.g. $190.00 -> 190_000000.
/// @dev Every price carries a timestamp. Consumers must call
///      `getPriceFresh` (or check `isStale`) so a halted feed can never
///      silently price trades. On mainnet this would be replaced by a
///      decentralized feed (e.g. Chainlink); the interface is kept small
///      so that swap is trivial.
contract PriceOracle is IPriceOracle, Ownable {
    struct PriceData {
        uint256 price; // mUSDC (6dp) per 1.0 stock token
        uint256 updatedAt; // block.timestamp of last update
    }

    /// @notice Maximum age of a price before it is considered stale.
    uint256 public maxStaleness = 1 hours;

    mapping(address => PriceData) private _prices;

    event PriceUpdated(address indexed token, uint256 price, uint256 updatedAt);
    event MaxStalenessSet(uint256 maxStaleness);

    error ZeroPrice();
    error PriceNotSet(address token);
    error StalePrice(address token, uint256 updatedAt, uint256 maxStaleness);

    constructor() Ownable(msg.sender) {}

    /// @notice Set the price for a token. Owner only (demo operator).
    function setPrice(address token, uint256 price) external onlyOwner {
        if (price == 0) revert ZeroPrice();
        _prices[token] = PriceData(price, block.timestamp);
        emit PriceUpdated(token, price, block.timestamp);
    }

    /// @notice Batch-set prices (used by the demo price simulator).
    function setPrices(address[] calldata tokens, uint256[] calldata prices)
        external
        onlyOwner
    {
        require(tokens.length == prices.length, "length mismatch");
        for (uint256 i = 0; i < tokens.length; i++) {
            if (prices[i] == 0) revert ZeroPrice();
            _prices[tokens[i]] = PriceData(prices[i], block.timestamp);
            emit PriceUpdated(tokens[i], prices[i], block.timestamp);
        }
    }

    function setMaxStaleness(uint256 newMaxStaleness) external onlyOwner {
        maxStaleness = newMaxStaleness;
        emit MaxStalenessSet(newMaxStaleness);
    }

    /// @notice Raw price + timestamp. Reverts if never set.
    function getPrice(address token)
        external
        view
        override
        returns (uint256 price, uint256 updatedAt)
    {
        PriceData memory d = _prices[token];
        if (d.updatedAt == 0) revert PriceNotSet(token);
        return (d.price, d.updatedAt);
    }

    function isStale(address token) public view override returns (bool) {
        PriceData memory d = _prices[token];
        if (d.updatedAt == 0) return true;
        return block.timestamp - d.updatedAt > maxStaleness;
    }

    /// @notice Price that is guaranteed fresh. This is what the vault uses.
    function getPriceFresh(address token) external view override returns (uint256 price) {
        PriceData memory d = _prices[token];
        if (d.updatedAt == 0) revert PriceNotSet(token);
        if (block.timestamp - d.updatedAt > maxStaleness) {
            revert StalePrice(token, d.updatedAt, maxStaleness);
        }
        return d.price;
    }
}
