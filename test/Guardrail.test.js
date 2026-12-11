const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

// Guardrail test suite (v2 API): every guardrail must provably block its
// violation, the happy path must work, and the agent must never be able
// to withdraw.
//
// API changes vs v1 (per Opus 5.5 review):
//   - executeTrade(token, side, amountIn, minOut)
//     -> executeTrade(tokenIn, tokenOut, amountIn, reasoningHash)
//   - TradeRejected -> GuardrailBlocked (IGuardrailPolicy event)
//   - setAllowlist -> initializeAllowlist + proposeAllowlist/applyAllowlist
//   - setGuardrails gains dailyTurnoverCapUsdc, maxWeightBps, maxDeviationBps
//   - Market-hours guardrail: setup enables the owner demo override so
//     session timing does not interfere; session behavior itself is
//     covered in Attack.test.js.

const USDC = (n) => ethers.parseUnits(String(n), 6); // mUSDC 6dp
const STOCK = (n) => ethers.parseUnits(String(n), 18); // stock 18dp
const PRICE = (n) => ethers.parseUnits(String(n), 6); // $ per share, 6dp
const HASH = ethers.keccak256(ethers.toUtf8Bytes('{"intent":"test"}'));

describe("Guardrail AgentVault", function () {
  let owner, agent, reserve, stranger;
  let usdc, oracle, vault, aapl, tsla, nvda, rogue;
  let usdcAddr, aaplAddr, tslaAddr, nvdaAddr, rogueAddr, vaultAddr;

  beforeEach(async function () {
    [owner, agent, reserve, stranger] = await ethers.getSigners();

    usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    oracle = await (await ethers.getContractFactory("PriceOracle")).deploy();
    const Stock = await ethers.getContractFactory("MockStockToken");
    aapl = await Stock.deploy("Mock Apple", "tAAPL");
    tsla = await Stock.deploy("Mock Tesla", "tTSLA");
    nvda = await Stock.deploy("Mock NVIDIA", "tNVDA");
    rogue = await Stock.deploy("Rogue Token", "tROGUE"); // never allowlisted

    usdcAddr = await usdc.getAddress();
    aaplAddr = await aapl.getAddress();
    tslaAddr = await tsla.getAddress();
    nvdaAddr = await nvda.getAddress();
    rogueAddr = await rogue.getAddress();

    vault = await (
      await ethers.getContractFactory("AgentVault")
    ).deploy(usdcAddr, await oracle.getAddress(), 3600); // 1h allowlist timelock
    vaultAddr = await vault.getAddress();

    // Prices: AAPL $190, TSLA $250, NVDA $130, ROGUE $10
    await oracle.setPrices(
      [aaplAddr, tslaAddr, nvdaAddr, rogueAddr],
      [PRICE(190), PRICE(250), PRICE(130), PRICE(10)]
    );

    // Vault mints mock stock on buys -> transfer token ownership to vault.
    for (const t of [aapl, tsla, nvda, rogue]) {
      await t.transferOwnership(vaultAddr);
    }

    // Reserve backs sells: fund with mUSDC and approve the vault for the
    // exact funded amount (no standing excess allowance).
    await usdc.mint(reserve.address, USDC(1_000_000));
    await usdc.connect(reserve).approve(vaultAddr, USDC(1_000_000));
    await vault.setReserveAddress(reserve.address);

    // Owner funds the vault with $100k mUSDC.
    await usdc.mint(owner.address, USDC(100_000));
    await usdc.approve(vaultAddr, USDC(100_000));
    await vault.deposit(usdcAddr, USDC(100_000));

    // Guardrails: 10% per-trade cap, $20k daily buy cap, $40k daily
    // turnover cap, 15% max drawdown, 40% single-token weight cap,
    // 1% max price deviation.
    await vault.setGuardrails(1000, 0, USDC(20_000), USDC(40_000), 1500, 4000, 100);
    await vault.initializeAllowlist([aaplAddr, tslaAddr, nvdaAddr]);
    await vault.setAgent(agent.address);
    // Demo override: market treated as open (session rules tested separately).
    await vault.setMarketOverride(true);
  });

  const buy = (token, usdcAmt) =>
    vault.connect(agent).executeTrade(usdcAddr, token, usdcAmt, HASH);
  const sell = (token, stockAmt) =>
    vault.connect(agent).executeTrade(token, usdcAddr, stockAmt, HASH);

  function blockedReason(receipt) {
    for (const log of receipt.logs) {
      try {
        const parsed = vault.interface.parseLog(log);
        if (parsed?.name === "GuardrailBlocked") return Number(parsed.args.reasonCode);
      } catch {}
    }
    return null;
  }

  describe("happy path", function () {
    it("agent can buy within guardrails; portfolio accounting is exact", async function () {
      const before = await vault.portfolioValue();
      await expect(buy(aaplAddr, USDC(5_000))).to.emit(vault, "TradeExecuted");
      const stockBal = await aapl.balanceOf(vaultAddr);
      // $5,000 less 0.1% fee = $4,995 / $190 = 26.289... shares
      expect(stockBal).to.equal((USDC(4_995) * 10n ** 18n) / PRICE(190));
      const after = await vault.portfolioValue();
      // Value drops only by the fee ($5, ±1 wei conversion rounding).
      expect(before - after).to.be.closeTo(USDC(5), 2);
    });

    it("agent can sell back to cash", async function () {
      await buy(tslaAddr, USDC(5_000));
      const held = await tsla.balanceOf(vaultAddr);
      await expect(sell(tslaAddr, held)).to.emit(vault, "TradeExecuted");
      expect(await tsla.balanceOf(vaultAddr)).to.equal(0);
      // Two 0.1% fees on $5k ≈ $10 total cost (rounding aside).
      const value = await vault.portfolioValue();
      expect(value).to.be.closeTo(USDC(99_990), USDC(1));
    });

    it("previewTrade and checkPolicy agree with execution", async function () {
      const [ok, , notional, out, minOut] = await vault.previewTrade(usdcAddr, nvdaAddr, USDC(1_000));
      expect(ok).to.equal(true);
      expect(notional).to.equal(USDC(1_000));
      expect(out).to.equal((USDC(999) * 10n ** 18n) / PRICE(130));
      // minOut = fairOut * (1 - 1% deviation tolerance)
      expect(minOut).to.equal((((USDC(1_000) * 10n ** 18n) / PRICE(130)) * 9900n) / 10000n);
      const [allowed, code] = await vault.checkPolicy(agent.address, usdcAddr, nvdaAddr, USDC(1_000));
      expect(allowed).to.equal(true);
      expect(code).to.equal(0);
    });

    it("TradeExecuted carries the reasoningHash", async function () {
      const tx = await buy(aaplAddr, USDC(1_000));
      const receipt = await tx.wait();
      let seen = null;
      for (const log of receipt.logs) {
        try {
          const parsed = vault.interface.parseLog(log);
          if (parsed?.name === "TradeExecuted") seen = parsed.args.reasoningHash;
        } catch {}
      }
      expect(seen).to.equal(HASH);
    });
  });

  describe("guardrail: per-trade cap", function () {
    it("trade above 10% of portfolio reverts PerTradeCapExceeded", async function () {
      await expect(buy(aaplAddr, USDC(10_001)))
        .to.be.revertedWithCustomError(vault, "PerTradeCapExceeded");
    });

    it("trade exactly at the cap passes", async function () {
      await expect(buy(aaplAddr, USDC(10_000))).to.emit(vault, "TradeExecuted");
    });

    it("absolute per-trade cap is enforced when set", async function () {
      await vault.setGuardrails(0, USDC(2_000), USDC(20_000), USDC(40_000), 1500, 4000, 100);
      await expect(buy(aaplAddr, USDC(2_001)))
        .to.be.revertedWithCustomError(vault, "PerTradeCapExceeded");
      await expect(buy(aaplAddr, USDC(2_000))).to.emit(vault, "TradeExecuted");
    });
  });

  describe("guardrail: allowlist", function () {
    it("non-allowlisted token reverts TokenNotAllowed", async function () {
      await expect(buy(rogueAddr, USDC(100)))
        .to.be.revertedWithCustomError(vault, "TokenNotAllowed");
    });

    it("timelocked removal blocks further trades once applied", async function () {
      await buy(aaplAddr, USDC(1_000));
      await vault.proposeAllowlist(aaplAddr, false);
      // Still tradable until the timelock matures and the change is applied.
      await expect(sell(aaplAddr, STOCK(1))).to.emit(vault, "TradeExecuted");
      await time.increase(3601);
      await oracle.setPrice(aaplAddr, PRICE(190)); // refresh staleness
      await vault.applyAllowlist(aaplAddr);
      await expect(sell(aaplAddr, STOCK(1)))
        .to.be.revertedWithCustomError(vault, "TokenNotAllowed");
    });
  });

  describe("guardrail: daily caps", function () {
    it("cumulative buy volume above daily buy cap reverts DailyCapExceeded", async function () {
      await buy(aaplAddr, USDC(10_000));
      await buy(tslaAddr, USDC(9_900)); // day buys = $19.9k
      await expect(buy(nvdaAddr, USDC(201)))
        .to.be.revertedWithCustomError(vault, "DailyCapExceeded");
    });

    it("daily counters reset on the next UTC day", async function () {
      await buy(aaplAddr, USDC(10_000));
      await buy(tslaAddr, USDC(9_900));
      await time.increase(24 * 3600);
      // Refresh all held prices (freshness gate covers held tokens too).
      await oracle.setPrices([aaplAddr, tslaAddr, nvdaAddr], [PRICE(190), PRICE(250), PRICE(130)]);
      await expect(buy(nvdaAddr, USDC(1_000))).to.emit(vault, "TradeExecuted");
    });
  });

  describe("guardrail: kill switch", function () {
    it("kill switch blocks all trades until released", async function () {
      await vault.setKillSwitch(true);
      await expect(buy(aaplAddr, USDC(100)))
        .to.be.revertedWithCustomError(vault, "KillSwitchActive");
      await vault.setKillSwitch(false);
      await expect(buy(aaplAddr, USDC(100))).to.emit(vault, "TradeExecuted");
    });
  });

  describe("guardrail: max-drawdown halt", function () {
    it("drawdown beyond 15% halts trading; owner reset resumes", async function () {
      await buy(aaplAddr, USDC(10_000)); // ~52.6 shares
      await buy(tslaAddr, USDC(9_900));
      await oracle.setPrice(aaplAddr, PRICE(19)); // -90%
      await oracle.setPrice(tslaAddr, PRICE(25)); // -90%
      // Value ≈ $80k + $1k + $1k = $82k → drawdown ≈ 18% > 15%.
      expect(await vault.currentDrawdownBps()).to.be.gte(1500);
      await expect(buy(nvdaAddr, USDC(100)))
        .to.be.revertedWithCustomError(vault, "DrawdownHaltedError");
      expect(await vault.drawdownHalted()).to.equal(true);
      await vault.resetHalt();
      await expect(buy(nvdaAddr, USDC(100))).to.emit(vault, "TradeExecuted");
    });

    it("DrawdownHalt event fires when the halt trips", async function () {
      await buy(aaplAddr, USDC(10_000));
      await buy(tslaAddr, USDC(9_900));
      await oracle.setPrice(aaplAddr, PRICE(19));
      await oracle.setPrice(tslaAddr, PRICE(25));
      await expect(
        vault.connect(agent).executeTradeSafe(usdcAddr, nvdaAddr, USDC(100), HASH)
      ).to.emit(vault, "DrawdownHalt");
    });
  });

  describe("audit trail: executeTradeSafe", function () {
    it("blocked attempts emit GuardrailBlocked with reason and return 0", async function () {
      await vault.setKillSwitch(true);
      const tx = await vault.connect(agent).executeTradeSafe(usdcAddr, aaplAddr, USDC(100), HASH);
      const receipt = await tx.wait();
      expect(blockedReason(receipt)).to.equal(1); // 1 = KillSwitch
      expect(await aapl.balanceOf(vaultAddr)).to.equal(0); // assets untouched
    });

    it("per-trade cap block is recorded onchain with reasoningHash", async function () {
      const tx = await vault.connect(agent).executeTradeSafe(usdcAddr, aaplAddr, USDC(50_000), HASH);
      const receipt = await tx.wait();
      expect(blockedReason(receipt)).to.equal(3); // 3 = PerTradeCap
      let hashSeen = null;
      for (const log of receipt.logs) {
        try {
          const parsed = vault.interface.parseLog(log);
          if (parsed?.name === "GuardrailBlocked") hashSeen = parsed.args.reasoningHash;
        } catch {}
      }
      expect(hashSeen).to.equal(HASH);
    });
  });

  describe("access control", function () {
    it("agent cannot withdraw", async function () {
      await expect(vault.connect(agent).withdraw(usdcAddr, USDC(1)))
        .to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");
    });

    it("agent cannot change guardrails, allowlist, or kill switch", async function () {
      await expect(vault.connect(agent).setGuardrails(0, 0, 0, 0, 0, 0, 0))
        .to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");
      await expect(vault.connect(agent).setKillSwitch(false))
        .to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");
      await expect(vault.connect(agent).proposeAllowlist(rogueAddr, true))
        .to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");
    });

    it("non-agent cannot trade", async function () {
      await expect(vault.connect(stranger).executeTrade(usdcAddr, aaplAddr, USDC(100), HASH))
        .to.be.revertedWithCustomError(vault, "NotAgent");
      await expect(vault.connect(owner).executeTrade(usdcAddr, aaplAddr, USDC(100), HASH))
        .to.be.revertedWithCustomError(vault, "NotAgent");
    });

    it("owner can withdraw anytime, even with kill switch on", async function () {
      await vault.setKillSwitch(true);
      const before = await usdc.balanceOf(owner.address);
      await vault.withdraw(usdcAddr, USDC(40_000));
      expect(await usdc.balanceOf(owner.address)).to.equal(before + USDC(40_000));
    });

    it("vault grants no standing approvals to anyone", async function () {
      expect(await usdc.allowance(vaultAddr, agent.address)).to.equal(0);
      expect(await usdc.allowance(vaultAddr, stranger.address)).to.equal(0);
      expect(await aapl.allowance(vaultAddr, agent.address)).to.equal(0);
      // Agent cannot pull vault funds via transferFrom.
      await expect(usdc.connect(agent).transferFrom(vaultAddr, agent.address, USDC(1)))
        .to.be.revertedWithCustomError(usdc, "ERC20InsufficientAllowance");
    });
  });

  describe("oracle safety", function () {
    it("stale price blocks trading with StalePriceError", async function () {
      await time.increase(2 * 3600); // maxStaleness = 1h
      await expect(buy(aaplAddr, USDC(100)))
        .to.be.revertedWithCustomError(vault, "StalePriceError");
      await oracle.setPrice(aaplAddr, PRICE(190));
      await expect(buy(aaplAddr, USDC(100))).to.emit(vault, "TradeExecuted");
    });

    it("unset price blocks trading with StalePriceError", async function () {
      const fresh = await (await ethers.getContractFactory("MockStockToken")).deploy("New", "tNEW");
      const freshAddr = await fresh.getAddress();
      await vault.proposeAllowlist(freshAddr, true);
      await time.increase(3601);
      await vault.applyAllowlist(freshAddr);
      await expect(buy(freshAddr, USDC(100)))
        .to.be.revertedWithCustomError(vault, "StalePriceError");
    });
  });

  describe("balance & deviation guards", function () {
    it("buying more than vault cash reverts (caps disabled)", async function () {
      await vault.setGuardrails(0, 0, 0, 0, 0, 0, 0);
      await expect(buy(aaplAddr, USDC(100_001)))
        .to.be.revertedWithCustomError(vault, "InsufficientBalance");
    });

    it("selling more stock than held reverts", async function () {
      await expect(sell(aaplAddr, STOCK(1)))
        .to.be.revertedWithCustomError(vault, "InsufficientBalance");
    });

    it("sell exceeding reserve cash reverts InsufficientInventory", async function () {
      await vault.setGuardrails(0, 0, 0, 0, 0, 0, 0);
      await buy(aaplAddr, USDC(50_000));
      // Drain the reserve so it cannot pay out (it also received the buy proceeds).
      const reserveBal = await usdc.balanceOf(reserve.address);
      await usdc.connect(reserve).transfer(stranger.address, reserveBal);
      const held = await aapl.balanceOf(vaultAddr);
      await expect(sell(aaplAddr, held))
        .to.be.revertedWithCustomError(vault, "InsufficientInventory");
    });

    it("execution deviating beyond maxDeviationBps reverts PriceDeviationExceeded", async function () {
      // Fee is 10bps; tolerance 5bps -> every fill deviates too far.
      await vault.setGuardrails(1000, 0, USDC(20_000), USDC(40_000), 1500, 4000, 5);
      await expect(buy(aaplAddr, USDC(1_000)))
        .to.be.revertedWithCustomError(vault, "PriceDeviationExceeded");
      // Tolerance 100bps -> fills pass.
      await vault.setGuardrails(1000, 0, USDC(20_000), USDC(40_000), 1500, 4000, 100);
      await expect(buy(aaplAddr, USDC(1_000))).to.emit(vault, "TradeExecuted");
    });

    it("invalid pairs revert InvalidPairError", async function () {
      // stock -> stock must route via the stablecoin leg
      await expect(vault.connect(agent).executeTrade(aaplAddr, tslaAddr, STOCK(1), HASH))
        .to.be.revertedWithCustomError(vault, "InvalidPairError");
      // same-token
      await expect(vault.connect(agent).executeTrade(aaplAddr, aaplAddr, STOCK(1), HASH))
        .to.be.revertedWithCustomError(vault, "InvalidPairError");
    });
  });
});
