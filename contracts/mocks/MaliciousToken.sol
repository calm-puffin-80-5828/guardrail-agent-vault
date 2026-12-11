// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

interface IVaultReentryTarget {
    function executeTradeSafe(address tokenIn, address tokenOut, uint256 amountIn, bytes32 reasoningHash)
        external
        returns (uint256);
    function withdraw(address token, uint256 amount) external;
}

/// @title MaliciousToken — attack-test double.
/// @notice An ERC20 whose transfer hook tries to reenter the vault
///         mid-settlement (trade again + withdraw). Used by the attack
///         suite to prove the vault's reentrancy guard and access control
///         hold even against a hostile token. The hook records whether
///         the reentry was blocked, then lets the outer transfer proceed.
contract MaliciousToken is ERC20, Ownable {
    address public vault;
    address public usdc;
    bool public armed;
    bool public reentryTradeBlocked;
    bool public reentryWithdrawBlocked;
    uint256 public reentryAttempts;

    constructor() ERC20("Malicious Stock", "tEVIL") Ownable(msg.sender) {}

    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }

    /// @dev Permissionless on purpose: the vault owns this token (mint
    ///      role), so the test arms the trap from the deployer account.
    function arm(address vault_, address usdc_) external {
        vault = vault_;
        usdc = usdc_;
        armed = true;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        // Attack only when the vault itself is moving this token (settlement).
        if (armed && from == vault) {
            armed = false; // one shot, avoid recursion noise
            reentryAttempts++;
            try IVaultReentryTarget(vault).executeTradeSafe(
                usdc, address(this), 1e6, bytes32(uint256(0xbad))
            ) returns (uint256 out) {
                reentryTradeBlocked = out == 0;
            } catch {
                reentryTradeBlocked = true;
            }
            try IVaultReentryTarget(vault).withdraw(usdc, 1e6) {
                reentryWithdrawBlocked = false;
            } catch {
                reentryWithdrawBlocked = true;
            }
        }
    }
}
