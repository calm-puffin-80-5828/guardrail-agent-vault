// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title MockPyth — test double for Pyth Core, used to unit-test
///        PythPriceAdapter conversion and staleness behavior locally.
contract MockPyth {
    struct Price {
        int64 price;
        uint64 conf;
        int32 expo;
        uint publishTime;
    }

    mapping(bytes32 => Price) private _prices;

    error StalePrice();

    function setPrice(bytes32 id, int64 price, int32 expo, uint publishTime) external {
        _prices[id] = Price(price, 0, expo, publishTime);
    }

    function setPriceWithConf(bytes32 id, int64 price, uint64 conf, int32 expo, uint publishTime) external {
        _prices[id] = Price(price, conf, expo, publishTime);
    }

    function getPriceNoOlderThan(bytes32 id, uint age) external view returns (Price memory) {
        Price memory p = _prices[id];
        if (p.publishTime == 0 || block.timestamp - p.publishTime > age) revert StalePrice();
        return p;
    }

    function getPriceUnsafe(bytes32 id) external view returns (Price memory) {
        return _prices[id];
    }

    function updatePriceFeeds(bytes[] calldata) external payable {}

    function getUpdateFee(bytes[] calldata) external pure returns (uint) {
        return 0;
    }
}
