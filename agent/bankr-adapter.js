#!/usr/bin/env node
/**
 * Bankr x Guardrail integration stub.
 *
 * Bankr (https://bankr.bot) is an AI-agent wallet + execution layer: a
 * Bankr agent holds a wallet (Base/Ethereum/Polygon/Unichain + Solana)
 * and can submit arbitrary contract calls through its Wallet API
 * (POST https://api.bankr.bot/wallet/submit, X-API-Key auth).
 *
 * Guardrail is the permission layer Bankr agents don't have:
 *
 *     Bankr wants to trade. Guardrail makes misbehavior impossible.
 *
 * Integration (mainnet shape — Bankr has no testnet, so this stub runs
 * in dry-run against the Base Sepolia vault and prints the exact payload
 * a Bankr wallet would submit):
 *
 *   1. Owner deploys AgentVault and calls setAgent(<Bankr wallet address>).
 *   2. The Bankr agent builds an intent JSON (what/why/how much).
 *   3. reasoningHash = keccak256(intent JSON).
 *   4. Offchain precheck: vault.checkPolicy(bankrWallet, tokenIn, tokenOut, amountIn).
 *   5. Bankr Wallet API submits vault.executeTradeSafe(tokenIn, tokenOut,
 *      amountIn, reasoningHash) from the Bankr wallet.
 *   6. The vault enforces policy onchain: inside the guardrails the trade
 *      executes; outside them it lands as a GuardrailBlocked event.
 *      The Bankr wallet can never withdraw, exceed caps, trade
 *      non-allowlisted tokens, trade while the market is closed, or
 *      trade on stale prices — not because Bankr promises not to, but
 *      because the contract makes it impossible.
 *
 * Usage:
 *   node agent/bankr-adapter.js --dry-run           (default; prints payload)
 *   BANKR_API_KEY=... BANKR_LIVE=1 node agent/bankr-adapter.js --live
 *     (mainnet only; refuses to run without BANKR_LIVE=1)
 *
 * Config: agent/bankr.config.json (see bankr.config.example.json).
 * The Bankr API key comes from the BANKR_API_KEY env var only — never
 * put it in the config file.
 */

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const VAULT_ABI = [
  "function checkPolicy(address,address,address,uint256) view returns (bool,uint8)",
  "function executeTradeSafe(address,address,uint256,bytes32) returns (uint256)",
];
const REASONS = ["None", "KillSwitch", "TokenNotAllowed", "PerTradeCap", "DailyCap",
  "DrawdownHalt", "InsufficientBalance", "InsufficientInventory", "StalePrice",
  "PriceDeviation", "MarketClosed", "WeightCap", "DailyTurnover", "InvalidPair", "ZeroAmount"];

function loadConfig() {
  const file = path.join(__dirname, "bankr.config.json");
  if (!fs.existsSync(file)) {
    console.error("Missing agent/bankr.config.json — copy bankr.config.example.json and fill it in.");
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Build the Guardrail intent + Bankr Wallet API payload for one trade. */
function buildBankrPayload(cfg, intent) {
  const reasoningHash = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(intent)));
  const iface = new ethers.Interface(VAULT_ABI);
  const data = iface.encodeFunctionData("executeTradeSafe", [
    intent.tokenIn, intent.tokenOut, intent.amountIn, reasoningHash,
  ]);
  return {
    reasoningHash,
    // Bankr Wallet API submit shape (https://api.bankr.bot/wallet/submit):
    // a raw contract call from the Bankr wallet. Field names follow the
    // public Wallet API; verify against Bankr docs before live use.
    bankrRequest: {
      to: cfg.vaultAddress,
      data,
      value: "0",
      chainId: cfg.chainId,
    },
  };
}

async function main() {
  const cfg = loadConfig();
  const live = process.argv.includes("--live");
  const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
  const vault = new ethers.Contract(cfg.vaultAddress, VAULT_ABI, provider);

  // Example intent a Bankr agent might produce from a user prompt like
  // "buy $1,000 of tokenized AAPL".
  const intent = {
    v: 1,
    agent: "bankr",
    bankrWallet: cfg.bankrWalletAddress,
    action: "buy",
    tokenIn: cfg.usdcAddress,
    tokenOut: cfg.tokens.tAAPL,
    amountIn: ethers.parseUnits("1000", 6).toString(),
    rationale: "User asked to buy $1,000 of tokenized AAPL; sized inside vault per-trade cap.",
    ts: new Date().toISOString(),
  };

  const { reasoningHash, bankrRequest } = buildBankrPayload(cfg, intent);

  // Step 4: offchain precheck through the IGuardrailPolicy standard.
  const [allowed, code] = await vault.checkPolicy(
    cfg.bankrWalletAddress, intent.tokenIn, intent.tokenOut, intent.amountIn
  );
  console.log("Intent:", JSON.stringify(intent, null, 2));
  console.log("reasoningHash:", reasoningHash);
  console.log("Guardrail precheck:", allowed ? "ALLOWED" : `BLOCKED (${REASONS[Number(code)]})`);
  console.log("Bankr Wallet API payload:", JSON.stringify(bankrRequest, null, 2));

  if (!live) {
    console.log("\nDry-run only. On mainnet, the Bankr wallet would POST this payload to");
    console.log("https://api.bankr.bot/wallet/submit with its X-API-Key, and the vault");
    console.log("would enforce policy onchain (execute or GuardrailBlocked).");
    return;
  }
  if (process.env.BANKR_LIVE !== "1" || !process.env.BANKR_API_KEY) {
    console.error("Live mode requires BANKR_LIVE=1 and BANKR_API_KEY env vars. Refusing.");
    process.exit(1);
  }
  if (cfg.chainId === 84532) {
    console.error("Bankr has no Base Sepolia support; live submission is mainnet-only. Refusing.");
    process.exit(1);
  }
  const res = await fetch("https://api.bankr.bot/wallet/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": process.env.BANKR_API_KEY },
    body: JSON.stringify(bankrRequest),
  });
  console.log("Bankr submit status:", res.status);
  console.log(await res.text());
}

main().catch((e) => { console.error(e); process.exit(1); });
