// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

/// @title MockStockToken
/// @notice TESTNET-ONLY mock tokenized stock. Has no real-world value and is
///         not backed by any security. Mintable by the contract owner so the
///         demo can seed liquidity and user balances freely.
/// @dev Deployed three times for the demo: tAAPL, tTSLA, tNVDA.
contract MockStockToken is ERC20, Ownable {
    constructor(string memory name_, string memory symbol_)
        ERC20(name_, symbol_)
        Ownable(msg.sender)
    {}

    /// @notice Mint mock stock tokens. Testnet demo only.
    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }
}

/// @title MockUSDC
/// @notice TESTNET-ONLY mock USDC (6 decimals, like real USDC).
///         Mintable by the owner for demo seeding.
contract MockUSDC is ERC20, Ownable {
    constructor() ERC20("Mock USD Coin", "mUSDC") Ownable(msg.sender) {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Mint mock USDC. Testnet demo only.
    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }
}
