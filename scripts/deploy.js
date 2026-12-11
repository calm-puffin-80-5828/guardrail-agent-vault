// Deploy Guardrail to Base Sepolia (or local hardhat network for dry-runs).
//
//   npx hardhat run scripts/deploy.js --network baseSepolia
//   npx hardhat run scripts/deploy.js --network hardhat        (local demo)
//
// Env (see .env.example):
//   DEPLOYER_PRIVATE_KEY  owner/deployer key (testnet only)
//   AGENT_PRIVATE_KEY     agent key (optional; defaults to a fresh wallet
//                         whose address is printed — fund it with testnet ETH)
//   BASE_SEPOLIA_RPC      optional RPC override
//   ORACLE                "pyth" (real Pyth equity feeds, default on
//                         baseSepolia) or "mock" (owner-updated demo
//                         oracle; required for video recording outside US
//                         market hours, when Pyth equity feeds go stale)
//   DEMO_MARKET_OVERRIDE  "1" to deploy with the market-hours demo
//                         override ON (video recording outside session;
//                         the override is event-logged onchain)
//
// The deployer doubles as the demo reserve counterparty: it is funded with
// mock USDC and approves the vault for the exact funded amount so sells
// can settle. Mock stock token ownership is transferred to the vault so
// buys can mint against the reserve.

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const USDC = (n) => hre.ethers.parseUnits(String(n), 6);
const PRICE = (n) => hre.ethers.parseUnits(String(n), 6);

// Pyth Core on Base Sepolia + Equity.US.<T>/USD feed IDs.
const PYTH_CORE_BASE_SEPOLIA = "0xA2aa501b19aff244D90cc15a4Cf739D2725B5729";
const PYTH_FEEDS = {
  tAAPL: "0x49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688",
  tTSLA: "0x16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1",
  tNVDA: "0xb1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593",
};

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const isSepolia = hre.network.name === "baseSepolia";
  const oracleKind = (process.env.ORACLE || (isSepolia ? "pyth" : "mock")).toLowerCase();
  console.log("Deployer/owner/reserve:", deployer.address);
  console.log("Network:", hre.network.name, "| Oracle:", oracleKind);

  const agentWallet = process.env.AGENT_PRIVATE_KEY
    ? new hre.ethers.Wallet(process.env.AGENT_PRIVATE_KEY)
    : hre.ethers.Wallet.createRandom();
  console.log("Agent address:", agentWallet.address);
  if (!process.env.AGENT_PRIVATE_KEY) {
    console.log("⚠  Fresh agent wallet created. Save this key for the agent script:");
    console.log("   AGENT_PRIVATE_KEY=" + agentWallet.privateKey);
    console.log("   Fund it with a little Base Sepolia ETH for gas.");
  }

  const deploy = async (name, args = []) => {
    const c = await (await hre.ethers.getContractFactory(name)).deploy(...args);
    await c.waitForDeployment();
    console.log(`${name}: ${await c.getAddress()}`);
    return c;
  };

  const usdc = await deploy("MockUSDC");
  const aapl = await deploy("MockStockToken", ["Mock Apple", "tAAPL"]);
  const tsla = await deploy("MockStockToken", ["Mock Tesla", "tTSLA"]);
  const nvda = await deploy("MockStockToken", ["Mock NVIDIA", "tNVDA"]);
  const stocks = { tAAPL: aapl, tTSLA: tsla, tNVDA: nvda };
  const prices = { tAAPL: 190, tTSLA: 250, tNVDA: 130 };

  let oracle;
  if (oracleKind === "pyth") {
    if (!isSepolia) throw new Error("ORACLE=pyth requires --network baseSepolia (Pyth Core address is Base Sepolia-specific)");
    oracle = await deploy("PythPriceAdapter", [PYTH_CORE_BASE_SEPOLIA]);
    for (const [sym, t] of Object.entries(stocks)) {
      await oracle.setFeed(await t.getAddress(), PYTH_FEEDS[sym]);
    }
    console.log("Pyth feeds wired. Keeper must push Hermes updateData via adapter.updatePriceFeeds before trading;");
    console.log("equity feeds go stale outside US market hours — the staleness guardrail will block trades then (by design).");
  } else {
    oracle = await deploy("PriceOracle");
    await oracle.setPrices(
      [await aapl.getAddress(), await tsla.getAddress(), await nvda.getAddress()],
      [PRICE(prices.tAAPL), PRICE(prices.tTSLA), PRICE(prices.tNVDA)]
    );
  }

  const vault = await deploy("AgentVault", [
    await usdc.getAddress(), await oracle.getAddress(), 3600, // 1h allowlist timelock
  ]);

  // One-time allowlist initialization (later changes are timelocked).
  await vault.initializeAllowlist([
    await aapl.getAddress(), await tsla.getAddress(), await nvda.getAddress(),
  ]);
  for (const t of Object.values(stocks)) {
    await t.transferOwnership(await vault.getAddress());
  }

  // Reserve = deployer: fund + exact-amount approval (no standing excess).
  await usdc.mint(deployer.address, USDC(1_100_000));
  await usdc.approve(await vault.getAddress(), USDC(1_000_000));
  await vault.setReserveAddress(deployer.address);

  // Seed the vault with $100k mock USDC and set guardrails.
  await vault.deposit(await usdc.getAddress(), USDC(100_000));
  await vault.setGuardrails(
    1000, // per-trade cap: 10% of portfolio
    0, // absolute per-trade cap: off
    USDC(20_000), // daily buy cap: $20k
    USDC(40_000), // daily turnover cap (gross): $40k
    1500, // max drawdown: 15%
    4000, // single-token weight cap: 40%
    100 // max price deviation vs oracle: 1%
  );
  // Market session default (constructor): Mon–Fri 14:30–21:00 UTC.
  if (process.env.DEMO_MARKET_OVERRIDE === "1") {
    await vault.setMarketOverride(true);
    console.log("⚠  Market-hours demo override ON (event-logged). Turn off for the MarketClosed demo beat.");
  }
  await vault.setAgent(agentWallet.address);

  const out = {
    network: hre.network.name,
    chainId: Number((await hre.ethers.provider.getNetwork()).chainId),
    deployedAt: new Date().toISOString(),
    owner: deployer.address,
    agent: agentWallet.address,
    reserve: deployer.address,
    oracleKind,
    contracts: {
      MockUSDC: await usdc.getAddress(),
      Oracle: await oracle.getAddress(),
      AgentVault: await vault.getAddress(),
      tAAPL: await aapl.getAddress(),
      tTSLA: await tsla.getAddress(),
      tNVDA: await nvda.getAddress(),
    },
    initialPricesUsd: prices,
    pythFeeds: oracleKind === "pyth" ? PYTH_FEEDS : undefined,
    guardrails: {
      perTradeCapBps: 1000, dailyBuyCapUsdc: "20000", dailyTurnoverCapUsdc: "40000",
      maxDrawdownBps: 1500, maxWeightBps: 4000, maxDeviationBps: 100, feeBps: 10,
      marketHoursUtc: "Mon-Fri 14:30-21:00", allowlistTimelockSeconds: 3600,
    },
  };

  const file = path.join(__dirname, "..", "deployments.json");
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log("\nWrote", file);
  console.log("\nDashboard config (paste into dashboard/index.html CONFIG):");
  console.log(JSON.stringify({
    vault: out.contracts.AgentVault,
    oracle: out.contracts.Oracle,
    usdc: out.contracts.MockUSDC,
    tokens: { tAAPL: out.contracts.tAAPL, tTSLA: out.contracts.tTSLA, tNVDA: out.contracts.tNVDA },
  }, null, 2));
  console.log("\nBaseScan (Sepolia): https://sepolia.basescan.org/address/" + out.contracts.AgentVault);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
