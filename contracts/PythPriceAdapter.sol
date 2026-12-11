// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable.sol";
import "./IPriceOracle.sol";

/// @dev Minimal Pyth Core interface (subset used by the adapter).
interface IPyth {
    struct Price {
        int64 price;
        uint64 conf;
        int32 expo;
        uint publishTime;
    }

    function getPriceNoOlderThan(bytes32 id, uint age) external view returns (Price memory);
    function getPriceUnsafe(bytes32 id) external view returns (Price memory);
    function updatePriceFeeds(bytes[] calldata updateData) external payable;
    function getUpdateFee(bytes[] calldata updateData) external view returns (uint);
}

/// @title PythPriceAdapter
/// @notice IPriceOracle backed by real Pyth equity feeds (Base Sepolia
///         Pyth Core: 0xA2aa501b19aff244D90cc15a4Cf739D2725B5729).
///         Feed IDs (Equity.US.<T>/USD):
///           AAPL 0x49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688
///           TSLA 0x16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1
///           NVDA 0xb1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593
///           MSFT 0xd0ca23c1cc005e004ccf1db5bf76aeb6a49218f43dac3d4b275e92de12ded4d1
///
/// @dev Equity feeds follow US market hours: outside the session the
///      publishTime stops advancing and getPriceFresh reverts StalePrice.
///      That is intentional in Guardrail — the staleness guardrail turns
///      real market closure into an onchain block. For video recording
///      outside market hours, deploy with the mock PriceOracle instead
///      (deploy-time selectable) and say so; the guardrail logic is
///      identical either way.
///
///      Prices on Pyth are pull-based: a keeper fetches updateData from
///      Hermes (https://hermes.pyth.network) and calls updatePriceFeeds
///      (payable, tiny fee) before trading. This adapter exposes that
///      passthrough so the agent can refresh feeds itself.
contract PythPriceAdapter is IPriceOracle, Ownable {
    IPyth public immutable pyth;

    /// @notice Maximum age of a Pyth price before it is considered stale.
    uint256 public maxStaleness = 1 hours;

    /// @notice Maximum Pyth confidence-interval half-width, in bps of
    ///         price, before the price is considered unusable. Equity
    ///         feeds widen conf around volatility events (open gaps,
    ///         halts); trading on a point estimate inside a wide
    ///         interval is trading on a guess. Default 200 bps (2%).
    uint256 public maxConfBps = 200;

    mapping(address => bytes32) public feedIdOf;

    event FeedSet(address indexed token, bytes32 feedId);
    event MaxStalenessSet(uint256 maxStaleness);
    event MaxConfBpsSet(uint256 maxConfBps);

    error FeedNotSet(address token);
    error StalePrice(address token, uint256 publishTime, uint256 maxStaleness);
    error InvalidPythPrice(address token, int64 price);
    error PriceConfidenceTooWide(address token, uint64 conf, int64 price, uint256 maxConfBps);

    constructor(address pyth_) Ownable(msg.sender) {
        pyth = IPyth(pyth_);
    }

    function setFeed(address token, bytes32 feedId) external onlyOwner {
        feedIdOf[token] = feedId;
        emit FeedSet(token, feedId);
    }

    function setMaxStaleness(uint256 newMaxStaleness) external onlyOwner {
        maxStaleness = newMaxStaleness;
        emit MaxStalenessSet(newMaxStaleness);
    }

    function setMaxConfBps(uint256 newMaxConfBps) external onlyOwner {
        maxConfBps = newMaxConfBps;
        emit MaxConfBpsSet(newMaxConfBps);
    }

    /// @notice Push Hermes updateData onchain (keeper/agent refresh path).
    function updatePriceFeeds(bytes[] calldata updateData) external payable {
        pyth.updatePriceFeeds{value: msg.value}(updateData);
    }

    function getUpdateFee(bytes[] calldata updateData) external view returns (uint) {
        return pyth.getUpdateFee(updateData);
    }

    /// @inheritdoc IPriceOracle
    function getPrice(address token)
        external
        view
        override
        returns (uint256 price, uint256 updatedAt)
    {
        IPyth.Price memory p = _raw(token);
        _checkConf(token, p);
        return (_toUsdc6(token, p), p.publishTime);
    }

    /// @inheritdoc IPriceOracle
    function getPriceFresh(address token) external view override returns (uint256 price) {
        bytes32 feedId = feedIdOf[token];
        if (feedId == bytes32(0)) revert FeedNotSet(token);
        IPyth.Price memory p;
        try pyth.getPriceNoOlderThan(feedId, maxStaleness) returns (IPyth.Price memory fresh) {
            p = fresh;
        } catch {
            IPyth.Price memory last = pyth.getPriceUnsafe(feedId);
            revert StalePrice(token, last.publishTime, maxStaleness);
        }
        _checkConf(token, p);
        return _toUsdc6(token, p);
    }

    /// @inheritdoc IPriceOracle
    function isStale(address token) public view override returns (bool) {
        bytes32 feedId = feedIdOf[token];
        if (feedId == bytes32(0)) return true;
        IPyth.Price memory p = pyth.getPriceUnsafe(feedId);
        if (p.publishTime == 0 || p.price <= 0) return true;
        if (_confTooWide(p)) return true;
        return block.timestamp - p.publishTime > maxStaleness;
    }

    /// @dev conf is the interval half-width in the same units as price,
    ///      so conf * 10_000 / price is the half-width in bps.
    function _confTooWide(IPyth.Price memory p) internal view returns (bool) {
        return uint256(p.conf) * 10_000 / uint256(uint64(p.price)) > maxConfBps;
    }

    function _checkConf(address token, IPyth.Price memory p) internal view {
        if (p.price > 0 && _confTooWide(p)) {
            revert PriceConfidenceTooWide(token, p.conf, p.price, maxConfBps);
        }
    }

    function _raw(address token) internal view returns (IPyth.Price memory) {
        bytes32 feedId = feedIdOf[token];
        if (feedId == bytes32(0)) revert FeedNotSet(token);
        IPyth.Price memory p = pyth.getPriceUnsafe(feedId);
        if (p.publishTime == 0) revert FeedNotSet(token);
        return p;
    }

    /// @dev Pyth price = price × 10^expo (USD). Convert to mUSDC 6dp:
    ///      usdc6 = price × 10^(expo+6).
    function _toUsdc6(address token, IPyth.Price memory p) internal pure returns (uint256) {
        if (p.price <= 0) revert InvalidPythPrice(token, p.price);
        uint256 magnitude = uint256(uint64(p.price));
        int256 shift = int256(p.expo) + 6;
        if (shift >= 0) {
            return magnitude * (10 ** uint256(shift));
        }
        return magnitude / (10 ** uint256(-shift));
    }
}
