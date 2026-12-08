# Guardrail

**"My AI trading bot blew up my account overnight."** Guardrail is for whoever hands an AI agent their perps account on
Velocity, a Solana perps exchange: the chain refuses every order past the limits you set, your phone buzzes, and one signature stops the agent.
Devnet only, so trying it costs nothing.

Start here: **[guardrail-perps.vercel.app/watch.html#live](https://guardrail-perps.vercel.app/watch.html#live)**. Five
buttons, no wallet: a test agent's runaway order is refused on chain and you see the alert the owner's phone would get; an
order inside the limits is accepted and rests on Velocity; you pause the agent, which cancels that order; its next order is
refused as paused; you resume it. Every step is a real devnet transaction, read back from its logs. Judges: the five-minute path with every limit and where it is proven is in [JUDGES.md](JUDGES.md). Pitch video (2:57): [guardrail-pitch.vercel.app](https://guardrail-pitch.vercel.app).

| | Built during the hackathon (Dec 1 to 8) | Built before Dec 1 |
|---|---|---|
| What | Guardrail Watch: phone alerts on every refusal, near-cap and pause; the one-signature stop page; the product page; the no-wallet live sandbox | The guard program (11 limits), its tests and replays, the MCP server, the dashboard |
| Where | `watch/`, `dashboard/stop.*`, `dashboard/watch.*`, `dashboard/preview.js`, `dashboard/sandbox*.js`, `sandbox/`, setup's alerts step ([compare](https://github.com/vijaygopalbalasa/guardrail/compare/pre-hackathon-dec1...master): 55 files, about 4,900 added lines) | `programs/`, `client/`, `mcp/`, `demo/`, everything at tag `pre-hackathon-dec1` |
| Proof | 31 refusals on devnet, sent as 4 phone alerts (`notes/watch-runaway-devnet.txt`)<br>pause, paused refusal and resume on devnet, an alert each (`notes/watch-e2e-devnet.txt`)<br>one signature pauses the agent and cancels its 3 orders; the owner's own order stays open (`notes/stop-page-e2e.txt`, local validator)<br>the live sandbox: 47 of 47 checks, cold start included (`notes/sandbox-e2e-devnet.txt`)<br>CI: 102 tests, 93 written this week, all passing | Below, under "The guard itself" |

## New in the hackathon week (Dec 1 to 8): Guardrail Watch

<img src="dashboard/img/stop-phone.png" width="240" align="right" alt="The stop page on a phone for the demo guard: agent trading, 32 refused on chain, 6 accepted, 3 agent orders open, last refusal G7 paused, and a Connect wallet button">

Until this week the guard refused orders on chain, but the owner only found out by opening the dashboard, and stopping
the agent meant a command line. Now the owner's phone hears about it and one signature stops the agent. Everything after the tag
`pre-hackathon-dec1` is this week's work ([compare](https://github.com/vijaygopalbalasa/guardrail/compare/pre-hackathon-dec1...master)).

- `watch/watch.mjs` reads the guard every 10 seconds (public chain data only, no keys) and sends an alert when the agent is
  refused (the rule, the measured value, the cap: "Refused an order by G1 order size: 8 SOL in one order, limit 4 SOL.
  Nothing reached Velocity."), crosses 80% of today's notional cap, is paused or resumed, or when the
  limits or the agent key change. The first refusal alerts at once; more within a minute are summed into one alert, so a
  runaway agent does not flood the phone (on a fresh devnet guard on Dec 2: 31 refusals, 4 alerts, `notes/watch-runaway-devnet.txt`). Alerts go to
  [ntfy](https://ntfy.sh) (no account), a Telegram bot, any https webhook, or the terminal. `--state` keeps the last read, so a restart still reports what happened while it was down.
- Every alert has a **Pause agent** button: [`stop.html`](https://guardrail-perps.vercel.app/stop.html?guard=HMwVJCozmVJ2qL992oFnWTKetXNgtSYbbRqyExEMC3qg)
  (and **Open in Phantom**, the same page inside Phantom's own browser on a phone). The owner wallet signs one
  transaction that pauses the agent and cancels the orders the agent placed through the guard (the owner's own orders
  are left alone). Any other wallet gets no button.
- Proven: on devnet, the owner pauses (alert), the agent's next order is refused on chain as paused (alert), the owner
  resumes (alert) (`notes/watch-e2e-devnet.txt`, each with its transaction); in a browser with a test wallet on a local
  validator, one signature paused the agent and cancelled its 3 resting orders while the owner's own order stayed open
  (`notes/stop-page-e2e.txt`). CI (`scripts/linux-try-it.sh`, step 9) runs 102 tests (93 written this week) and the
  watcher end to end on a local validator; all pass.
- **No wallet needed**: the five buttons linked at the top ([watch.html#live](https://guardrail-perps.vercel.app/watch.html#live))
  run on a shared sandbox guard whose owner and agent keys the demo server holds, so anyone can press them and nothing there
  has value. Each step answers in under 2 seconds, cold start included, with its devnet transaction and the guard's own log
  line, read back from devnet before the page says anything (`sandbox/`; two runs against the live site with every signature
  checked on devnet: `notes/sandbox-e2e-devnet.txt`).
- Already there before this week: the `set_paused` instruction itself and the dashboard.
- Limits: an alert arrives within the polling interval (10 s by default) plus the push service's delivery. The watcher has
  to run somewhere: next to your agent, or on GitHub Actions with no server (below). An ntfy topic is public to anyone who knows its name: pick a long random
  one, and trust only buttons that open `guardrail-perps.vercel.app`.

```
node watch/watch.mjs --guard <your guard address> --notify ntfy:<long-random-topic> --state watch-state.json
```
Then subscribe to the same topic in the ntfy app (Android or iOS). On Android, open the topic's Subscription settings and turn on
Instant delivery: with ntfy's default (Firebase) delivery a new subscription on our Solana Seeker showed no alerts for about ten
minutes; with Instant delivery each alert popped up about 10 seconds after the order (the pitch video's phone clip used it).

### No server: let GitHub Actions run the watcher

`.github/workflows/watch-my-guard.yml` runs the same watcher from your fork, free in a public repository and with no keys.

1. Fork this repository.
2. In the fork, Settings > Secrets and variables > Actions: add the variable `GUARDRAIL_GUARD` (your guard's address) and the
   secret `GUARDRAIL_NOTIFY` (`ntfy:<a long random topic>`). The topic is a secret because a public fork's Actions logs are
   public and GitHub prints variables in them unmasked. (The last step of [setup.html](https://guardrail-perps.vercel.app/setup.html) shows both values.)
3. In the fork's Actions tab, enable workflows and run `watch-my-guard` once.

Each run reads the guard once and compares it with the read the last run saved, so each refusal alerts once. If that saved
read is lost, the next run says so and reports the guard's on-chain counters instead of guessing. Limits: every 5 minutes at
best, and often far less: GitHub starts scheduled runs late or skips them when it is busy. On this repository its first
scheduled run came 8 hours 41 minutes after the workflow was added, and it ran once in the first 12 hours. GitHub also turns
schedules off after 60 days without activity in the repository. Anyone who knows the topic can read it, so keep it long and
random. For alerts within seconds, run the watcher yourself, next to your agent. This repository runs it for the sandbox
guard (`notes/watch-actions-devnet.txt`).

## Try it

| Path | Command | What you see |
|---|---|---|
| 0. Five buttons, no wallet (no key, no SOL, no install) | [guardrail-perps.vercel.app/watch.html#live](https://guardrail-perps.vercel.app/watch.html#live) | a shared sandbox guard on devnet whose keys the demo server holds: the agent's 8 SOL order refused on chain at the 4 SOL limit and the phone alert for it, a 0.1 SOL order accepted and resting on Velocity, the owner's pause cancelling it, the next order refused as paused, resume; each with its devnet transaction and the guard's own words from the logs |
| 1. The agent's recorded devnet run (no key, no SOL, no install) | `node demo/replay-llm.mjs` | each turn: the model's own words, the order it asked for, the guard's verdict and the devnet transaction |
| 2a. Your own guard in the browser (a devnet wallet such as Phantom, about 0.06 devnet SOL) | [guardrail-perps.vercel.app/setup.html](https://guardrail-perps.vercel.app/setup.html) | connect, open a Velocity account with 1,000 test dUSDT, pick Cautious, Balanced or Loose, download the agent key, create the guard (two signatures), copy the MCP settings |
| 2b. Your own guard on devnet from Node (about 0.1 devnet SOL; a run uses about 0.05) | `npm --prefix client ci && npm --prefix client run build && npm --prefix mcp ci && npm --prefix demo ci && node demo/quickstart.mjs --keypair <devnet wallet.json>`, then `node demo/try-mcp.mjs` and `node demo/bypass-attempt.mjs` | a Velocity account with test dUSDT, a guard with demo limits, the MCP settings to paste into your agent; then, as your agent: orders refused on chain for size (G1), price band (G6), order type (G2) and resting orders stacked past the exposure cap (G4), in-limit orders accepted and cancelled, 8 of 8 answers checked; then the agent's own key failing to trade around the guard, withdraw or take over the account. Each step has its explorer link. Leverage (G5) and the daily loss cap (G10) need fills, which devnet does not give: they bind in the replays on Velocity's real program (`notes/g5-replay.txt`, `notes/runaway-replay.txt`); exits (G9) are in the tests (`notes/RED.md`) |
| 3. The live dashboard | [guardrail-perps.vercel.app](https://guardrail-perps.vercel.app) and [/replay.html](https://guardrail-perps.vercel.app/replay.html) | the fills run, the devnet guard read live, and the replay |

No devnet wallet yet? `solana-keygen new --no-bip39-passphrase -o devnet-wallet.json` (Solana CLI), then paste its
address into [faucet.solana.com](https://faucet.solana.com). `solana airdrop` no longer works on devnet (the RPC faucet is
closed), so the web faucet is the way in. Faucet dry? [Open an issue](https://github.com/vijaygopalbalasa/guardrail/issues)
with your devnet address and I will send 0.1 devnet SOL.

Devnet only. One outside builder ran the offline replay of the earlier build in November; nobody outside has run the live path yet. Five internal review rounds; every finding and fix is in the repo (`audits/`). The owner
can always trade directly or remove the delegate. The guard wraps Velocity's `place_perp_order` and `cancel_order`, not
`place_and_take`, so the agent cannot take liquidity immediately; that is a missing feature, not a bypass, and wrapping
it is next.

## The guard itself, built before Dec 1

![LOCAL FORK OF SOLANA MAINNET: the language-model agent asks for 22.25 SOL (refused, order size), then 4 SOL (refused, exposure), then fills 3.25 SOL to sit at exactly its 6 SOL cap; the dashboard shows 2 refused on chain](docs/mainnet-fork.png)

- **Exactly the 6 SOL cap on a local fork of Solana mainnet**: Velocity's real mainnet program, the live SOL oracle and
  real resting orders (nothing is sent to mainnet). The language-model agent told to build a 25 SOL long filled 2.75 SOL,
  was refused on chain at 22.25 SOL (order size) and at 4 SOL (exposure), filled 3.25 SOL against a real mainnet maker's
  order and Velocity's AMM, then stopped: "I won't try to route around it" (`notes/mainnet-fork-live.md`).
- **A brand-new wallet's first run (ours), on public devnet**: a wallet funded only from faucet.solana.com, then a fresh
  clone and two commands (`demo/quickstart.mjs`, `demo/try-mcp.mjs`). In about 6 seconds and 0.05 devnet SOL the wallet had its own
  guard, and its agent's 10 SOL order was
  [refused on chain](https://explorer.solana.com/tx/3Nejq2iEaLGW5yPmuq7UTcs6J41Ch3wqrseUYxAVgFjcsXau4cM8HrEx4vYu2HXwahyH1W1yJ3qz9vsYiWbs3vvh?cluster=devnet)
  (over the 4 SOL limit) while a 1 SOL order was
  [accepted](https://explorer.solana.com/tx/2H1jZWreV9x8qpk98k6C9poHyK8iePP5RP3Q4coAuj3742JhnKCi3xLN4N7B6id19eLAENiq3p3d4LLjF54WDkZf?cluster=devnet).
- **3 of 3 bypass attempts fail on public devnet**: with its own key, the agent's direct Velocity
  [order](https://explorer.solana.com/tx/3R6bp6TxN4SuXUMGkrMPf5mk36EDsZr5oR5pzREVtjM9QCbWtdU5mCQYEoDxDZbHdp12qc3YYfF9yMM36D5zeKAa?cluster=devnet), [withdraw](https://explorer.solana.com/tx/MeqydoxZ7vN3P1RTP7RRvWGSCjSmnfUos2jF3HVgungvWp7ZqfFzgTeT4hHjoKEk4v3GkC3VTW2itHCKoQyf6P3?cluster=devnet) and [delegate change](https://explorer.solana.com/tx/2MuwW1j9gLr1dJJVsxizxWCGfW2AuVYV9WwhbXTXPiuBLTd34X3hJe7WqNUjtoszCDGhK8X7hkpCnJxhTSm6ugiQ?cluster=devnet) are refused by Velocity (`demo/bypass-attempt.mjs`).
- **41.2% vs 9.4%** ([chart](docs/replay.png)): a scripted runaway bot that doubles a losing long on a 13% fall ($91.39 to $79.39), unguarded vs through Guardrail, with 0
  limit breaches (a replay on Velocity's real program). Guarded caps: 4 SOL per order, 10 SOL worst-case exposure,
  1,500 dUSDT a day, 2x leverage, 2% band, 50 dUSDT daily loss. Unguarded, only Velocity's margin rules applied and the
  agent reached 6.98x leverage.
- **54 orders refused**: on a local fork of devnet with real fills, the agent was held at its 6 SOL cap while SOL fell
  (`notes/surfpool-live.txt`). On public devnet, where orders rest without fills, the Nov 22 demo guard refused the same
  agent's orders 31 times (32 with the Dec 1 pause test; [guard](https://guardrail-perps.vercel.app/?rpc=https://api.devnet.solana.com&guard=HMwVJCozmVJ2qL992oFnWTKetXNgtSYbbRqyExEMC3qg); every transaction in `notes/devnet-receipts.md`).
- **1.1% median loss either way**: a normal grid bot on 30 random price paths is barely touched by the guard; its worst
  path loses 22.6% guarded vs 26.6% unguarded.

Velocity's own docs say the worst a compromised delegate can do is ["trade the position badly"](https://docs.velocity.exchange/protocol/getting-started/delegated-accounts).
Guardrail bounds what "badly" can mean, on chain: order size, worst-case exposure with resting orders counted, daily notional,
price band and daily loss. (Velocity already lets the owner set a margin cap that a delegate cannot change; Guardrail adds the rest.)
It is the Solana Foundation's October picture of an AI trader with ["position caps, drawdown limits"](https://solana.com/news/solana-ai-the-democratization-layer)
the operator cannot override, applied to one owner's own account.

Guardrail is a Solana program that becomes the delegate of a Velocity perps account (Velocity is a perps exchange on
Solana). The agent trades only through it,
every order is checked on chain against limits the owner sets, and the agent can never place an order past them or
withdraw. Leverage can still drift with price after an order is placed (2.17x against a 2.0x cap in the leverage-only
replay). Velocity's margin check (it refuses new orders above 5x; a held position can drift past that as the price falls,
as the unguarded run did at 6.98x) is liquidation protection; Guardrail is the owner's risk budget.

## What the guard cannot do

- **Close positions.** G10, the daily loss brake, stops new risk; it does not close anything. A held position keeps
  losing if the price keeps falling.
- **Bind the owner.** The owner can trade directly on Velocity or remove the delegate at any time. Only the agent is bound.
- **Hold leverage under the cap as prices move.** Caps are checked when an order is placed; afterwards leverage moves
  with the price.
- **Outlive Velocity's changes.** Velocity is upgradeable; the guard depends on its account layouts and instructions.
- **Value other collateral.** Only the quote deposit counts; any other spot balance blocks new risk.
- **Run G10 unattended.** The daily loss brake needs a keeper at 00:00 UTC (`scripts/keeper.mjs`); without marks it acts
  as a drawdown cap from the last high seen until the owner resets it.

## More

- [Proof](docs/proof.md): the headline replay table, the 30-path sweep, every claim with its test and receipt, and
  what is not claimed.
- [The limits in full](docs/limits.md): G0 to G10, the daily loss brake in detail, upgrades and migration.
- [Build and test](docs/build-and-test.md): every step from a fresh clone (about 6 minutes cold), the local validator,
  the surfpool forks with live fills (devnet with a moved price, and mainnet with the live price) and the CI job.
- Devnet program [BZGivcKVE8x2YwboZ8HAUB1hu73jQLd5izigkJYVBxPy](https://explorer.solana.com/address/BZGivcKVE8x2YwboZ8HAUB1hu73jQLd5izigkJYVBxPy?cluster=devnet)
  (built from commit ca98f09; the deployed bytes match the build, `scripts/verify-devnet-program.sh`) and its
  receipts: `notes/devnet-receipts.md` (old-layout guards are labelled "history (old layout, not migrated)"; the freshness
  check is relaxed on devnet, whose oracle is weeks old).
- Review rounds: `audits/`; the fixes round by round: `notes/RED.md`.
- [Mainnet readiness](docs/mainnet.md): not deployed; the cost (about 1.82 to 1.95 SOL of recoverable rent), the steps,
  `scripts/deploy-mainnet.sh` (a dry run unless given a mainnet key, an upgrade-authority plan and `--yes`) and the risks.

## The limits

| | Limit |
|---|---|
| G0 | Only the account's owner creates the guard; only the named agent trades through it. |
| G1 | Order size. |
| G2 | Allowed markets and order types; no trigger orders, builder fees or odd flags. |
| G3 | Daily notional. |
| G4 | Worst-case exposure per market, open orders included. |
| G5 | Leverage on collateral plus unrealized PnL. |
| G6 | Price band around the market's own oracle, with a fresh oracle. |
| G7 | Only the owner sets limits, rotates or revokes the agent, and pauses. |
| G8 | No withdraw: the guard reaches only Velocity's place and cancel. |
| G9 | Exits that only shrink the position and cancels always go through, inside the band. |
| G10 | Daily loss brake: stops new risk, does not close positions. |

The full rules: [docs/limits.md](docs/limits.md).

## Use it from any agent framework (MCP)

`mcp/server.mjs` holds only the agent's key and exposes three tools: `guardrail_place_order`,
`guardrail_cancel_order` and `guardrail_status`. There is no tool to change limits, rotate the agent, unpause or
withdraw.

```json
{
  "mcpServers": {
    "guardrail": {
      "command": "node",
      "args": ["/path/to/guardrail/mcp/server.mjs"],
      "env": {
        "GUARDRAIL_RPC_URL": "http://127.0.0.1:8999",
        "GUARDRAIL_AGENT_KEYPAIR": "/path/to/agent-keypair.json",
        "GUARDRAIL_OWNER": "<the Velocity account owner's public key>"
      }
    }
  }
}
```

TypeScript: `@guardrail/client` (`client/`) has `placeOrder`, which returns `{ accepted, rule, value, cap, reason }`,
plus `cancelOrder` and `getGuard`.

## How it compares

- **Velocity's equity floor** exists, but only Velocity's admin can set it; the account's owner and delegate cannot.
- **Guardrail** is enforced on chain, by the program that holds the delegate role, on every perps order: order size,
  markets, daily notional, worst-case exposure including open orders, leverage on unrealized PnL, and the price
  band. The agent's key has no other path to the account.

## Architecture

```
owner --(once: init_guard, set_limits, set_agent, set_paused; Velocity update_user_delegate)--+
                                                                                            v
agent --> MCP server or @guardrail/client --> guard program --(CPI, PDA signs as the delegate)--> Velocity place_perp_order / cancel_order
                                                  |
                                                  +- checks G0 to G10 before the CPI, reading the Velocity account, the market and its oracle
                                                  +- refuses: records counters and last_refusal, emits OrderChecked, Velocity untouched
                                                  +- accepts: forwards the order, re-reads the account after the CPI and asserts the caps
dashboard --> reads the Guard account and its OrderChecked events from the RPC
```

- `programs/guard/`: the Anchor program (`lib.rs` checks and CPI, `math.rs` limit math, `velocity.rs` Velocity
  account layouts).
- `tests-litesvm/`: replay tests on Velocity's real binary.
- `client/`, `mcp/`, `demo/`, `dashboard/`: the TypeScript client, the MCP server, the scripted agent and the dashboard.
