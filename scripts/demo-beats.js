#!/usr/bin/env node
/**
 * Onchain demo beats for Guardrail on Base Sepolia (video storyboard source).
 * Beats: withdraw-revert cold open -> compliant buy -> 3 blocks
 * (PerTradeCap / TokenNotAllowed / MarketClosed) -> stranger poke latches
 * DrawdownHalt -> agent trade blocked -> owner reset -> resume.
 * Every tx hash + Basescan link is written to demo-beats.json.
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const dep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments.json"), "utf8"));
const wallets = JSON.parse(fs.readFileSync(path.join(ROOT, "wallets.json"), "utf8"));
const C = dep.contracts;

const VAULT_ABI = [
  "function withdraw(address,uint256) external",
  "function executeTradeSafe(address,address,uint256,bytes32) returns (uint256)",
  "function previewTrade(address,address,uint256) view returns (bool,uint8,uint256,uint256,uint256)",
  "function setMarketOverride(bool) external",
  "function setGuardrails(uint256,uint256,uint256,uint256,uint256,uint256,uint256) external",
  "function guardrails() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,bool)",
  "function poke() returns (bool)",
  "function resetHalt() external",
  "function drawdownHalted() view returns (bool)",
  "function portfolioValue() view returns (uint256)",
  "function currentDrawdownBps() view returns (uint256)",
  "function isMarketOpen() view returns (bool)",
  "event GuardrailBlocked(address indexed agent,address tokenIn,address tokenOut,uint256 amountIn,uint8 reason,bytes32 reasoningHash)",
  "event TradeExecuted(address indexed agent,address tokenIn,address tokenOut,uint256 amountIn,uint256 amountOut,bytes32 reasoningHash)",
];
const ADAPTER_ABI = [
  "function updatePriceFeeds(bytes[]) payable",
  "function getUpdateFee(bytes[]) view returns (uint256)",
  "function isStale(address) view returns (bool)",
  "function getPrice(address) view returns (uint256,uint256)",
];

const REASONS = ["None","KillSwitch","DrawdownHalt","MarketClosed","StalePrice","TokenNotAllowed","InvalidPair","PerTradeCap","DailyBuyCap","DailyTurnoverCap","WeightCap","InsufficientBalance","Slippage","ZeroAmount","Unknown"];
const scan = (h) => `https://sepolia.basescan.org/tx/${h}`;
const beats = [];
function beat(name, tx, extra = {}) {
  const b = { name, tx: tx?.hash || null, basescan: tx ? scan(tx.hash) : null, ...extra };
  beats.push(b);
  console.log(`BEAT ${name}: ${b.tx || "-"} ${JSON.stringify(extra)}`);
  return b;
}
const rh = (s) => ethers.keccak256(ethers.toUtf8Bytes(s));

(async () => {
  const provider = new ethers.JsonRpcProvider(process.env.BASE_SEPOLIA_RPC || "https://sepolia.base.org");
  const owner = new ethers.Wallet(wallets.deployer.privateKey, provider);
  const agent = new ethers.Wallet(wallets.agent.privateKey, provider);
  const vaultO = new ethers.Contract(C.AgentVault, VAULT_ABI, owner);
  const vaultA = new ethers.Contract(C.AgentVault, VAULT_ABI, agent);
  const adapter = new ethers.Contract(C.Oracle, ADAPTER_ABI, owner);

  // 0. fund agent + a fresh stranger wallet for the poke beat
  const stranger = ethers.Wallet.createRandom().connect(provider);
  for (const [to, amt] of [[agent.address, "0.05"], [stranger.address, "0.01"]]) {
    const bal = await provider.getBalance(to);
    if (bal < ethers.parseEther("0.005")) {
      const tx = await owner.sendTransaction({ to, value: ethers.parseEther(amt) });
      await tx.wait();
      console.log("funded", to, amt);
    }
  }

  // 1. refresh prices: Pyth via Hermes (needs PYTH_API_KEY) or mock setPrices
  const feeds = dep.oracleKind === 'pyth' ? (dep.pythFeeds || {}) : {};
  if (dep.oracleKind !== 'pyth') {
    const mock = new ethers.Contract(C.Oracle, ["function setPrices(address[],uint256[])","function getPrice(address) view returns (uint256,uint256)"], owner);
    const init = dep.initialPricesUsd || {};
    const addrs = [C.tAAPL, C.tTSLA, C.tNVDA];
    const prices = addrs.map((a, i) => BigInt(Math.round((Object.values(init)[i] || 100) * 1e6)));
    const tx0 = await mock.setPrices(addrs, prices);
    await tx0.wait();
    beat("mock-price-refresh", tx0);
  }
  const ids = Object.values(feeds);
  if (ids.length) {
    const url = "https://hermes.pyth.network/v2/updates/price/latest?" + ids.map((i) => `ids[]=${i}`).join("&") + "&encoding=hex";
    const headers = process.env.PYTH_API_KEY ? { Authorization: `Bearer ${process.env.PYTH_API_KEY}` } : {};
    const j = await (await fetch(url, { headers })).json();
    if (!j.binary) throw new Error('Hermes response missing binary (key?): ' + JSON.stringify(j).slice(0, 200));
    const updateData = j.binary.data.map((d) => "0x" + d);
    const fee = await adapter.getUpdateFee(updateData);
    const tx = await adapter.updatePriceFeeds(updateData, { value: fee });
    await tx.wait();
    beat("pyth-price-push", tx, { feeds: Object.keys(feeds) });
  }
  for (const [sym, addr] of Object.entries({tAAPL:C.tAAPL,tTSLA:C.tTSLA,tNVDA:C.tNVDA})) {
    const [p] = await adapter.getPrice(addr);
    console.log(sym, "price", ethers.formatUnits(p, 8), "stale", await adapter.isStale(addr));
  }

  // 2. cold open: agent tries to withdraw -> revert (tx still lands, status 0)
  try {
    const tx = await vaultA.withdraw(C.MockUSDC, 100000n * 1000000n, { gasLimit: 200000 });
    const rc = await tx.wait().catch((e) => e.receipt);
    beat("withdraw-revert", tx, { status: rc?.status ?? 0 });
  } catch (e) {
    beat("withdraw-revert", e.receipt ? { hash: e.receipt.hash } : null, { reverted: true, err: String(e.message).slice(0, 120) });
  }

  // 3. owner opens market via demo override (event-logged), compliant buy
  let tx = await vaultO.setMarketOverride(true);
  await tx.wait();
  beat("market-override-on", tx);
  const usdc = C.MockUSDC, tAAPL = C.tAAPL;
  const g0 = await vaultO.guardrails();
  tx = await vaultO.setGuardrails(2500n, 25000n * 1000000n, 40000n * 1000000n, 60000n * 1000000n, 500n, 4000n, 100n); // (perTradeBps, perTradeUsdc, dailyCap, turnover, maxDrawdownBps, maxWeightBps, maxDeviationBps)
  await tx.wait();
  beat("demo-guardrails-set", tx, { perTradeCapUsd: 25000, perTradeCapBps: 2500, drawdownThresholdBps: 500, maxWeightBps: 4000 });
  const buyAmt = 20000n * 1000000n; // $20,000 position so a 40% crash = 800bps portfolio drawdown
  const prev = await vaultA.previewTrade(usdc, tAAPL, buyAmt);
  console.log("preview buy:", prev.map(String).join(","));
  tx = await vaultA.executeTradeSafe(usdc, tAAPL, buyAmt, rh(JSON.stringify({ beat: "compliant-buy", sym: "tAAPL", usd: 500 })));
  let rc = await tx.wait();
  beat("compliant-buy", tx, { status: rc.status });

  // 4. three blocks
  tx = await vaultA.executeTradeSafe(usdc, tAAPL, 50000n * 1000000n, rh("beat:per-trade-cap"));
  rc = await tx.wait();
  beat("block-per-trade-cap", tx, { status: rc.status });
  const rogue = "0x000000000000000000000000000000000000dEaD";
  tx = await vaultA.executeTradeSafe(usdc, rogue, buyAmt, rh("beat:token-not-allowed"));
  rc = await tx.wait();
  beat("block-token-not-allowed", tx, { status: rc.status });
  tx = await vaultO.setMarketOverride(false);
  await tx.wait();
  beat("market-override-off", tx);
  tx = await vaultA.executeTradeSafe(usdc, tAAPL, buyAmt, rh("beat:market-closed"));
  rc = await tx.wait();
  beat("block-market-closed", tx, { status: rc.status, marketOpen: await vaultA.isMarketOpen() });
  tx = await vaultO.setMarketOverride(true);
  await tx.wait();

  // 5. drawdown poke: owner temporarily sets a 1bp drawdown threshold so the
  //    real (tiny) post-trade drawdown trips it; a stranger pokes the latch.
  const g = await vaultO.guardrails();
  console.log("guardrails before:", g.map(String).join(","));
  console.log("drawdown bps now:", (await vaultO.currentDrawdownBps()).toString(), "portfolio:", (await vaultO.portfolioValue()).toString());
  if (dep.oracleKind !== 'pyth') {
    const mock = new ethers.Contract(C.Oracle, ["function setPrice(address,uint256)","function getPrice(address) view returns (uint256,uint256)"], owner);
    const [p0] = await mock.getPrice(tAAPL);
    const txc = await mock.setPrice(tAAPL, (p0 * 60n) / 100n);
    await txc.wait();
    beat("mock-price-crash-40pct", txc, { drawdownBps: (await vaultO.currentDrawdownBps()).toString() });
  } else {
    tx = await vaultO.setGuardrails(g[0], g[1], g[2], g[3], g[4], 1n, g[6]);
    await tx.wait();
    beat("drawdown-threshold-1bp", tx);
  }
  const vaultS = new ethers.Contract(C.AgentVault, VAULT_ABI, stranger);
  tx = await vaultS.poke();
  rc = await tx.wait();
  beat("stranger-poke", tx, { status: rc.status, halted: await vaultO.drawdownHalted(), stranger: stranger.address });
  tx = await vaultA.executeTradeSafe(tAAPL, usdc, 1000000n, rh("beat:stop-loss-blocked"));
  rc = await tx.wait();
  beat("block-drawdown-halt", tx, { status: rc.status });
  tx = await vaultO.resetHalt();
  await tx.wait();
  beat("owner-reset-halt", tx, { halted: await vaultO.drawdownHalted() });
  // restore original guardrails + a resume trade
  tx = await vaultO.setGuardrails(g0[0], g0[1], g0[2], g0[3], g0[4], g0[5], g0[6]);
  await tx.wait();
  beat("guardrails-restored", tx);
  if (dep.oracleKind !== 'pyth') {
    const mock = new ethers.Contract(C.Oracle, ["function setPrice(address,uint256)","function getPrice(address) view returns (uint256,uint256)"], owner);
    const [pc] = await mock.getPrice(tAAPL);
    const txr = await mock.setPrice(tAAPL, (pc * 100n) / 60n);
    await txr.wait();
    beat("mock-price-restored", txr);
  }
  tx = await vaultA.executeTradeSafe(usdc, tAAPL, 100n * 1000000n, rh("beat:resume-buy"));
  rc = await tx.wait();
  beat("resume-buy", tx, { status: rc.status });

  fs.writeFileSync(path.join(ROOT, "demo-beats.json"), JSON.stringify({ generatedAt: new Date().toISOString(), vault: C.AgentVault, beats }, null, 2));
  console.log("DONE. beats:", beats.length);
})().catch((e) => { console.error("FAILED:", e.message); fs.writeFileSync(path.join(ROOT, "demo-beats.json"), JSON.stringify({ error: e.message, beats }, null, 2)); process.exit(1); });
