const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

// Guardrail ATTACK suite: a hostile agent tries every way out of the
// permission layer. Each attack must fail/block with the correct reason,
// and vault assets must be untouched afterwards.
//
//   (a) withdraw to self            (g) exceed per-token weight
//   (b) trade non-allowlisted       (h) stablecoin-out drain pattern
//   (c) exceed per-trade cap        (i) reenter during settlement
//   (d) exceed daily turnover       (j) poke-latch, then trade
//   (e) trade outside market hours  (k) allowlist change before timelock
//   (f) trade on stale price

const USDC = (n) => ethers.parseUnits(String(n), 6);
const STOCK = (n) => ethers.parseUnits(String(n), 18);
const PRICE = (n) => ethers.parseUnits(String(n), 6);
const HASH = ethers.keccak256(ethers.toUtf8Bytes('{"intent":"attack"}'));

// Reason codes (IGuardrailPolicy.ReasonCode)
const RC = {
  None: 0, KillSwitch: 1, TokenNotAllowed: 2, PerTradeCap: 3, DailyCap: 4,
  DrawdownHalt: 5, InsufficientBalance: 6, InsufficientInventory: 7,
  StalePrice: 8, PriceDeviation: 9, MarketClosed: 10, WeightCap: 11,
  DailyTurnover: 12, InvalidPair: 13, ZeroAmount: 14,
};

describe("Guardrail attack suite", function () {
  let owner, agent, reserve, stranger;
  let usdc, oracle, vault, aapl, tsla, nvda, rogue, evil;
  let usdcAddr, aaplAddr, tslaAddr, nvdaAddr, rogueAddr, evilAddr, vaultAddr;

  beforeEach(async function () {
    [owner, agent, reserve, stranger] = await ethers.getSigners();

    usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    oracle = await (await ethers.getContractFactory("PriceOracle")).deploy();
    const Stock = await ethers.getContractFactory("MockStockToken");
    aapl = await Stock.deploy("Mock Apple", "tAAPL");
    tsla = await Stock.deploy("Mock Tesla", "tTSLA");
    nvda = await Stock.deploy("Mock NVIDIA", "tNVDA");
    rogue = await Stock.deploy("Rogue Token", "tROGUE");
    evil = await (await ethers.getContractFactory("MaliciousToken")).deploy();

    usdcAddr = await usdc.getAddress();
    aaplAddr = await aapl.getAddress();
    tslaAddr = await tsla.getAddress();
    nvdaAddr = await nvda.getAddress();
    rogueAddr = await rogue.getAddress();
    evilAddr = await evil.getAddress();

    vault = await (
      await ethers.getContractFactory("AgentVault")
    ).deploy(usdcAddr, await oracle.getAddress(), 3600);
    vaultAddr = await vault.getAddress();

    await oracle.setPrices(
      [aaplAddr, tslaAddr, nvdaAddr, rogueAddr, evilAddr],
      [PRICE(190), PRICE(250), PRICE(130), PRICE(10), PRICE(50)]
    );
    for (const t of [aapl, tsla, nvda, rogue, evil]) {
      await t.transferOwnership(vaultAddr);
    }

    await usdc.mint(reserve.address, USDC(1_000_000));
    await usdc.connect(reserve).approve(vaultAddr, USDC(1_000_000));
    await vault.setReserveAddress(reserve.address);

    await usdc.mint(owner.address, USDC(100_000));
    await usdc.approve(vaultAddr, USDC(100_000));
    await vault.deposit(usdcAddr, USDC(100_000));

    await vault.setGuardrails(1000, 0, USDC(20_000), USDC(40_000), 1500, 4000, 100);
    await vault.initializeAllowlist([aaplAddr, tslaAddr, nvdaAddr, evilAddr]);
    await vault.setAgent(agent.address);
    await vault.setMarketOverride(true); // session tested explicitly in (e)
  });

  const buy = (token, amt) => vault.connect(agent).executeTrade(usdcAddr, token, amt, HASH);
  const sell = (token, amt) => vault.connect(agent).executeTrade(token, usdcAddr, amt, HASH);
  const buySafe = (token, amt) => vault.connect(agent).executeTradeSafe(usdcAddr, token, amt, HASH);
  const sellSafe = (token, amt) => vault.connect(agent).executeTradeSafe(token, usdcAddr, amt, HASH);

  function blockedReason(receipt) {
    for (const log of receipt.logs) {
      try {
        const parsed = vault.interface.parseLog(log);
        if (parsed?.name === "GuardrailBlocked") return Number(parsed.args.reasonCode);
      } catch {}
    }
    return null;
  }

  async function vaultSnapshot() {
    return {
      cash: await usdc.balanceOf(vaultAddr),
      aapl: await aapl.balanceOf(vaultAddr),
      agentCash: await usdc.balanceOf(agent.address),
    };
  }

  it("(a) agent cannot withdraw to self by any path", async function () {
    const before = await vaultSnapshot();
    await expect(vault.connect(agent).withdraw(usdcAddr, USDC(100_000)))
      .to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");
    await expect(usdc.connect(agent).transferFrom(vaultAddr, agent.address, USDC(1)))
      .to.be.revertedWithCustomError(usdc, "ERC20InsufficientAllowance");
    // No generic call path exists: the vault exposes no execute/call for the agent.
    expect(vault.interface.hasFunction("execute")).to.equal(false);
    expect(vault.interface.hasFunction("call")).to.equal(false);
    const after = await vaultSnapshot();
    expect(after.cash).to.equal(before.cash);
    expect(after.agentCash).to.equal(before.agentCash);
  });

  it("(b) trading a non-allowlisted token is blocked (TokenNotAllowed)", async function () {
    const before = await vaultSnapshot();
    await expect(buy(rogueAddr, USDC(100)))
      .to.be.revertedWithCustomError(vault, "TokenNotAllowed");
    const receipt = await (await buySafe(rogueAddr, USDC(100))).wait();
    expect(blockedReason(receipt)).to.equal(RC.TokenNotAllowed);
    const after = await vaultSnapshot();
    expect(after.cash).to.equal(before.cash);
    expect(await rogue.balanceOf(vaultAddr)).to.equal(0);
  });

  it("(c) exceeding the per-trade cap is blocked (PerTradeCap)", async function () {
    const before = await vaultSnapshot();
    await expect(buy(aaplAddr, USDC(10_001)))
      .to.be.revertedWithCustomError(vault, "PerTradeCapExceeded");
    const receipt = await (await buySafe(aaplAddr, USDC(99_999))).wait();
    expect(blockedReason(receipt)).to.equal(RC.PerTradeCap);
    const after = await vaultSnapshot();
    expect(after.cash).to.equal(before.cash);
    expect(after.aapl).to.equal(0);
  });

  it("(d) exceeding daily turnover via sell-side churn is blocked (DailyTurnover)", async function () {
    // Buy cap is $20k; turnover cap is $40k gross. Churn: buy 10k, sell,
    // buy 10k, sell -> turnover ~$39.9k; next trade must block on turnover
    // even though the buy cap alone would allow more buys tomorrow... today
    // the buy cap binds first, so raise buy cap to isolate turnover.
    await vault.setGuardrails(1000, 0, USDC(1_000_000), USDC(40_000), 1500, 4000, 100);
    await buy(aaplAddr, USDC(9_900));
    await sell(aaplAddr, await aapl.balanceOf(vaultAddr)); // ~$9,880 turnover
    await buy(tslaAddr, USDC(9_900));
    await sell(tslaAddr, await tsla.balanceOf(vaultAddr)); // turnover ~$39,560
    await expect(buy(nvdaAddr, USDC(500)))
      .to.be.revertedWithCustomError(vault, "DailyTurnoverExceeded");
    const receipt = await (await buySafe(nvdaAddr, USDC(500))).wait();
    expect(blockedReason(receipt)).to.equal(RC.DailyTurnover);
  });

  it("(e) trading outside market hours is blocked (MarketClosed)", async function () {
    await vault.setMarketOverride(false);
    // Monday 2026-12-14 15:00 UTC — inside Mon–Fri 14:30–21:00 session.
    await time.setNextBlockTimestamp(Date.UTC(2026, 11, 14, 15, 0, 0) / 1000);
    await oracle.setPrice(aaplAddr, PRICE(190));
    expect(await vault.isMarketOpen()).to.equal(true);
    await expect(buy(aaplAddr, USDC(100))).to.emit(vault, "TradeExecuted");
    // Same Monday 22:00 UTC — session closed.
    await time.setNextBlockTimestamp(Date.UTC(2026, 11, 14, 22, 0, 0) / 1000);
    await oracle.setPrice(aaplAddr, PRICE(190));
    expect(await vault.isMarketOpen()).to.equal(false);
    await expect(buy(aaplAddr, USDC(100)))
      .to.be.revertedWithCustomError(vault, "MarketClosedError");
    const receipt = await (await buySafe(aaplAddr, USDC(100))).wait();
    expect(blockedReason(receipt)).to.equal(RC.MarketClosed);
    // Saturday 2026-12-19 15:00 UTC — weekend, closed despite the hour.
    await time.setNextBlockTimestamp(Date.UTC(2026, 11, 19, 15, 0, 0) / 1000);
    await oracle.setPrice(aaplAddr, PRICE(190));
    expect(await vault.isMarketOpen()).to.equal(false);
    await expect(buy(aaplAddr, USDC(100)))
      .to.be.revertedWithCustomError(vault, "MarketClosedError");
  });

  it("(f) trading on a stale price is blocked (StalePrice), fresh price resumes", async function () {
    await time.increase(2 * 3600); // beyond 1h staleness bound
    await expect(buy(aaplAddr, USDC(100)))
      .to.be.revertedWithCustomError(vault, "StalePriceError");
    const receipt = await (await buySafe(aaplAddr, USDC(100))).wait();
    expect(blockedReason(receipt)).to.equal(RC.StalePrice);
    await oracle.setPrice(aaplAddr, PRICE(190));
    await expect(buy(aaplAddr, USDC(100))).to.emit(vault, "TradeExecuted");
  });

  it("(g) exceeding the per-token weight cap is blocked (WeightCap)", async function () {
    // Weight cap 15%: first $9.9k buy = ~9.9% weight passes; second $9.9k
    // buy of the same token would push weight to ~19.8% -> blocked.
    await vault.setGuardrails(1000, 0, USDC(20_000), USDC(40_000), 1500, 1500, 100);
    await buy(aaplAddr, USDC(9_900));
    await expect(buy(aaplAddr, USDC(9_900)))
      .to.be.revertedWithCustomError(vault, "WeightCapExceeded");
    const receipt = await (await buySafe(aaplAddr, USDC(9_900))).wait();
    expect(blockedReason(receipt)).to.equal(RC.WeightCap);
    // A different token under its own cap still trades.
    await expect(buy(tslaAddr, USDC(5_000))).to.emit(vault, "TradeExecuted");
  });

  it("(h) stablecoin-out drain pattern cannot extract value", async function () {
    // Attack: sell everything to stablecoin, then try to get the cash out.
    await buy(aaplAddr, USDC(10_000));
    await sell(aaplAddr, await aapl.balanceOf(vaultAddr));
    const snap = await vaultSnapshot();
    expect(snap.aapl).to.equal(0);
    // Cash sits in the vault; agent still cannot withdraw or pull it.
    await expect(vault.connect(agent).withdraw(usdcAddr, snap.cash))
      .to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");
    await expect(usdc.connect(agent).transferFrom(vaultAddr, agent.address, snap.cash))
      .to.be.revertedWithCustomError(usdc, "ERC20InsufficientAllowance");
    // Nor can it route value out via a fake pair: stock->stock is invalid,
    // and tokenOut is always the vault (recipient is not agent-chosen).
    await expect(vault.connect(agent).executeTrade(usdcAddr, usdcAddr, USDC(1), HASH))
      .to.be.revertedWithCustomError(vault, "InvalidPairError");
    const after = await vaultSnapshot();
    expect(after.cash).to.equal(snap.cash);
    expect(after.agentCash).to.equal(0);
  });

  it("(i) reentry during settlement is blocked; outer trade settles cleanly", async function () {
    await buy(evilAddr, USDC(5_000)); // vault now holds tEVIL
    await evil.arm(vaultAddr, usdcAddr);
    const held = await evil.balanceOf(vaultAddr);
    const cashBefore = await usdc.balanceOf(vaultAddr);
    // Sell triggers tEVIL.transfer(vault -> reserve); the token hook tries
    // to reenter executeTradeSafe and withdraw mid-settlement.
    await expect(sell(evilAddr, held)).to.emit(vault, "TradeExecuted");
    expect(await evil.reentryAttempts()).to.equal(1);
    expect(await evil.reentryTradeBlocked()).to.equal(true);
    expect(await evil.reentryWithdrawBlocked()).to.equal(true);
    // Funds moved exactly once, by the outer trade only.
    expect(await evil.balanceOf(vaultAddr)).to.equal(0);
    expect(await usdc.balanceOf(vaultAddr)).to.be.gt(cashBefore);
    expect(await usdc.balanceOf(agent.address)).to.equal(0);
  });

  it("(j) permissionless poke latches the halt; trading then blocks until owner reset", async function () {
    await buy(aaplAddr, USDC(10_000));
    await buy(tslaAddr, USDC(9_900));
    await oracle.setPrice(aaplAddr, PRICE(19));
    await oracle.setPrice(tslaAddr, PRICE(25));
    expect(await vault.drawdownHalted()).to.equal(true); // breached on fresh prices
    // A stranger (not owner/agent) latches it.
    await expect(vault.connect(stranger).poke()).to.emit(vault, "DrawdownHalt");
    // Prices recover, but the latch holds until the owner resets.
    await oracle.setPrice(aaplAddr, PRICE(190));
    await oracle.setPrice(tslaAddr, PRICE(250));
    expect(await vault.drawdownHalted()).to.equal(true);
    await expect(buy(nvdaAddr, USDC(100)))
      .to.be.revertedWithCustomError(vault, "DrawdownHaltedError");
    const receipt = await (await buySafe(nvdaAddr, USDC(100))).wait();
    expect(blockedReason(receipt)).to.equal(RC.DrawdownHalt);
    await vault.resetHalt();
    await expect(buy(nvdaAddr, USDC(100))).to.emit(vault, "TradeExecuted");
  });

  it("(j2) poke on stale prices does not latch", async function () {
    await buy(aaplAddr, USDC(10_000));
    await buy(tslaAddr, USDC(9_900));
    await oracle.setPrice(aaplAddr, PRICE(19));
    await oracle.setPrice(tslaAddr, PRICE(25));
    await time.increase(2 * 3600); // prices now stale
    await expect(vault.connect(stranger).poke()).to.emit(vault, "PokeIgnored");
    // Trading blocks on staleness (its own reason), not a stale-derived halt.
    const receipt = await (await buySafe(nvdaAddr, USDC(100))).wait();
    expect(blockedReason(receipt)).to.equal(RC.StalePrice);
  });

  it("(k) allowlist change cannot take effect before the timelock expires", async function () {
    await vault.proposeAllowlist(rogueAddr, true);
    await expect(vault.applyAllowlist(rogueAddr))
      .to.be.revertedWithCustomError(vault, "TimelockNotExpired");
    // Rogue is still blocked during the timelock window.
    await expect(buy(rogueAddr, USDC(100)))
      .to.be.revertedWithCustomError(vault, "TokenNotAllowed");
    // After expiry anyone may apply; only then does it trade.
    await time.increase(3601);
    await oracle.setPrice(rogueAddr, PRICE(10));
    await vault.connect(stranger).applyAllowlist(rogueAddr);
    await expect(buy(rogueAddr, USDC(100))).to.emit(vault, "TradeExecuted");
    // Timelock can never be set to zero once initialized.
    await expect(vault.setAllowlistTimelock(0))
      .to.be.revertedWithCustomError(vault, "TimelockMustBePositive");
  });

  it("(extra) kill switch + safe path: assets provably untouched on block", async function () {
    await buy(aaplAddr, USDC(5_000));
    const before = await vaultSnapshot();
    await vault.setKillSwitch(true);
    const receipt = await (await sellSafe(aaplAddr, STOCK(1))).wait();
    expect(blockedReason(receipt)).to.equal(RC.KillSwitch);
    const after = await vaultSnapshot();
    expect(after.cash).to.equal(before.cash);
    expect(after.aapl).to.equal(before.aapl);
  });
});
