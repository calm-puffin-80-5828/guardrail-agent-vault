// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IPriceOracle — the price-source interface Guardrail consumes.
/// @notice Prices are quoted in mUSDC (6 decimals) per whole stock token
///         (stock tokens use 18 decimals), e.g. $190.00 -> 190_000000.
///         Implementations: PriceOracle (owner-updated mock, for demos and
///         off-hours recording) and PythPriceAdapter (real Pyth equity
///         feeds on Base Sepolia). The vault is agnostic: swapping the
///         price source never changes guardrail logic.
interface IPriceOracle {
    /// @notice Raw price + last-update timestamp. Reverts if never set.
    function getPrice(address token) external view returns (uint256 price, uint256 updatedAt);

    /// @notice Price guaranteed fresh within the implementation's
    ///         staleness bound. Reverts if unset or stale. This is what
    ///         the vault's trading path uses.
    function getPriceFresh(address token) external view returns (uint256 price);

    /// @notice True if the token has no price or its price is older than
    ///         the staleness bound. Never reverts.
    function isStale(address token) external view returns (bool);
}
