const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

// PythPriceAdapter unit tests against MockPyth: conversion math,
// staleness semantics, unset-feed behavior.

const USDC6 = (n) => ethers.parseUnits(String(n), 6);
const AAPL_FEED = "0x49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688";

describe("PythPriceAdapter", function () {
  let owner, token, mockPyth, adapter, tokenAddr;

  beforeEach(async function () {
    [owner] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockStockToken")).deploy("Mock Apple", "tAAPL");
    tokenAddr = await token.getAddress();
    mockPyth = await (await ethers.getContractFactory("MockPyth")).deploy();
    adapter = await (await ethers.getContractFactory("PythPriceAdapter")).deploy(
      await mockPyth.getAddress()
    );
    await adapter.setFeed(tokenAddr, AAPL_FEED);
  });

  it("converts Pyth (price, expo) to mUSDC 6dp", async function () {
    const now = await time.latest();
    // $190.25 with expo -5 -> 19025000
    await mockPyth.setPrice(AAPL_FEED, 19025000, -5, now);
    const [price, updatedAt] = await adapter.getPrice(tokenAddr);
    expect(price).to.equal(USDC6("190.25"));
    expect(updatedAt).to.equal(now);
    expect(await adapter.getPriceFresh(tokenAddr)).to.equal(USDC6("190.25"));
    expect(await adapter.isStale(tokenAddr)).to.equal(false);
  });

  it("handles expo -8 (typical equity feed precision)", async function () {
    const now = await time.latest();
    // $250.00 with expo -8 -> 25000000000
    await mockPyth.setPrice(AAPL_FEED, 25000000000n, -8, now);
    expect(await adapter.getPriceFresh(tokenAddr)).to.equal(USDC6(250));
  });

  it("stale Pyth price: getPriceFresh reverts StalePrice, isStale true", async function () {
    const now = await time.latest();
    await mockPyth.setPrice(AAPL_FEED, 19025000, -5, now - 2 * 3600);
    expect(await adapter.isStale(tokenAddr)).to.equal(true);
    await expect(adapter.getPriceFresh(tokenAddr))
      .to.be.revertedWithCustomError(adapter, "StalePrice");
    // Raw getPrice still returns the last value (valuation path).
    const [price] = await adapter.getPrice(tokenAddr);
    expect(price).to.equal(USDC6("190.25"));
  });

  it("unset feed: isStale true, getPriceFresh reverts FeedNotSet", async function () {
    const other = await (await ethers.getContractFactory("MockStockToken")).deploy("X", "tX");
    const otherAddr = await other.getAddress();
    expect(await adapter.isStale(otherAddr)).to.equal(true);
    await expect(adapter.getPriceFresh(otherAddr))
      .to.be.revertedWithCustomError(adapter, "FeedNotSet");
  });

  it("non-positive Pyth price is rejected", async function () {
    const now = await time.latest();
    await mockPyth.setPrice(AAPL_FEED, 0, -5, now);
    expect(await adapter.isStale(tokenAddr)).to.equal(true);
    await expect(adapter.getPrice(tokenAddr))
      .to.be.revertedWithCustomError(adapter, "InvalidPythPrice");
  });

  it("wide confidence interval: getPriceFresh reverts, isStale true (Slither Medium fix)", async function () {
    const now = await time.latest();
    // $190.25, conf 5% of price (951250) > default maxConfBps 200 (2%)
    await mockPyth.setPriceWithConf(AAPL_FEED, 19025000, 951250, -5, now);
    expect(await adapter.isStale(tokenAddr)).to.equal(true);
    await expect(adapter.getPriceFresh(tokenAddr))
      .to.be.revertedWithCustomError(adapter, "PriceConfidenceTooWide");
    await expect(adapter.getPrice(tokenAddr))
      .to.be.revertedWithCustomError(adapter, "PriceConfidenceTooWide");
  });

  it("confidence within bound passes; owner can widen the bound", async function () {
    const now = await time.latest();
    // conf 1% of price (190250) < 200 bps bound
    await mockPyth.setPriceWithConf(AAPL_FEED, 19025000, 190250, -5, now);
    expect(await adapter.isStale(tokenAddr)).to.equal(false);
    expect(await adapter.getPriceFresh(tokenAddr)).to.equal(USDC6("190.25"));
    // 5% conf blocked at 200, allowed after owner raises bound to 600
    await mockPyth.setPriceWithConf(AAPL_FEED, 19025000, 951250, -5, now);
    await adapter.setMaxConfBps(600);
    expect(await adapter.getPriceFresh(tokenAddr)).to.equal(USDC6("190.25"));
  });

  it("vault trades against the Pyth adapter end-to-end (fresh), blocks when stale", async function () {
    const [o, agent, reserve] = await ethers.getSigners();
    const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    const usdcAddr = await usdc.getAddress();
    const vault = await (await ethers.getContractFactory("AgentVault")).deploy(
      usdcAddr, await adapter.getAddress(), 3600
    );
    const vaultAddr = await vault.getAddress();
    await token.transferOwnership(vaultAddr);
    await usdc.mint(reserve.address, USDC6(1_000_000));
    await usdc.connect(reserve).approve(vaultAddr, USDC6(1_000_000));
    await vault.setReserveAddress(reserve.address);
    await usdc.mint(o.address, USDC6(100_000));
    await usdc.approve(vaultAddr, USDC6(100_000));
    await vault.deposit(usdcAddr, USDC6(100_000));
    await vault.setGuardrails(1000, 0, USDC6(20_000), USDC6(40_000), 1500, 4000, 100);
    await vault.initializeAllowlist([tokenAddr]);
    await vault.setAgent(agent.address);
    await vault.setMarketOverride(true);

    const HASH = ethers.keccak256(ethers.toUtf8Bytes("{}"));
    const now = await time.latest();
    await mockPyth.setPrice(AAPL_FEED, 19025000, -5, now);
    await expect(vault.connect(agent).executeTrade(usdcAddr, tokenAddr, USDC6(1_000), HASH))
      .to.emit(vault, "TradeExecuted");

    // Feed goes stale (market closed): the staleness guardrail blocks.
    await time.increase(2 * 3600);
    await expect(vault.connect(agent).executeTrade(usdcAddr, tokenAddr, USDC6(1_000), HASH))
      .to.be.revertedWithCustomError(vault, "StalePriceError");
  });
});
