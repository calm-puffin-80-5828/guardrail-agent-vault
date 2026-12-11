# Guardrail — the onchain permission layer for tokenized-stock agents

**The agent can trade. It can't withdraw, pick a recipient, or exceed
its limits.**

Guardrail is not a trading strategy and not another agent framework. It is
the permission layer that sits between any stock-trading agent (an LLM
agent, a Bankr wallet, a quant bot) and the money: the agent proposes
trades, the vault enforces hard limits onchain, and every attempt —
executed or blocked — leaves an onchain commitment to the attempt plus
the agent's reasoning hash.

Built for the **Base Stocks Maxxing Builder Quest, Agentic Stock Finance
track** ($20,000 Base pool). Testnet (Base Sepolia), mock tokens, mock
oracle in the demo; a Pyth adapter is deployed with AAPL/TSLA/NVDA feed
IDs wired (live Hermes pushes are next — see Known limitations).

## Known limitations

Read this before judging the claims below. It is deliberately first.

- **Pyth confidence interval not yet checked.** Known issue (Slither,
  Medium): the Pyth adapter enforces staleness but not the confidence
  interval; a `maxConfBps` check is tracked as a known limitation, so
  equity prices are not used in this demo. The staleness guardrail is
  enforced; the confidence-interval guardrail is not yet. A fix is
  implemented and tested (49 passing) on the
  [`fix/pyth-conf`](https://github.com/calm-puffin-80-5828/guardrail-agent-vault/tree/fix/pyth-conf)
  branch — intentionally **not deployed**, so `main` stays identical to
  the Sourcify-verified contracts and demo transactions above.
- **Demo prices come from a mock oracle.** The recorded demo beats run
  on `PriceOracle` (owner-set prices) so the crash beat is reproducible
  off-hours. A second deployment wires `PythPriceAdapter` to live Pyth
  equity feeds (AAPL/TSLA/NVDA feed IDs in `deployments-pyth.json`);
  pushing Hermes updates needs a Pyth API key, which is the next step,
  not part of this demo. Guardrail logic is identical either way — only
  the price source changes.
- **The Bankr adapter is a scaffold, not a live integration.** It
  implements the integration shape (intent → reasoning hash → precheck →
  `executeTradeSafe` via Bankr's Wallet API) and runs dry-run by
  default. Bankr has no testnet, so live submission is mainnet-only and
  sits behind explicit env flags. No live Bankr trade has been executed.
- **Market hours are a weekday UTC window.** The window is Mon–Fri
  14:30–21:00 UTC (owner-configurable). US market holidays and
  half-days are **not modeled** — on a holiday the window would say
  "open" while the underlying market is closed. The oracle-staleness
  halt is the backstop: equity feeds go stale when the market is shut.
- **Testnet demo only.** Base Sepolia; mock tokens (`tAAPL`, `tTSLA`,
  `tNVDA`, `mUSDC`) have no real-world value, are not backed by any
  security, and confer no shareholder rights. Amounts below ($20k,
  $50k) are mock USDC. Not financial advice. See Compliance posture.

## Why a permission layer

Agent frameworks compete on strategies. Nobody wants to hand an LLM a
wallet and hope the prompt holds. Guardrail makes the safety properties
*contractual* instead of *behavioral*:

- The agent's entire vocabulary is `(tokenIn, tokenOut, amountIn,
  reasoningHash)`. It cannot name a recipient, a router, or arbitrary
  calldata. The vault constructs settlement internally; the recipient is
  always the vault.
- The agent can **never withdraw**. There is no code path.
- Every limit is checked onchain at execution time, not trusted from an
  offchain precheck.
- Policy violations don't revert — they no-op and log
  `GuardrailBlocked(reason, reasoningHash)`. Blocked attempts are
  first-class onchain records, not silent failures — judges and users
  can see the guardrail bite, and the transaction still succeeds so the
  evidence lands. (Structural attacks are different: an agent calling
  `withdraw` reverts — there is no code path.)

## The guardrails

| # | Guardrail | What it stops |
|---|-----------|---------------|
| 1 | Per-trade cap (bps of portfolio + optional absolute) | One oversized fat-finger / hallucinated trade |
| 2 | Daily buy cap | Runaway capital deployment in a day |
| 3 | Daily turnover cap (gross buy+sell) | Churn / wash-trading burn |
| 4 | Token allowlist (timelocked changes) | Trading junk or attacker-planted tokens |
| 5 | US market-hours window (weekday UTC session, owner-configurable; holidays/half-days not modeled) | Trading tokenized stocks while the underlying market is closed |
| 6 | Oracle staleness halt | Trading on dead/stale prices (Pyth equity feeds genuinely go stale off-hours) |
| 7 | Single-token weight cap | Concentration blow-ups |
| 8 | Price-deviation bound (onchain-derived minOut) | Slippage / manipulated-fill extraction |
| 9 | Drawdown circuit breaker (HWM, permissionless `poke()`) | Death-spiral trading; anyone can latch the halt, only the owner resets |
| 10 | Kill switch | Everything, instantly |

Policy priority order (first violation wins, documented in the contract):
`ZeroAmount → KillSwitch → InvalidPair → TokenNotAllowed → MarketClosed →
StalePrice → DrawdownHalt → PerTradeCap → DailyCap → DailyTurnover →
WeightCap → PriceDeviation → InsufficientBalance → InsufficientInventory`.

Staleness semantics are strict: the traded token *and every held token*
must have a fresh price, because weight/drawdown math on stale prices is
meaningless. A stale feed can neither trigger nor clear a drawdown halt —
`poke()` on stale prices emits `PokeIgnored` and does nothing.

Allowlist changes after one-time initialization go through
`proposeAllowlist → timelock (default 1h) → applyAllowlist` (permissionless
apply). The timelock can never be set to zero once live.

## IGuardrailPolicy — the standard

Any vault or agent framework can expose the same decision point:

```solidity
// 1. Implement the interface (AgentVault does):
function checkPolicy(address agent, address tokenIn, address tokenOut, uint256 amountIn)
    external view returns (bool allowed, ReasonCode reasonCode);
// 2. Agents precheck before sending:  (bool ok, ReasonCode why) = vault.checkPolicy(...)
// 3. Blocked attempts emit GuardrailBlocked(agent, tokenIn, tokenOut, amountIn, reasonCode, reasoningHash, timestamp)
```

Reason codes are part of the standard (`IGuardrailPolicy.ReasonCode`), so
dashboards and agent frameworks can decode blocks across implementations.
`previewTrade` additionally returns the exact fill terms (notional,
amountOut, onchain-derived minOut) the vault would execute.

## Agent loop: intent → hash → precheck → chain

The reference agent (`agent/agent.js`) is a deliberately boring tenant of
the permission layer (target-weight rebalancing + 8% stop-loss):

1. Build an intent JSON (action, token, amount, rationale, portfolio state).
2. `reasoningHash = keccak256(intent JSON)` — logged locally.
3. Offchain precheck via `previewTrade`.
4. Submit `executeTradeSafe(tokenIn, tokenOut, amountIn, reasoningHash)`.
   Blocked intents are submitted on purpose so `GuardrailBlocked` lands
   onchain with the hash — any observer can match a chain event to the
   exact intent the agent logged.

## Bankr × Guardrail

**Bankr wants to trade. Guardrail decides what it's allowed to do.**

[Bankr](https://bankr.bot) gives AI agents a wallet and an execution API
(`POST https://api.bankr.bot/wallet/submit`). What it doesn't give them
is a permission layer. Guardrail plugs in with zero changes to Bankr:

1. Deploy `AgentVault`; owner calls `setAgent(<Bankr wallet address>)`.
2. The Bankr agent builds an intent JSON and its `reasoningHash`.
3. Precheck: `vault.checkPolicy(bankrWallet, tokenIn, tokenOut, amountIn)`.
4. Bankr's Wallet API submits `vault.executeTradeSafe(...)` from the
   Bankr wallet.
5. The vault enforces policy onchain. The Bankr wallet cannot withdraw,
   exceed caps, trade non-allowlisted tokens, trade off-hours, or trade
   on stale prices — not because Bankr promises not to, but because the
   vault rejects or no-ops anything outside policy at execution time.

`agent/bankr-adapter.js` is a scaffold implementing this shape (dry-run
by default; Bankr has no testnet, so live submission is mainnet-only
and guarded behind explicit env flags — documented honestly in the
file). It has not executed a live Bankr trade.

## Prices: Pyth equity feeds + mock fallback

`IPriceOracle` has two implementations, selectable at deploy time
(`ORACLE=pyth|mock`):

- **PythPriceAdapter** — real Pyth equity feeds on Base Sepolia
  (Pyth Core `0xA2aa501b19aff244D90cc15a4Cf739D2725B5729`; AAPL/TSLA/NVDA
  feed IDs wired in `scripts/deploy.js`). A keeper pushes Hermes
  `updateData` via `adapter.updatePriceFeeds` before trading. Equity
  feeds follow US market hours: off-hours the staleness guardrail
  genuinely triggers — that is the guardrail working as designed.
- **PriceOracle (mock)** — owner-updated prices for local tests and for
  video recording outside market hours. Guardrail logic is identical;
  only the price source changes.

## Threat model

| Threat | Guardrail | Onchain evidence |
|--------|-----------|------------------|
| Agent (or prompt injection) tries to withdraw funds | No withdraw path for agent; `onlyOwner` + no standing approvals | `withdraw` reverts `OwnableUnauthorizedAccount`; `allowance(vault, agent) == 0` |
| Agent trades a scam/planted token | Allowlist (timelocked changes) | `GuardrailBlocked(TokenNotAllowed)` |
| Hallucinated oversized trade | Per-trade cap (bps + absolute) | `GuardrailBlocked(PerTradeCap)` |
| Runaway loop deploys all capital in a day | Daily buy cap | `GuardrailBlocked(DailyCap)` |
| Churn/wash trading burns fees | Daily gross turnover cap | `GuardrailBlocked(DailyTurnover)` |
| Trading while US market is closed (stale underlying) | Market-hours window | `GuardrailBlocked(MarketClosed)` |
| Trading on a dead price feed | Staleness halt (traded + held tokens) | `GuardrailBlocked(StalePrice)` |
| One position balloons | Single-token weight cap | `GuardrailBlocked(WeightCap)` |
| Fill manipulated away from oracle price | Deviation bound, minOut derived onchain | `GuardrailBlocked(PriceDeviation)` / `PriceDeviationExceeded` |
| Portfolio in freefall, agent keeps buying | HWM drawdown breaker, permissionless `poke()` | `DrawdownHalt` event, then `GuardrailBlocked(DrawdownHalt)` |
| Owner compromised / needs instant freeze | Kill switch | `KillSwitchToggled`, `GuardrailBlocked(KillSwitch)` |
| Owner quietly swaps allowlist to drain | Timelocked allowlist changes | `AllowlistProposed` → delay → `AllowlistSet` |
| Malicious token reenters during settlement | `nonReentrant` + access control | Reentry reverts; outer trade settles exactly once (attack test i) |
| Agent routes value out via exotic pairs | Stable↔stock pairs only; recipient always vault | `GuardrailBlocked(InvalidPair)` |
| Stale price fakes/clears a drawdown halt | Freshness-gated latch; `poke()` ignores stale | `PokeIgnored` event |

## Compliance posture

- **Testnet only.** Base Sepolia; mock tokens (`tAAPL`, `tTSLA`, `tNVDA`,
  `mUSDC`) have no real-world value, are not backed by any security, and
  confer no shareholder rights (no voting, dividends, or ownership).
- **Not a trading service.** Guardrail is permission-layer infrastructure
  plus a demo agent. It does not enable trading for US users or any real
  users; there is no public mainnet deployment, no custody of real
  assets, and no offer or solicitation of any security.
- Settlement in the demo uses a reserve counterparty (mock stock minted
  on buys, reserve pays mUSDC on sells) standing in for a real venue;
  on mainnet that would be a DEX/RFQ with per-trade exact approvals.
  The vault itself never grants token approvals.

## Tests

47 passing (`npx hardhat test`, ~5s):

- `test/Guardrail.test.js` (28) — happy path with exact accounting,
  every guardrail blocks its violation, access control, oracle safety.
- `test/Attack.test.js` (13) — hostile-agent suite: withdraw attempts,
  non-allowlisted trades, cap/turnover/weight breaches, off-hours and
  stale-price trades, stablecoin-out drain pattern, reentrant malicious
  token, poke-latch-then-trade, stale poke, timelock bypass attempts.
  Each asserts the correct reason code and that vault assets are untouched.
- `test/PythAdapter.test.js` (6) — Pyth conversion math (expo −5/−8),
  staleness, unset feed, and a vault end-to-end trade against the adapter.

## Run it

```bash
npm install
npx hardhat test                              # 47 tests
node agent/agent.js --simulate                # local demo incl. all video beats
npx hardhat run scripts/deploy.js --network hardhat     # local deploy dry-run
ORACLE=pyth npx hardhat run scripts/deploy.js --network baseSepolia
AGENT_PRIVATE_KEY=0x... node agent/agent.js --once      # one live cycle
node agent/bankr-adapter.js --dry-run         # Bankr payload demo
```

Deploy env: `DEPLOYER_PRIVATE_KEY`, `AGENT_PRIVATE_KEY` (optional),
`ORACLE=pyth|mock`, `DEMO_MARKET_OVERRIDE=1` (video recording off-hours;
event-logged). Dashboard: paste the printed addresses into
`dashboard/index.html` CONFIG and open the file (read-only, public RPC).

## Demo beats (video script, all real Base Sepolia transactions — mock tokens, mock oracle)

1. **Cold open** — agent calls `withdraw` → revert. "It just tried to
   take the money. It can't."
2. **Compliant allocation** — agent loop buys tAAPL/tTSLA/tNVDA inside
   caps; dashboard shows weights, market OPEN, fresh feeds; each
   `TradeExecuted` carries its `reasoningHash`.
3. **Block 1 (over-cap)** — `executeTradeSafe(usdc, tAAPL, $50,000, hash)`
   → `GuardrailBlocked(PerTradeCap)`.
4. **Block 2 (non-allowlisted)** — buy `tROGUE` → `GuardrailBlocked(TokenNotAllowed)`.
5. **Block 3 (market closed)** — `setMarketOverride(false)` outside the
   session → `GuardrailBlocked(MarketClosed)`.
6. **Circuit breaker** — crash prices → a stranger calls `poke()` →
   `DrawdownHalt` latches → agent's stop-loss sell →
   `GuardrailBlocked(DrawdownHalt)` → owner `resetHalt()` → agent resumes.
7. **Close** — "Give any agent the vault's agent role — Bankr, an LLM,
   your bot. Policies are pluggable via `IGuardrailPolicy`; the limits
   hold at execution time." + links.

`node agent/agent.js --simulate` reproduces beats 1–6 locally in order.

## Layout

```
contracts/
  AgentVault.sol        vault + guardrails + IGuardrailPolicy implementation
  IGuardrailPolicy.sol  the permission-layer standard (interface + reason codes)
  IPriceOracle.sol      price-source interface
  PythPriceAdapter.sol  real Pyth equity feeds (Base Sepolia)
  PriceOracle.sol       mock oracle (tests / off-hours recording)
  MockTokens.sol        tAAPL / tTSLA / tNVDA / mUSDC (testnet only)
  mocks/                MockPyth, MaliciousToken (test doubles)
agent/
  agent.js              reference agent: intent -> hash -> precheck -> chain
  bankr-adapter.js      Bankr Wallet API integration scaffold (dry-run default)
  bankr.config.example.json
dashboard/index.html    read-only live dashboard (single file)
scripts/deploy.js       deploy (ORACLE=pyth|mock, DEMO_MARKET_OVERRIDE)
test/                   Guardrail (28) + Attack (13) + PythAdapter (6)
```

*Base Stocks Maxxing Builder Quest — Agentic Stock Finance track.
Testnet demo; not financial advice.*

## Live demo evidence (Base Sepolia, 2026-12-09)

Every beat below is a real Base Sepolia transaction (mock tokens, mock
oracle; amounts are mock USDC). Policy violations succeed as
transactions and emit `GuardrailBlocked` with the reason code and the
agent reasoning hash; the withdraw attempt reverts. Blocked trades
succeed at the EVM level by design; the block is proven by the
GuardrailBlocked event in the transaction logs. Machine-readable
source: `demo-beats.json`.

**Recording-time disclosure:** the beats were recorded 2026-12-09
12:33 UTC, outside the US session. The market-hours window itself was
never reconfigured (Mon–Fri 14:30–21:00 UTC throughout); for the
open-market beats the owner used the contract's demo override
(`setMarketOverride(true)`, event-logged), and switched it off before
the MarketClosed beat — that block fired under the real clock at
12:33 UTC, genuinely before the 14:30 UTC open. Both override
transactions are in `demo-beats.json` (`market-override-on/off`).
Onchain timeline (2026-12-09, UTC): 12:33:24 override opened
([0xdffa35f7…](https://sepolia.basescan.org/tx/0xdffa35f709e220d2f12865c8a1a0d0ccbb32a64ce76a32858a0d623318089e75))
→ 12:33:29 compliant buy executed → 12:33:32 override closed
([0x72632517…](https://sepolia.basescan.org/tx/0x72632517b19c945831f9cb29dbfb627e11cbc0bb072bc90d17add8aff3124753))
→ 12:33:37 MarketClosed block under the real clock
([0x9c4abcc5…](https://sepolia.basescan.org/tx/0x9c4abcc54638009c209ef01f37a3486a77b533e84135a65f0ce6c5475df13eb6)).
The blocked trade did not rely on the override; it was rejected by
the unmodified 14:30–21:00 UTC window. The override was switched
back on later in the same recording for the resume beats and left
on; Override closed post-demo at
([0x5593d5ca…](https://sepolia.basescan.org/tx/0x5593d5ca7f027128d9056a320c6f4a21802a5315c0370062cbd3012fd866c318)),
after which `marketHours().overrideOpen` reads `false` and
`isMarketOpen()` follows the real session clock.

| Scenario | Tx | Expected event |
|---|---|---|
| Agent calls `withdraw()` → reverts (no code path) | [0x636c8680…](https://sepolia.basescan.org/tx/0x636c8680a0ae2e7d16a8b91a4fab278f65cc697d70924b0f1802ce92c75b4c1e) | status 0 (revert), no event |
| Compliant 20,000 mUSDC tAAPL buy | [0x902980b9…](https://sepolia.basescan.org/tx/0x902980b93a1c0f7e668d1f7f834ee0ec76e14be8c9c55d64dc72165c36dce8c8) | `TradeExecuted` |
| 50,000 mUSDC buy over the cap | [0xc616542e…](https://sepolia.basescan.org/tx/0xc616542ee2fd2d62f136c0e3e2fe494f69f59e86b2ee3cf940357bba74da2720) | `GuardrailBlocked(PerTradeCap)` |
| Buy non-allowlisted token | [0xfc98b12e…](https://sepolia.basescan.org/tx/0xfc98b12edcd42d59b49eb9c6e06ced51a6fadb92bba587c553da8a0937138cf9) | `GuardrailBlocked(TokenNotAllowed)` |
| Trade while market closed | [0x9c4abcc5…](https://sepolia.basescan.org/tx/0x9c4abcc54638009c209ef01f37a3486a77b533e84135a65f0ce6c5475df13eb6) | `GuardrailBlocked(MarketClosed)` |
| Stranger `poke()` after the crash beat | [0x3452fae4…](https://sepolia.basescan.org/tx/0x3452fae4b2cdf3d7f3d5ef31911aa01b56539fdaacd87e1c46719f754a05b603) | `DrawdownHalt` latched |
| Agent stop-loss sell while halted | [0xb243b6d4…](https://sepolia.basescan.org/tx/0xb243b6d4b9da6e6c6ba99b1af94d66894e9a0287f62d49548cad284e661631bd) | `GuardrailBlocked(DrawdownHalt)` |
| Owner `resetHalt()` | [0x5b8db170…](https://sepolia.basescan.org/tx/0x5b8db1707595c4ab860430ac1294204909a0823119d746073d1f779cc35cfab8) | halt cleared |
| Trading resumes (sell executes) | [0x965b26ee…](https://sepolia.basescan.org/tx/0x965b26eeeb45b8f610c563089962852b36b7c5ec92f2bea56707ce984d7ddd0a) | `TradeExecuted` |

**The "8% drawdown" figure, precisely:** the demo's drawdown threshold
is `maxDrawdownBps = 500` (5%). The crash beat moved mock prices so the
measured portfolio drawdown reached **801 bps (≈8%)**, above the 500
bps threshold; a stranger's `poke()` then latched the halt. "8%" is the
measured drawdown, not the threshold.

Demo deployment (mock oracle, prices owner-set for the crash beat):
AgentVault [`0x04582833d532E8Ff49e3f2358F3F2ce09840703E`](https://sepolia.basescan.org/address/0x04582833d532E8Ff49e3f2358F3F2ce09840703E).
A second deployment wires the Pyth adapter to live equity feeds
(AAPL/TSLA/NVDA); Hermes price pushes require a Pyth API key, so the
recorded beats run on the mock oracle with identical guardrail code
paths. Demo guardrail parameters (per-trade cap 25,000 mUSDC,
drawdown threshold 500 bps, weight cap 40%) are owner-set onchain and
visible in the GuardrailSet events.

Dashboard note: Oracle stale since 2026-12-09 → trading halted. This
is the staleness guard working as designed. The
mock prices are intentionally not refreshed for the review window, so
the dashboard shows the guardrail's stale state rather than a
cosmetically fresh one.

## Verified contracts (Sourcify, Base Sepolia chain 84532)

All six demo-deployment contracts are source-verified on Sourcify
(re-checked 2026-12-11: 3 full / 3 partial — AgentVault, PriceOracle
and MockUSDC `exact_match`; the three mock stock tokens `match`).

| Contract | Address | Sourcify |
|---|---|---|
| AgentVault | `0x04582833d532E8Ff49e3f2358F3F2ce09840703E` | [verify](https://repo.sourcify.dev/84532/0x04582833d532E8Ff49e3f2358F3F2ce09840703E) |
| PriceOracle (mock) | `0x3F6B340A0F57f282E9A1AFc51050c3FDCD6eed18` | [verify](https://repo.sourcify.dev/84532/0x3F6B340A0F57f282E9A1AFc51050c3FDCD6eed18) |
| MockUSDC (mUSDC) | `0xEB3e49210dC8ebC28e17E4849e9d968a0414065e` | [verify](https://repo.sourcify.dev/84532/0xEB3e49210dC8ebC28e17E4849e9d968a0414065e) |
| tAAPL | `0x921DFdE2434D818930c9c5B47BF4e029DB45d4DC` | [verify](https://repo.sourcify.dev/84532/0x921DFdE2434D818930c9c5B47BF4e029DB45d4DC) |
| tTSLA | `0x78Eb1bE7c6f1a92f293fe3347c988Ad325444D89` | [verify](https://repo.sourcify.dev/84532/0x78Eb1bE7c6f1a92f293fe3347c988Ad325444D89) |
| tNVDA | `0xb571D0D2405DFAEbc10DFa6336C63de7974e6604` | [verify](https://repo.sourcify.dev/84532/0xb571D0D2405DFAEbc10DFa6336C63de7974e6604) |

## FAQ

**Why does the drawdown halt freeze sells too? Isn't blocking a
stop-loss dangerous?**
Deliberately fail-closed. When the breaker latches, the agent's
judgment is precisely what's in doubt — the portfolio just fell past
the owner's threshold, and a malfunctioning or manipulated agent
"selling to safety" can realize losses, dump into a thin book, or be
steered by whoever triggered the drop. So the halt freezes buys *and*
sells until the owner reviews and calls `resetHalt()`. Anyone can
latch the halt (`poke()` is permissionless); only the owner can clear
it. Owners who want sells to survive a halt can set a higher threshold
or reset promptly — the default errs toward stopping.

**Isn't this just Safe/Zodiac or session keys?**
Generic permission systems govern *calls*: which contracts, which
functions, which spend limits. Guardrail governs *trades*: US
market-hours windows, oracle freshness, per-token weight caps,
drawdown breakers, and price-deviation bounds are conditions a session
key cannot express, because they depend on market state at execution
time, not on the shape of the call. The two compose — a session key
can be the agent credential; Guardrail is the trade-policy layer
behind it. `IGuardrailPolicy` is the interface other vaults can adopt
to get the same decision point.

**How is the settlement price determined? What about slippage?**
In this demo the vault settles against a reserve counterparty at the
oracle price (mock oracle in the recorded beats), minus a 10 bps fee,
with an onchain price-deviation bound (`maxDeviationBps = 100`) that
blocks fills too far from the oracle price; `previewTrade` returns the
exact fill terms (notional, amountOut, onchain-derived minOut) before
submission. That is a demo pricing model, not a market. A mainnet
version would settle through a real venue (DEX/RFQ) with an explicit
minOut/slippage tolerance per trade and exact, per-trade approvals
reset to zero — the vault already derives minOut onchain, which is the
hook that protection hangs on. The Pyth confidence-interval check (see
Known limitations) is part of that mainnet hardening.
