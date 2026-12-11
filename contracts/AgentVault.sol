// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./IPriceOracle.sol";
import "./IGuardrailPolicy.sol";

/// @title AgentVault — Guardrail
/// @notice The onchain permission layer for tokenized-stock agents: the
///         agent can trade, but physically cannot misbehave.
///
///         This is NOT a strategy product. The vault does not decide what
///         to buy; it decides what an agent is *allowed* to do, and makes
///         every other action impossible at the contract level:
///
///           1. Per-trade cap     — max notional of a single trade
///           2. Daily buy cap     — max buy notional deployed per UTC day
///           3. Daily turnover cap— max gross (buy+sell) notional per day
///           4. Token allowlist   — only approved stock tokens + stablecoin;
///                                  changes are timelocked after setup
///           5. Market-hours      — trades only inside the configured US
///                                  market session (UTC), owner override
///                                  for demos, always event-logged
///           6. Oracle staleness  — stale/unset prices halt trading
///           7. Single-token weight cap — post-trade weight ceiling
///           8. Price-deviation   — execution must stay within maxDeviationBps
///                                  of the oracle price (minOut derived
///                                  onchain, never agent-supplied)
///           9. Drawdown breaker  — high-water-mark circuit breaker;
///                                  anyone may poke() to latch the halt,
///                                  only the owner can reset
///          10. Kill switch       — owner freezes all trading instantly
///
///         The agent's entire vocabulary is (tokenIn, tokenOut, amountIn,
///         reasoningHash). It cannot name a recipient, a router, or
///         arbitrary calldata; the vault constructs settlement internally
///         and the recipient is always the vault itself. The agent can
///         NEVER withdraw. Only the owner can move funds out.
///
///         Every attempt — executed or blocked — leaves an audit event
///         (TradeExecuted / GuardrailBlocked) carrying the agent's
///         reasoningHash, the hash of its offchain intent JSON.
///
/// @dev Implements IGuardrailPolicy: checkPolicy is the single decision
///      point. Policy priority order (first violation wins):
///      ZeroAmount → KillSwitch → InvalidPair → TokenNotAllowed →
///      MarketClosed → StalePrice → DrawdownHalt → PerTradeCap →
///      DailyCap → DailyTurnover → WeightCap → PriceDeviation →
///      InsufficientBalance → InsufficientInventory.
///
/// @dev Testnet demo (Base Sepolia) with mock tokens. Not for real funds.
contract AgentVault is Ownable, ReentrancyGuard, IGuardrailPolicy {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ //
    // Types
    // ------------------------------------------------------------------ //

    struct Guardrails {
        uint256 perTradeCapBps; // max single-trade notional, bps of portfolio value (0 = off)
        uint256 perTradeCapUsdc; // max single-trade notional, absolute mUSDC 6dp (0 = off)
        uint256 dailyCapUsdc; // max cumulative BUY notional per UTC day (0 = off)
        uint256 dailyTurnoverCapUsdc; // max GROSS (buy+sell) notional per UTC day (0 = off)
        uint256 maxDrawdownBps; // halt if value drops this far below HWM (0 = off)
        uint256 maxWeightBps; // max post-trade weight of one stock token (0 = off)
        uint256 maxDeviationBps; // max execution-vs-oracle deviation (0 = off)
        bool killSwitch;
    }

    /// @notice US market session in UTC. Weekday mask bit 0 = Sunday …
    ///         bit 6 = Saturday. Sessions do not span midnight
    ///         (openMinute < closeMinute). `overrideOpen` is a demo/testing
    ///         escape hatch: while true the market is treated as open;
    ///         toggling it always emits MarketOverrideSet.
    struct MarketHours {
        uint16 openMinute; // minutes after 00:00 UTC, inclusive
        uint16 closeMinute; // minutes after 00:00 UTC, exclusive
        uint8 weekdayMask;
        bool overrideOpen;
    }

    struct PendingAllowlist {
        bool allowed;
        uint256 effectiveAt;
        bool exists;
    }

    struct PolicyResult {
        ReasonCode reason;
        bool isBuy;
        address stockToken;
        uint256 price;
        uint256 notionalUsdc;
        uint256 amountOut;
        uint256 minOut;
        uint256 feeUsdc;
    }

    // ------------------------------------------------------------------ //
    // State
    // ------------------------------------------------------------------ //

    IERC20 public immutable usdc; // mock USDC, 6 decimals
    IPriceOracle public immutable oracle;

    /// @notice The only address allowed to trade. Cannot withdraw.
    address public agent;

    Guardrails public guardrails;
    MarketHours public marketHours;

    /// @notice Trading fee in bps, kept inside the vault.
    uint256 public feeBps = 10; // 0.10%
    uint256 public totalFeesCollected; // mUSDC-denominated, 6dp

    mapping(address => bool) public allowlisted;
    mapping(address => PendingAllowlist) public pendingAllowlist;
    address[] public trackedTokens; // ever-allowlisted tokens, for valuation
    mapping(address => bool) private _tracked;

    /// @notice Allowlist changes after initialization take effect only
    ///         after this delay. Zero is permitted only before
    ///         initialization completes.
    uint256 public allowlistTimelock;
    bool public initialized;

    // Drawdown tracking
    uint256 public highWaterMark; // best portfolio value seen (mUSDC 6dp)
    bool private _haltLatched;

    // Daily volume tracking (UTC day = block.timestamp / 1 days)
    uint256 public currentDay;
    uint256 public dayBuyUsdc; // cumulative buy notional today
    uint256 public dayTurnoverUsdc; // cumulative gross notional today

    /// @notice Reserve counterparty backing demo fills (funded with mUSDC
    ///         and approving this vault for an exact amount at deploy).
    address public reserveAddress;

    // ------------------------------------------------------------------ //
    // Events (TradeExecuted / GuardrailBlocked come from IGuardrailPolicy)
    // ------------------------------------------------------------------ //

    event AgentSet(address indexed agent);
    event GuardrailSet(
        uint256 perTradeCapBps,
        uint256 perTradeCapUsdc,
        uint256 dailyCapUsdc,
        uint256 dailyTurnoverCapUsdc,
        uint256 maxDrawdownBps,
        uint256 maxWeightBps,
        uint256 maxDeviationBps
    );
    event AllowlistInitialized(address[] tokens);
    event AllowlistProposed(address indexed token, bool allowed, uint256 effectiveAt);
    event AllowlistSet(address indexed token, bool allowed);
    event AllowlistTimelockSet(uint256 timelockSeconds);
    event MarketHoursSet(uint16 openMinute, uint16 closeMinute, uint8 weekdayMask);
    event MarketOverrideSet(bool overrideOpen);
    event KillSwitchToggled(bool active);
    event Deposited(address indexed token, uint256 amount);
    event Withdrawn(address indexed token, uint256 amount);
    event DrawdownHalt(uint256 portfolioValue, uint256 highWaterMark, uint256 drawdownBps);
    event HaltReset(uint256 newHighWaterMark);
    event PokeIgnored(address indexed staleToken);
    event FeeSet(uint256 feeBps);
    event ReserveSet(address indexed reserve);

    // ------------------------------------------------------------------ //
    // Errors
    // ------------------------------------------------------------------ //

    error NotAgent();
    error ZeroAmount();
    error KillSwitchActive();
    error InvalidPairError();
    error TokenNotAllowed(address token);
    error MarketClosedError();
    error StalePriceError(address token);
    error PerTradeCapExceeded(uint256 notionalUsdc, uint256 capUsdc);
    error DailyCapExceeded(uint256 dayBuyAfter, uint256 capUsdc);
    error DailyTurnoverExceeded(uint256 dayTurnoverAfter, uint256 capUsdc);
    error WeightCapExceeded(address token, uint256 weightBps, uint256 capBps);
    error PriceDeviationExceeded(uint256 amountOut, uint256 minOut);
    error DrawdownHaltedError(uint256 drawdownBps, uint256 maxDrawdownBps);
    error InsufficientBalance(uint256 needed, uint256 available);
    error InsufficientInventory(uint256 needed, uint256 available);
    error AlreadyInitialized();
    error NotInitialized();
    error TimelockNotExpired(uint256 effectiveAt);
    error NoPendingAllowlistChange(address token);
    error TimelockMustBePositive();

    constructor(address usdc_, address oracle_, uint256 allowlistTimelock_)
        Ownable(msg.sender)
    {
        usdc = IERC20(usdc_);
        oracle = IPriceOracle(oracle_);
        allowlistTimelock = allowlistTimelock_;
        currentDay = block.timestamp / 1 days;
        // Default session: Mon–Fri 14:30–21:00 UTC (US regular session in
        // standard time; owner-configurable for DST).
        marketHours = MarketHours({
            openMinute: 870,
            closeMinute: 1260,
            weekdayMask: 62, // bits 1..5 = Mon..Fri
            overrideOpen: false
        });
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }

    // ------------------------------------------------------------------ //
    // Owner configuration
    // ------------------------------------------------------------------ //

    function setAgent(address agent_) external onlyOwner {
        agent = agent_;
        emit AgentSet(agent_);
    }

    function setGuardrails(
        uint256 perTradeCapBps,
        uint256 perTradeCapUsdc,
        uint256 dailyCapUsdc,
        uint256 dailyTurnoverCapUsdc,
        uint256 maxDrawdownBps,
        uint256 maxWeightBps,
        uint256 maxDeviationBps
    ) external onlyOwner {
        guardrails.perTradeCapBps = perTradeCapBps;
        guardrails.perTradeCapUsdc = perTradeCapUsdc;
        guardrails.dailyCapUsdc = dailyCapUsdc;
        guardrails.dailyTurnoverCapUsdc = dailyTurnoverCapUsdc;
        guardrails.maxDrawdownBps = maxDrawdownBps;
        guardrails.maxWeightBps = maxWeightBps;
        guardrails.maxDeviationBps = maxDeviationBps;
        emit GuardrailSet(
            perTradeCapBps,
            perTradeCapUsdc,
            dailyCapUsdc,
            dailyTurnoverCapUsdc,
            maxDrawdownBps,
            maxWeightBps,
            maxDeviationBps
        );
    }

    function setMarketHours(uint16 openMinute, uint16 closeMinute, uint8 weekdayMask)
        external
        onlyOwner
    {
        require(openMinute < closeMinute && closeMinute <= 1440, "bad session");
        marketHours.openMinute = openMinute;
        marketHours.closeMinute = closeMinute;
        marketHours.weekdayMask = weekdayMask;
        emit MarketHoursSet(openMinute, closeMinute, weekdayMask);
    }

    /// @notice Demo/testing override: treat the market as open regardless
    ///         of session. Always event-logged; production deployments
    ///         leave this false.
    function setMarketOverride(bool overrideOpen) external onlyOwner {
        marketHours.overrideOpen = overrideOpen;
        emit MarketOverrideSet(overrideOpen);
    }

    function setKillSwitch(bool active) external onlyOwner {
        guardrails.killSwitch = active;
        emit KillSwitchToggled(active);
    }

    function setFeeBps(uint256 feeBps_) external onlyOwner {
        require(feeBps_ <= 500, "fee too high"); // hard ceiling 5%
        feeBps = feeBps_;
        emit FeeSet(feeBps_);
    }

    function setReserveAddress(address reserve) external onlyOwner {
        reserveAddress = reserve;
        emit ReserveSet(reserve);
    }

    /// @notice Owner clears a drawdown halt; HWM resets to current value.
    function resetHalt() external onlyOwner {
        _haltLatched = false;
        highWaterMark = portfolioValue();
        emit HaltReset(highWaterMark);
    }

    // ------------------------------------------------------------------ //
    // Allowlist with timelock
    // ------------------------------------------------------------------ //

    /// @notice One-time setup: seed the initial allowlist with immediate
    ///         effect. After this call, every change goes through the
    ///         propose → timelock → apply path.
    function initializeAllowlist(address[] calldata tokens) external onlyOwner {
        if (initialized) revert AlreadyInitialized();
        initialized = true;
        for (uint256 i = 0; i < tokens.length; i++) {
            _applyAllowlist(tokens[i], true);
        }
        emit AllowlistInitialized(tokens);
    }

    function setAllowlistTimelock(uint256 timelockSeconds) external onlyOwner {
        // Zero delay is an initialization-only convenience; once live, the
        // timelock can be lengthened or shortened but never removed.
        if (initialized && timelockSeconds == 0) revert TimelockMustBePositive();
        allowlistTimelock = timelockSeconds;
        emit AllowlistTimelockSet(timelockSeconds);
    }

    /// @notice Propose an allowlist change. Takes effect only after
    ///         `allowlistTimelock` seconds via applyAllowlist.
    function proposeAllowlist(address token, bool allowed) external onlyOwner {
        if (!initialized) revert NotInitialized();
        uint256 effectiveAt = block.timestamp + allowlistTimelock;
        pendingAllowlist[token] = PendingAllowlist(allowed, effectiveAt, true);
        emit AllowlistProposed(token, allowed, effectiveAt);
    }

    /// @notice Apply a matured allowlist change. Permissionless: anyone
    ///         may execute a change the owner proposed and the timelock
    ///         has released.
    function applyAllowlist(address token) external {
        PendingAllowlist memory p = pendingAllowlist[token];
        if (!p.exists) revert NoPendingAllowlistChange(token);
        if (block.timestamp < p.effectiveAt) revert TimelockNotExpired(p.effectiveAt);
        delete pendingAllowlist[token];
        _applyAllowlist(token, p.allowed);
    }

    function _applyAllowlist(address token, bool allowed) internal {
        allowlisted[token] = allowed;
        if (allowed && !_tracked[token]) {
            _tracked[token] = true;
            trackedTokens.push(token);
        }
        emit AllowlistSet(token, allowed);
    }

    // ------------------------------------------------------------------ //
    // Owner funds movement (agent can never call these)
    // ------------------------------------------------------------------ //

    /// @notice Deposit mUSDC or an allowlisted stock token into the vault.
    function deposit(address token, uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (token != address(usdc) && !allowlisted[token]) {
            revert TokenNotAllowed(token);
        }
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        _touchHighWaterMark();
        emit Deposited(token, amount);
    }

    /// @notice Withdraw any token. Owner only — the agent has no path here.
    function withdraw(address token, uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        IERC20(token).safeTransfer(msg.sender, amount);
        emit Withdrawn(token, amount);
    }

    // ------------------------------------------------------------------ //
    // Market session
    // ------------------------------------------------------------------ //

    /// @notice True while the configured US session is open (or the owner
    ///         demo override is on).
    function isMarketOpen() public view returns (bool) {
        if (marketHours.overrideOpen) return true;
        uint256 dayIndex = block.timestamp / 1 days;
        uint256 weekday = (dayIndex + 4) % 7; // 1970-01-01 was Thursday (4)
        if ((marketHours.weekdayMask >> weekday) & 1 == 0) return false;
        uint256 minuteOfDay = (block.timestamp % 1 days) / 60;
        return minuteOfDay >= marketHours.openMinute && minuteOfDay < marketHours.closeMinute;
    }

    // ------------------------------------------------------------------ //
    // Valuation
    // ------------------------------------------------------------------ //

    /// @notice Portfolio value in mUSDC (6dp): cash + Σ stock × last price.
    /// @dev Unpriced tracked tokens contribute 0 here, but trading is
    ///      blocked by the staleness gate whenever a held token is
    ///      unpriced/stale, so an understated valuation can never be
    ///      traded against.
    function portfolioValue() public view returns (uint256 value) {
        value = usdc.balanceOf(address(this));
        for (uint256 i = 0; i < trackedTokens.length; i++) {
            address token = trackedTokens[i];
            uint256 bal = IERC20(token).balanceOf(address(this));
            if (bal == 0) continue;
            try oracle.getPrice(token) returns (uint256 price, uint256) {
                value += (bal * price) / 1e18;
            } catch {
                // Unpriced: contributes 0; staleness gate blocks trading.
            }
        }
    }

    /// @notice Current drawdown vs high-water mark, in bps (0 if at/above HWM).
    function currentDrawdownBps() public view returns (uint256) {
        if (highWaterMark == 0) return 0;
        uint256 value = portfolioValue();
        if (value >= highWaterMark) return 0;
        return ((highWaterMark - value) * 10_000) / highWaterMark;
    }

    /// @notice True while trading is halted for drawdown: latched, or
    ///         currently breached on fresh prices. A breach computed from
    ///         stale prices never halts by itself — the staleness gate
    ///         blocks trading first, with its own reason.
    function drawdownHalted() public view returns (bool) {
        return _haltLatched || _drawdownBreachedFresh();
    }

    /// @notice Permissionless circuit-breaker poke: if the drawdown limit
    ///         is breached on fresh prices, latch the halt (only the
    ///         owner can reset). With stale prices the poke is ignored —
    ///         a stale feed can neither trigger nor clear a halt.
    /// @return latched True if this call latched the halt.
    function poke() external returns (bool latched) {
        (bool fresh, address staleToken) = _allHeldPricesFresh();
        if (!fresh) {
            emit PokeIgnored(staleToken);
            return false;
        }
        _touchHighWaterMark();
        if (!_haltLatched && _drawdownBreachedFresh()) {
            _haltLatched = true;
            emit DrawdownHalt(portfolioValue(), highWaterMark, currentDrawdownBps());
            return true;
        }
        return false;
    }

    function _touchHighWaterMark() internal {
        (bool fresh, ) = _allHeldPricesFresh();
        if (!fresh) return; // never set HWM from stale prices
        uint256 value = portfolioValue();
        if (value > highWaterMark) highWaterMark = value;
    }

    function _allHeldPricesFresh() internal view returns (bool, address) {
        for (uint256 i = 0; i < trackedTokens.length; i++) {
            address token = trackedTokens[i];
            if (IERC20(token).balanceOf(address(this)) == 0) continue;
            if (oracle.isStale(token)) return (false, token);
        }
        return (true, address(0));
    }

    function _drawdownBreachedFresh() internal view returns (bool) {
        if (guardrails.maxDrawdownBps == 0 || highWaterMark == 0) return false;
        (bool fresh, ) = _allHeldPricesFresh();
        if (!fresh) return false;
        return currentDrawdownBps() >= guardrails.maxDrawdownBps;
    }

    function _latchIfBreachedFresh() internal {
        if (!_haltLatched && _drawdownBreachedFresh()) {
            _haltLatched = true;
            emit DrawdownHalt(portfolioValue(), highWaterMark, currentDrawdownBps());
        }
    }

    function _dayBuyNow() internal view returns (uint256) {
        return block.timestamp / 1 days == currentDay ? dayBuyUsdc : 0;
    }

    function _dayTurnoverNow() internal view returns (uint256) {
        return block.timestamp / 1 days == currentDay ? dayTurnoverUsdc : 0;
    }

    // ------------------------------------------------------------------ //
    // Policy (IGuardrailPolicy)
    // ------------------------------------------------------------------ //

    /// @inheritdoc IGuardrailPolicy
    /// @dev This implementation has a single configured agent; identity is
    ///      enforced by `onlyAgent` at execution time. checkPolicy
    ///      evaluates the trade itself so agents and dashboards can
    ///      precheck before sending a transaction.
    function checkPolicy(address, address tokenIn, address tokenOut, uint256 amountIn)
        external
        view
        override
        returns (bool allowed, ReasonCode reasonCode)
    {
        PolicyResult memory r = _checkPolicy(tokenIn, tokenOut, amountIn);
        return (r.reason == ReasonCode.None, r.reason);
    }

    /// @notice Full preview: policy outcome plus the exact fill terms the
    ///         vault would execute (notional, amountOut, onchain-derived
    ///         minOut). The agent logs this before submitting.
    function previewTrade(address tokenIn, address tokenOut, uint256 amountIn)
        public
        view
        returns (
            bool ok,
            ReasonCode reason,
            uint256 notionalUsdc,
            uint256 amountOut,
            uint256 minOut
        )
    {
        PolicyResult memory r = _checkPolicy(tokenIn, tokenOut, amountIn);
        return (r.reason == ReasonCode.None, r.reason, r.notionalUsdc, r.amountOut, r.minOut);
    }

    function _checkPolicy(address tokenIn, address tokenOut, uint256 amountIn)
        internal
        view
        returns (PolicyResult memory r)
    {
        if (amountIn == 0) {
            r.reason = ReasonCode.ZeroAmount;
            return r;
        }
        if (guardrails.killSwitch) {
            r.reason = ReasonCode.KillSwitch;
            return r;
        }
        // Pairs: stablecoin <-> stock only. Stock->stock must route via
        // the stablecoin leg so every leg passes every guardrail.
        bool inIsUsdc = tokenIn == address(usdc);
        bool outIsUsdc = tokenOut == address(usdc);
        if (inIsUsdc == outIsUsdc || tokenIn == tokenOut) {
            r.reason = ReasonCode.InvalidPair;
            return r;
        }
        r.isBuy = inIsUsdc;
        r.stockToken = r.isBuy ? tokenOut : tokenIn;
        if (!allowlisted[r.stockToken]) {
            r.reason = ReasonCode.TokenNotAllowed;
            return r;
        }
        if (!isMarketOpen()) {
            r.reason = ReasonCode.MarketClosed;
            return r;
        }
        // Staleness: the traded token and every held token must be fresh —
        // weight and drawdown math is meaningless on stale prices.
        if (oracle.isStale(r.stockToken)) {
            r.reason = ReasonCode.StalePrice;
            return r;
        }
        (bool fresh, ) = _allHeldPricesFresh();
        if (!fresh) {
            r.reason = ReasonCode.StalePrice;
            return r;
        }
        r.price = oracle.getPriceFresh(r.stockToken);

        if (drawdownHalted()) {
            r.reason = ReasonCode.DrawdownHalt;
            return r;
        }

        r.notionalUsdc = r.isBuy ? amountIn : (amountIn * r.price) / 1e18;
        uint256 value = portfolioValue();

        // Per-trade caps.
        if (guardrails.perTradeCapBps > 0) {
            uint256 cap = (value * guardrails.perTradeCapBps) / 10_000;
            if (r.notionalUsdc > cap) {
                r.reason = ReasonCode.PerTradeCap;
                return r;
            }
        }
        if (guardrails.perTradeCapUsdc > 0 && r.notionalUsdc > guardrails.perTradeCapUsdc) {
            r.reason = ReasonCode.PerTradeCap;
            return r;
        }

        // Daily buy cap (capital deployment) and gross turnover cap.
        if (r.isBuy && guardrails.dailyCapUsdc > 0) {
            if (_dayBuyNow() + r.notionalUsdc > guardrails.dailyCapUsdc) {
                r.reason = ReasonCode.DailyCap;
                return r;
            }
        }
        if (guardrails.dailyTurnoverCapUsdc > 0) {
            if (_dayTurnoverNow() + r.notionalUsdc > guardrails.dailyTurnoverCapUsdc) {
                r.reason = ReasonCode.DailyTurnover;
                return r;
            }
        }

        // Fill terms at oracle price less fee; minOut derived onchain.
        r.feeUsdc = (r.notionalUsdc * feeBps) / 10_000;
        uint256 fairOut = r.isBuy
            ? (amountIn * 1e18) / r.price
            : r.notionalUsdc;
        r.amountOut = r.isBuy
            ? ((amountIn - r.feeUsdc) * 1e18) / r.price
            : r.notionalUsdc - r.feeUsdc;
        r.minOut = guardrails.maxDeviationBps > 0
            ? (fairOut * (10_000 - guardrails.maxDeviationBps)) / 10_000
            : 0;

        // Single-token weight cap (buys only; sells reduce weight).
        if (r.isBuy && guardrails.maxWeightBps > 0) {
            uint256 balAfter = IERC20(r.stockToken).balanceOf(address(this)) + r.amountOut;
            uint256 tokenValueAfter = (balAfter * r.price) / 1e18;
            uint256 valueAfter = value > r.feeUsdc ? value - r.feeUsdc : 0;
            uint256 weightBps = valueAfter == 0
                ? 10_000
                : (tokenValueAfter * 10_000) / valueAfter;
            if (weightBps > guardrails.maxWeightBps) {
                r.reason = ReasonCode.WeightCap;
                return r;
            }
        }

        // Execution must stay within tolerance of the oracle price.
        if (guardrails.maxDeviationBps > 0 && r.amountOut < r.minOut) {
            r.reason = ReasonCode.PriceDeviation;
            return r;
        }

        // Balances / settlement inventory.
        if (r.isBuy) {
            if (usdc.balanceOf(address(this)) < amountIn) {
                r.reason = ReasonCode.InsufficientBalance;
                return r;
            }
        } else {
            if (IERC20(r.stockToken).balanceOf(address(this)) < amountIn) {
                r.reason = ReasonCode.InsufficientBalance;
                return r;
            }
            if (usdc.balanceOf(reserveAddress) < r.amountOut) {
                r.reason = ReasonCode.InsufficientInventory;
                return r;
            }
        }
        r.reason = ReasonCode.None;
        return r;
    }

    // ------------------------------------------------------------------ //
    // Trading
    // ------------------------------------------------------------------ //

    /// @notice Execute a swap. The agent supplies ONLY (tokenIn, tokenOut,
    ///         amountIn, reasoningHash); settlement is constructed by the
    ///         vault and the recipient is always the vault. Reverts with a
    ///         specific error if any guardrail is violated.
    function executeTrade(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        bytes32 reasoningHash
    ) external onlyAgent nonReentrant returns (uint256 amountOut) {
        PolicyResult memory r = _checkPolicy(tokenIn, tokenOut, amountIn);
        if (r.reason != ReasonCode.None) _revertFor(r, amountIn);
        return _settle(r, tokenIn, tokenOut, amountIn, reasoningHash);
    }

    /// @notice Non-reverting variant: emits GuardrailBlocked with the
    ///         reason code and returns 0 instead of reverting, so every
    ///         agent attempt leaves an onchain audit record. This is what
    ///         the agent script uses.
    function executeTradeSafe(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        bytes32 reasoningHash
    ) external onlyAgent nonReentrant returns (uint256 amountOut) {
        PolicyResult memory r = _checkPolicy(tokenIn, tokenOut, amountIn);
        if (r.reason != ReasonCode.None) {
            emit GuardrailBlocked(
                msg.sender, tokenIn, tokenOut, amountIn, r.reason, reasoningHash, block.timestamp
            );
            if (r.reason == ReasonCode.DrawdownHalt) _latchIfBreachedFresh();
            return 0;
        }
        try this.executeTradeExternal(tokenIn, tokenOut, amountIn, reasoningHash)
            returns (uint256 out)
        {
            return out;
        } catch {
            // State moved between preview and execution: re-derive the
            // reason so the audit record stays accurate.
            PolicyResult memory r2 = _checkPolicy(tokenIn, tokenOut, amountIn);
            ReasonCode reason = r2.reason == ReasonCode.None
                ? ReasonCode.PriceDeviation
                : r2.reason;
            emit GuardrailBlocked(
                msg.sender, tokenIn, tokenOut, amountIn, reason, reasoningHash, block.timestamp
            );
            return 0;
        }
    }

    /// @dev External shim so executeTradeSafe can catch reverts. Self-call
    ///      only; re-runs the full policy check (defense in depth).
    function executeTradeExternal(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        bytes32 reasoningHash
    ) external returns (uint256) {
        require(msg.sender == address(this), "self-call only");
        PolicyResult memory r = _checkPolicy(tokenIn, tokenOut, amountIn);
        if (r.reason != ReasonCode.None) _revertFor(r, amountIn);
        return _settle(r, tokenIn, tokenOut, amountIn, reasoningHash);
    }

    function _settle(
        PolicyResult memory r,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        bytes32 reasoningHash
    ) internal returns (uint256 amountOut) {
        amountOut = r.amountOut;
        if (amountOut < r.minOut) revert PriceDeviationExceeded(amountOut, r.minOut);

        // Roll daily counters.
        uint256 today = block.timestamp / 1 days;
        if (today != currentDay) {
            currentDay = today;
            dayBuyUsdc = 0;
            dayTurnoverUsdc = 0;
        }

        if (r.isBuy) {
            _settleBuy(r.stockToken, amountIn, amountOut);
            dayBuyUsdc += r.notionalUsdc;
        } else {
            _settleSell(r.stockToken, amountIn, amountOut);
        }
        dayTurnoverUsdc += r.notionalUsdc;
        totalFeesCollected += r.feeUsdc;
        _touchHighWaterMark();
        _latchIfBreachedFresh();

        emit TradeExecuted(
            msg.sender == address(this) ? agent : msg.sender,
            tokenIn,
            tokenOut,
            amountIn,
            amountOut,
            r.price,
            r.feeUsdc,
            reasoningHash,
            portfolioValue()
        );
    }

    function _revertFor(PolicyResult memory r, uint256 amountIn) internal view {
        ReasonCode reason = r.reason;
        if (reason == ReasonCode.ZeroAmount) revert ZeroAmount();
        if (reason == ReasonCode.KillSwitch) revert KillSwitchActive();
        if (reason == ReasonCode.InvalidPair) revert InvalidPairError();
        if (reason == ReasonCode.TokenNotAllowed) revert TokenNotAllowed(r.stockToken);
        if (reason == ReasonCode.MarketClosed) revert MarketClosedError();
        if (reason == ReasonCode.StalePrice) revert StalePriceError(r.stockToken);
        if (reason == ReasonCode.DrawdownHalt) {
            revert DrawdownHaltedError(currentDrawdownBps(), guardrails.maxDrawdownBps);
        }
        if (reason == ReasonCode.PerTradeCap) {
            uint256 cap = guardrails.perTradeCapUsdc;
            if (guardrails.perTradeCapBps > 0) {
                uint256 bpsCap = (portfolioValue() * guardrails.perTradeCapBps) / 10_000;
                cap = cap == 0 || bpsCap < cap ? bpsCap : cap;
            }
            revert PerTradeCapExceeded(r.notionalUsdc, cap);
        }
        if (reason == ReasonCode.DailyCap) {
            revert DailyCapExceeded(_dayBuyNow() + r.notionalUsdc, guardrails.dailyCapUsdc);
        }
        if (reason == ReasonCode.DailyTurnover) {
            revert DailyTurnoverExceeded(
                _dayTurnoverNow() + r.notionalUsdc, guardrails.dailyTurnoverCapUsdc
            );
        }
        if (reason == ReasonCode.WeightCap) {
            uint256 balAfter = IERC20(r.stockToken).balanceOf(address(this)) + r.amountOut;
            uint256 tokenValueAfter = (balAfter * r.price) / 1e18;
            uint256 value = portfolioValue();
            uint256 valueAfter = value > r.feeUsdc ? value - r.feeUsdc : 0;
            uint256 weightBps = valueAfter == 0
                ? 10_000
                : (tokenValueAfter * 10_000) / valueAfter;
            revert WeightCapExceeded(r.stockToken, weightBps, guardrails.maxWeightBps);
        }
        if (reason == ReasonCode.PriceDeviation) {
            revert PriceDeviationExceeded(r.amountOut, r.minOut);
        }
        if (reason == ReasonCode.InsufficientBalance) {
            address inToken = r.isBuy ? address(usdc) : r.stockToken;
            revert InsufficientBalance(amountIn, IERC20(inToken).balanceOf(address(this)));
        }
        if (reason == ReasonCode.InsufficientInventory) {
            revert InsufficientInventory(r.amountOut, usdc.balanceOf(reserveAddress));
        }
        revert InvalidPairError(); // unreachable; satisfies compiler
    }

    // ------------------------------------------------------------------ //
    // Settlement (demo reserve model)
    // ------------------------------------------------------------------ //
    // The vault holds the portfolio's real ERC20 balances and is always
    // the recipient. Fills settle against a reserve counterparty:
    //   Buy : vault sends mUSDC to the reserve; the mock stock token mints
    //         the purchased amount to the vault (the vault holds the mock
    //         tokens' owner role in the demo deployment).
    //   Sell: vault sends stock to the reserve; the reserve pays mUSDC
    //         back via transferFrom against an exact, pre-funded
    //         allowance granted by the reserve at deploy time.
    // The vault itself never calls approve() on any token: it grants no
    // standing allowances to anyone, so no spender path exists for the
    // agent or a compromised counterparty to pull vault funds. On
    // mainnet the reserve would be replaced by a real venue (DEX/RFQ)
    // with per-trade exact approvals reset to zero after each fill; the
    // guardrails above settlement are unchanged.

    function _settleBuy(address token, uint256 usdcIn, uint256 stockOut) internal {
        usdc.safeTransfer(reserveAddress, usdcIn);
        MockMintable(token).mint(address(this), stockOut);
    }

    function _settleSell(address token, uint256 stockIn, uint256 usdcOut) internal {
        IERC20(token).safeTransfer(reserveAddress, stockIn);
        usdc.safeTransferFrom(reserveAddress, address(this), usdcOut);
    }
}

/// @dev Minimal interface for mock tokens the vault may mint against in the
///      demo reserve model.
interface MockMintable {
    function mint(address to, uint256 amount) external;
}
