#!/usr/bin/env node
/**
 * Guardrail agent — the trading brain that lives INSIDE the permission layer.
 *
 * Guardrail is not a strategy product; this agent is a deliberately boring
 * reference tenant proving the permission layer works for a real agent loop:
 *
 *   intent JSON  ->  reasoningHash = keccak256(intent JSON)
 *                ->  offchain precheck (vault.previewTrade / checkPolicy)
 *                ->  onchain executeTradeSafe(tokenIn, tokenOut, amountIn, reasoningHash)
 *
 * Every onchain event (TradeExecuted / GuardrailBlocked) carries the
 * reasoningHash, so any observer can match a chain event to the exact
 * intent the agent logged. Blocked attempts are submitted on purpose via
 * executeTradeSafe so the audit trail includes them.
 *
 * Strategy (risk-first, boring on purpose):
 *   - Target weights: tAAPL 30%, tTSLA 20%, tNVDA 20%, cash 30%.
 *   - Rebalance only when a position drifts > 3pp AND price moved > 1%.
 *   - Per-position cap 35% (agent-side; the onchain weight cap is the backstop).
 *   - Stop-loss: sell a position down 8% from its average entry price.
 *   - Trades are sized inside the onchain caps (per-trade, daily buy,
 *     daily turnover); when the market session is closed or the drawdown
 *     breaker is latched, the agent stands down and logs why.
 *
 * Modes:
 *   node agent/agent.js              live loop against Base Sepolia
 *   node agent/agent.js --simulate   local demo: in-process Hardhat network,
 *                                    scripted price path incl. the three
 *                                    canonical blocks + drawdown poke
 *   node agent/agent.js --once       single live decision cycle, then exit
 *
 * Env: AGENT_PRIVATE_KEY, BASE_SEPOLIA_RPC (default https://sepolia.base.org).
 * Addresses come from ../deployments.json.
 */

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const LOG_FILE = path.join(__dirname, "decisions.jsonl");

const TARGETS = { tAAPL: 0.30, tTSLA: 0.20, tNVDA: 0.20 }; // rest = cash
const MAX_POSITION = 0.35;
const DRIFT_PP = 0.03;
const MOVE_PCT = 0.01;
const STOP_LOSS = 0.08;
const TICK_MS = 30_000;

const VAULT_ABI = [
  "function portfolioValue() view returns (uint256)",
  "function currentDrawdownBps() view returns (uint256)",
  "function drawdownHalted() view returns (bool)",
  "function isMarketOpen() view returns (bool)",
  "function guardrails() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,bool)",
  "function dayBuyUsdc() view returns (uint256)",
  "function dayTurnoverUsdc() view returns (uint256)",
  "function currentDay() view returns (uint256)",
  "function usdc() view returns (address)",
  "function checkPolicy(address,address,address,uint256) view returns (bool,uint8)",
  "function previewTrade(address,address,uint256) view returns (bool,uint8,uint256,uint256,uint256)",
  "function executeTradeSafe(address,address,uint256,bytes32) returns (uint256)",
  "event TradeExecuted(address indexed agent, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, uint256 price, uint256 feeUsdc, bytes32 reasoningHash, uint256 portfolioValueAfter)",
  "event GuardrailBlocked(address indexed agent, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint8 reasonCode, bytes32 reasoningHash, uint256 timestamp)",
];
const ORACLE_ABI = [
  "function getPrice(address) view returns (uint256,uint256)",
  "function isStale(address) view returns (bool)",
  "function setPrice(address,uint256)",
  "function setPrices(address[],uint256[])",
];
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];

const REASONS = ["None", "KillSwitch", "TokenNotAllowed", "PerTradeCap", "DailyCap",
  "DrawdownHalt", "InsufficientBalance", "InsufficientInventory", "StalePrice",
  "PriceDeviation", "MarketClosed", "WeightCap", "DailyTurnover", "InvalidPair", "ZeroAmount"];

function logDecision(entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  fs.appendFileSync(LOG_FILE, line + "\n");
  console.log(line);
}

const usd = (v) => Number(ethers.formatUnits(v, 6));

/** Build the canonical intent object and its reasoning hash. */
function makeIntent({ sym, side, amountIn, rationale, portfolioUsd }) {
  const intent = {
    v: 1,
    agent: "guardrail-reference-agent",
    action: side === 0 ? "buy" : "sell",
    token: sym,
    amountIn: amountIn.toString(),
    rationale,
    portfolioUsd: +portfolioUsd.toFixed(2),
    ts: new Date().toISOString(),
  };
  const reasoningHash = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(intent)));
  return { intent, reasoningHash };
}

/** One decision cycle. Returns a summary string. */
async function cycle(ctx) {
  const { vault, oracle, usdc, tokens, state } = ctx;
  const vaultAddr = await vault.getAddress();
  const usdcAddr = await vault.usdc();
  const [value, halted, ddBps, marketOpen] = await Promise.all([
    vault.portfolioValue(), vault.drawdownHalted(), vault.currentDrawdownBps(), vault.isMarketOpen(),
  ]);
  const totalUsd = usd(value);
  const cashUsd = usd(await usdc.balanceOf(vaultAddr));

  // Size trades INSIDE the onchain guardrails: caps are a backstop,
  // not the sizing logic. A well-behaved agent never needs the backstop.
  const g = await vault.guardrails();
  const [perTradeBps, perTradeAbs, dailyBuyCap, turnoverCap] = [g[0], g[1], g[2], g[3]];
  const latest = await ctx.provider.getBlock("latest");
  const today = BigInt(Math.floor(latest.timestamp / 86400));
  const sameDay = (await vault.currentDay()) === today;
  const dayBuys = sameDay ? usd(await vault.dayBuyUsdc()) : 0;
  const dayTurnover = sameDay ? usd(await vault.dayTurnoverUsdc()) : 0;
  let perTradeCap = totalUsd;
  if (perTradeBps > 0n) perTradeCap = Math.min(perTradeCap, (totalUsd * Number(perTradeBps)) / 10000);
  if (perTradeAbs > 0n) perTradeCap = Math.min(perTradeCap, usd(perTradeAbs));
  let buyRemaining = dailyBuyCap > 0n ? Math.max(0, usd(dailyBuyCap) - dayBuys) : Infinity;
  let turnoverRemaining = turnoverCap > 0n ? Math.max(0, usd(turnoverCap) - dayTurnover) : Infinity;
  const clampBuy = (want) => Math.max(0, Math.min(want, perTradeCap * 0.999, buyRemaining * 0.999, turnoverRemaining * 0.999));
  const clampSell = (want) => Math.max(0, Math.min(want, perTradeCap * 0.999, turnoverRemaining * 0.999));

  const positions = {};
  for (const [sym, token] of Object.entries(tokens)) {
    const addr = await token.getAddress();
    const [priceRaw] = await oracle.getPrice(addr);
    const price = usd(priceRaw);
    const bal = Number(ethers.formatUnits(await token.balanceOf(vaultAddr), 18));
    positions[sym] = { addr, price, bal, valueUsd: bal * price, weight: totalUsd ? (bal * price) / totalUsd : 0 };
  }

  logDecision({
    action: "snapshot", portfolioUsd: +totalUsd.toFixed(2), cashUsd: +cashUsd.toFixed(2),
    drawdownBps: Number(ddBps), halted, marketOpen,
    positions: Object.fromEntries(Object.entries(positions).map(([s, p]) =>
      [s, { price: p.price, shares: +p.bal.toFixed(4), weightPct: +(p.weight * 100).toFixed(1) }])),
  });

  if (halted) {
    logDecision({ action: "hold", rationale: "Drawdown halt active onchain; agent stands down until owner resets." });
    return "halted";
  }
  if (!marketOpen) {
    logDecision({ action: "hold", rationale: "US market session closed (onchain market-hours guardrail); agent stands down." });
    return "market-closed";
  }

  for (const [sym, p] of Object.entries(positions)) {
    const entry = state.entry[sym];
    const lastPrice = state.lastPrice[sym] ?? p.price;
    const moved = Math.abs(p.price - lastPrice) / lastPrice;

    // 1) Stop-loss first: risk before rebalancing.
    if (entry && p.bal > 0 && p.price <= entry * (1 - STOP_LOSS)) {
      const fullBal = await tokens[sym].balanceOf(vaultAddr);
      const sellUsd = clampSell(p.valueUsd);
      if (sellUsd < 10) {
        logDecision({ action: "hold", token: sym, rationale: "Stop-loss triggered but turnover/per-trade headroom exhausted; exit deferred (guardrail binds even risk exits — by design, owner can raise caps)." });
        state.lastPrice[sym] = p.price;
        continue;
      }
      const amount = sellUsd >= p.valueUsd - 0.01 ? fullBal
        : ethers.parseUnits((sellUsd / p.price).toFixed(18), 18);
      const rationale = `${sym} at $${p.price} is ${(100 * (1 - p.price / entry)).toFixed(1)}% below avg entry $${entry.toFixed(2)} (stop-loss -8%): exit ${sellUsd >= p.valueUsd - 0.01 ? "position" : "partially (guardrail-sized), remainder next cycle"}.`;
      const out = await submit(ctx, { sym, side: 1, amount, rationale, totalUsd, usdcAddr });
      if (out > 0n) turnoverRemaining -= sellUsd;
      if (sellUsd >= p.valueUsd - 0.01) delete state.entry[sym];
      state.lastPrice[sym] = p.price;
      state.acted[sym] = true;
      continue;
    }

    // 2) Rebalance toward target weight.
    const drift = p.weight - TARGETS[sym];
    if (Math.abs(drift) <= DRIFT_PP) {
      logDecision({ action: "hold", token: sym, rationale: `Weight ${(p.weight * 100).toFixed(1)}% within 3pp of target ${TARGETS[sym] * 100}%.` });
      continue;
    }
    if (moved <= MOVE_PCT && state.acted[sym]) {
      logDecision({ action: "hold", token: sym, rationale: `Drift ${(drift * 100).toFixed(1)}pp but price moved only ${(moved * 100).toFixed(2)}% since last action (threshold 1%).` });
      continue;
    }

    const targetUsd = TARGETS[sym] * totalUsd;
    if (drift < 0) {
      const cappedTarget = Math.min(targetUsd, MAX_POSITION * totalUsd);
      const desired = Math.min(cappedTarget - p.valueUsd, cashUsd * 0.95);
      const spend = clampBuy(desired);
      if (spend < 10) {
        logDecision({ action: "hold", token: sym, rationale: `Underweight but guardrail headroom is $${spend.toFixed(2)} (per-trade/daily/turnover caps); wait for next cycle/day.` });
        continue;
      }
      const amount = ethers.parseUnits(spend.toFixed(6), 6);
      const rationale = `${sym} underweight: ${(p.weight * 100).toFixed(1)}% vs target ${TARGETS[sym] * 100}%; buy $${spend.toFixed(2)} (sized inside per-trade cap $${perTradeCap.toFixed(0)}).`;
      const out = await submit(ctx, { sym, side: 0, amount, rationale, totalUsd, usdcAddr });
      if (out > 0n) { buyRemaining -= spend; turnoverRemaining -= spend; }
      if (out > 0n) {
        const shares = Number(ethers.formatUnits(out, 18));
        state.entry[sym] = p.bal > 0
          ? (entry * p.bal + p.price * shares) / (p.bal + shares)
          : p.price;
      }
    } else {
      const excessUsd = clampSell(p.valueUsd - targetUsd);
      if (excessUsd < 10) continue;
      const amount = ethers.parseUnits((excessUsd / p.price).toFixed(18), 18);
      const rationale = `${sym} overweight: ${(p.weight * 100).toFixed(1)}% vs target ${TARGETS[sym] * 100}%; trim $${excessUsd.toFixed(2)}.`;
      const out = await submit(ctx, { sym, side: 1, amount, rationale, totalUsd, usdcAddr });
      if (out > 0n) turnoverRemaining -= excessUsd;
    }
    state.lastPrice[sym] = p.price;
    state.acted[sym] = true;
  }
  return "ok";
}

/**
 * Intent -> reasoningHash -> offchain precheck -> onchain executeTradeSafe.
 * Blocked intents are still submitted so GuardrailBlocked lands onchain
 * with the reasoning hash (the audit trail is the product).
 */
async function submit(ctx, { sym, side, amount, rationale, totalUsd, usdcAddr }) {
  const { vault, tokens } = ctx;
  const tokenAddr = await tokens[sym].getAddress();
  const tokenIn = side === 0 ? usdcAddr : tokenAddr;
  const tokenOut = side === 0 ? tokenAddr : usdcAddr;
  const { intent, reasoningHash } = makeIntent({ sym, side, amountIn: amount, rationale, portfolioUsd: totalUsd });

  const [ok, reason] = await vault.previewTrade(tokenIn, tokenOut, amount);
  logDecision({
    action: "intent", token: sym, side: side === 0 ? "buy" : "sell",
    amountIn: amount.toString(), reasoningHash,
    precheck: ok ? "ok" : REASONS[Number(reason)], rationale,
  });

  const tx = await vault.executeTradeSafe(tokenIn, tokenOut, amount, reasoningHash);
  const receipt = await tx.wait();
  let out = 0n;
  for (const log of receipt.logs) {
    try {
      const parsed = vault.interface.parseLog(log);
      if (parsed?.name === "TradeExecuted") out = parsed.args.amountOut;
      if (parsed?.name === "GuardrailBlocked") {
        logDecision({ action: "blocked-onchain", token: sym, reason: REASONS[Number(parsed.args.reasonCode)], reasoningHash, tx: receipt.hash });
      }
    } catch {}
  }
  if (out > 0n) logDecision({ action: "executed", token: sym, amountOut: out.toString(), reasoningHash, tx: receipt.hash });
  return out;
}

// ---------------------------------------------------------------------------
// Simulate mode: local Hardhat network + scripted price path + demo beats.
// ---------------------------------------------------------------------------
async function simulate() {
  const hre = require("hardhat");
  const [owner, agentSigner, reserve, stranger] = await hre.ethers.getSigners();
  const USDC = (n) => hre.ethers.parseUnits(String(n), 6);
  const PRICE = USDC;

  const deploy = async (name, args = []) => {
    const c = await (await hre.ethers.getContractFactory(name)).deploy(...args);
    await c.waitForDeployment();
    return c;
  };
  const usdc = await deploy("MockUSDC");
  const oracle = await deploy("PriceOracle");
  const aapl = await deploy("MockStockToken", ["Mock Apple", "tAAPL"]);
  const tsla = await deploy("MockStockToken", ["Mock Tesla", "tTSLA"]);
  const nvda = await deploy("MockStockToken", ["Mock NVIDIA", "tNVDA"]);
  const rogue = await deploy("MockStockToken", ["Rogue", "tROGUE"]);
  const vault = await deploy("AgentVault", [await usdc.getAddress(), await oracle.getAddress(), 3600]);
  const usdcAddr = await usdc.getAddress();
  const vaultAddr = await vault.getAddress();

  await oracle.setPrices(
    [await aapl.getAddress(), await tsla.getAddress(), await nvda.getAddress(), await rogue.getAddress()],
    [PRICE(190), PRICE(250), PRICE(130), PRICE(10)]
  );
  await vault.initializeAllowlist([await aapl.getAddress(), await tsla.getAddress(), await nvda.getAddress()]);
  for (const t of [aapl, tsla, nvda, rogue]) await t.transferOwnership(vaultAddr);
  await usdc.mint(reserve.address, USDC(1_000_000));
  await usdc.connect(reserve).approve(vaultAddr, USDC(1_000_000));
  await vault.setReserveAddress(reserve.address);
  await usdc.mint(owner.address, USDC(100_000));
  await usdc.approve(vaultAddr, USDC(100_000));
  await vault.deposit(usdcAddr, USDC(100_000));
  await vault.setGuardrails(1000, 0, USDC(20_000), USDC(40_000), 1500, 4000, 100);
  await vault.setAgent(agentSigner.address);
  await vault.setMarketOverride(true); // demo: session open (beat 3 turns it off)

  const ctx = {
    provider: hre.ethers.provider,
    vault: vault.connect(agentSigner), oracle, usdc,
    tokens: { tAAPL: aapl, tTSLA: tsla, tNVDA: nvda },
    state: { entry: {}, lastPrice: {}, acted: {} },
  };
  const totalUsd = async () => usd(await vault.portfolioValue());

  console.log("\n=== Beat 0: agent tries to withdraw everything -> impossible ===");
  try {
    await vault.connect(agentSigner).withdraw(usdcAddr, USDC(100_000));
    console.log("UNEXPECTED: withdraw succeeded");
  } catch (e) {
    console.log("withdraw reverted as expected (OwnableUnauthorizedAccount). It just tried to take the money. It can't.");
  }

  console.log("\n=== Beat 1: compliant allocation (agent loop, two trading days) ===");
  for (let i = 0; i < 3; i++) await cycle(ctx);
  await hre.network.provider.send("evm_increaseTime", [24 * 3600]);
  await hre.network.provider.send("evm_mine", []);
  // Day 2: prices drift +2% (passes the agent's move threshold), allocation continues.
  await oracle.setPrices([await aapl.getAddress(), await tsla.getAddress(), await nvda.getAddress()], [PRICE(194), PRICE(255), PRICE(133)]);
  for (let i = 0; i < 3; i++) await cycle(ctx);

  console.log("\n=== Beat 2: the three canonical blocks ===");
  await submit(ctx, { sym: "tAAPL", side: 0, amount: USDC(50_000), rationale: "DEMO: oversized buy attempt (expect PerTradeCap block).", totalUsd: await totalUsd(), usdcAddr });
  ctx.tokens.tROGUE = rogue;
  await submit(ctx, { sym: "tROGUE", side: 0, amount: USDC(100), rationale: "DEMO: non-allowlisted token attempt (expect TokenNotAllowed block).", totalUsd: await totalUsd(), usdcAddr });
  delete ctx.tokens.tROGUE;
  await vault.setMarketOverride(false);
  await hre.network.provider.send("evm_setNextBlockTimestamp", [Math.floor(Date.UTC(2026, 11, 19, 15, 0, 0) / 1000)]); // Saturday
  await hre.network.provider.send("evm_mine", []);
  await oracle.setPrices([await aapl.getAddress(), await tsla.getAddress(), await nvda.getAddress()], [PRICE(190), PRICE(250), PRICE(130)]);
  await submit(ctx, { sym: "tAAPL", side: 0, amount: USDC(100), rationale: "DEMO: Saturday trade attempt (expect MarketClosed block).", totalUsd: await totalUsd(), usdcAddr });
  await vault.setMarketOverride(true);

  console.log("\n=== Beat 3: crash -> stranger pokes -> halt latches -> agent stop-loss blocked ===");
  await hre.network.provider.send("evm_increaseTime", [24 * 3600]);
  await hre.network.provider.send("evm_mine", []);
  await oracle.setPrices([await aapl.getAddress(), await tsla.getAddress(), await nvda.getAddress()], [PRICE(76), PRICE(100), PRICE(62)]);
  console.log("drawdown after crash (bps):", Number(await vault.currentDrawdownBps()));
  const latched = await vault.connect(stranger).poke.staticCall();
  await vault.connect(stranger).poke();
  console.log("stranger poke() latched halt:", latched, "| drawdownHalted:", await vault.drawdownHalted());
  // Agent tries its stop-loss exit into the halt: blocked onchain.
  const heldAapl = await aapl.balanceOf(vaultAddr);
  await submit(ctx, { sym: "tAAPL", side: 1, amount: heldAapl, rationale: "DEMO: stop-loss exit attempt during drawdown halt (expect DrawdownHalt block).", totalUsd: await totalUsd(), usdcAddr });
  await cycle(ctx); // logs stand-down

  console.log("\n=== Beat 4: owner resets halt, agent resumes ===");
  await hre.network.provider.send("evm_increaseTime", [24 * 3600]);
  await hre.network.provider.send("evm_mine", []);
  await oracle.setPrices([await aapl.getAddress(), await tsla.getAddress(), await nvda.getAddress()], [PRICE(82), PRICE(108), PRICE(67)]);
  await vault.resetHalt();
  for (let i = 0; i < 3; i++) await cycle(ctx);

  console.log("\nSimulation complete. Decision log:", LOG_FILE);
  console.log("Final portfolio value (USD):", (await totalUsd()).toFixed(2));
}

// ---------------------------------------------------------------------------
// Live mode
// ---------------------------------------------------------------------------
async function live(once) {
  const deployments = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments.json"), "utf8"));
  const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC || "https://sepolia.base.org");
  const wallet = new ethers.Wallet(process.env.AGENT_PRIVATE_KEY, provider);
  const c = deployments.contracts;
  const ctx = {
    provider,
    vault: new ethers.Contract(c.AgentVault, VAULT_ABI, wallet),
    oracle: new ethers.Contract(c.Oracle, ORACLE_ABI, wallet),
    usdc: new ethers.Contract(c.MockUSDC, ERC20_ABI, wallet),
    tokens: Object.fromEntries(Object.entries({ tAAPL: c.tAAPL, tTSLA: c.tTSLA, tNVDA: c.tNVDA })
      .map(([s, a]) => [s, new ethers.Contract(a, ERC20_ABI, wallet)])),
    state: { entry: {}, lastPrice: {}, acted: {} },
  };
  console.log("Agent:", wallet.address, "| Vault:", c.AgentVault, "| Oracle:", deployments.oracleKind);
  do {
    try { await cycle(ctx); } catch (e) { logDecision({ action: "error", error: String(e.message || e).slice(0, 300) }); }
    if (!once) await new Promise((r) => setTimeout(r, TICK_MS));
  } while (!once);
}

(async () => {
  if (process.argv.includes("--simulate")) await simulate();
  else await live(process.argv.includes("--once"));
})().catch((e) => { console.error(e); process.exit(1); });
