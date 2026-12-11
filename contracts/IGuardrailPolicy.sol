// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IGuardrailPolicy — Guardrail permission-layer standard
/// @notice The onchain permission layer for tokenized-stock agents: an agent
///         may trade, but physically cannot misbehave. Any vault/agent
///         framework can implement this interface to expose a single,
///         auditable policy decision point:
///
///           "May `agent` swap `amountIn` of `tokenIn` for `tokenOut`
///            right now — and if not, exactly why?"
///
///         The check is a pure view over current onchain state (guardrail
///         configuration, balances, oracle freshness, market session), so
///         agents can precheck offchain, dashboards can explain blocks
///         before a transaction is sent, and blocked attempts can be
///         recorded onchain with a machine-readable reason code.
///
/// @dev Reason codes are part of the standard: implementations MUST return
///      the codes below with these meanings so tooling can decode blocks
///      across implementations.
interface IGuardrailPolicy {
    /// @notice Machine-readable policy outcomes. `None` means allowed.
    enum ReasonCode {
        None, // 0 — allowed
        KillSwitch, // 1 — owner emergency freeze is active
        TokenNotAllowed, // 2 — token not on the allowlist
        PerTradeCap, // 3 — single-trade notional cap exceeded
        DailyCap, // 4 — daily buy-notional cap exceeded
        DrawdownHalt, // 5 — drawdown circuit breaker is latched/breached
        InsufficientBalance, // 6 — vault lacks the input asset
        InsufficientInventory, // 7 — settlement counterparty cannot pay
        StalePrice, // 8 — oracle price missing or too old
        PriceDeviation, // 9 — execution price deviates from oracle beyond tolerance
        MarketClosed, // 10 — outside the configured market session
        WeightCap, // 11 — post-trade single-token weight cap exceeded
        DailyTurnover, // 12 — gross daily turnover cap exceeded
        InvalidPair, // 13 — pair is not stablecoin <-> allowlisted stock
        ZeroAmount // 14 — amountIn == 0
    }

    /// @notice Emitted when an agent attempt is blocked by policy. This is
    ///         the canonical audit record of the permission layer: every
    ///         blocked attempt leaves one onchain, tied to the agent's
    ///         reasoning hash.
    event GuardrailBlocked(
        address indexed agent,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        ReasonCode reasonCode,
        bytes32 reasoningHash,
        uint256 timestamp
    );

    /// @notice Emitted when an agent trade executes inside policy.
    event TradeExecuted(
        address indexed agent,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 price,
        uint256 feeUsdc,
        bytes32 reasoningHash,
        uint256 portfolioValueAfter
    );

    /// @notice The single policy decision point.
    /// @param agent    The agent address attempting the trade.
    /// @param tokenIn  Asset the vault would spend.
    /// @param tokenOut Asset the vault would receive.
    /// @param amountIn Amount of `tokenIn` to spend.
    /// @return allowed    True iff the trade may execute right now.
    /// @return reasonCode ReasonCode.None when allowed; otherwise the first
    ///                    violated guardrail, in the implementation's
    ///                    documented priority order.
    function checkPolicy(address agent, address tokenIn, address tokenOut, uint256 amountIn)
        external
        view
        returns (bool allowed, ReasonCode reasonCode);
}
