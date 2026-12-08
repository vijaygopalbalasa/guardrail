# Guardrail in five minutes

Guardrail is a Solana program that sits between an AI trading agent and its Velocity perps account. The agent's key can
trade only through it; every order is checked on chain against the owner's limits, and the agent has no way to withdraw.
Everything below is on public devnet or in this repository; nothing runs on mainnet. One outside builder ran the offline replay of the earlier build in November; nobody outside has run the live path yet.

Why it matters: Velocity's docs say a compromised delegate can at worst ["trade the position badly"](https://docs.velocity.exchange/protocol/getting-started/delegated-accounts);
Guardrail is the delegate that bounds "badly". Velocity's own margin cap covers leverage; Guardrail adds order size, worst-case exposure,
daily notional, price band and daily loss.

## 0. Built during the hackathon (Dec 1 to 8): Guardrail Watch

Everything after the tag `pre-hackathon-dec1` is this week's work
([compare](https://github.com/vijaygopalbalasa/guardrail/compare/pre-hackathon-dec1...master)): phone alerts when the agent is
refused or nears a cap, and a one-signature stop. Before this week the guard already refused orders and had a `set_paused`
instruction; what is new is that the owner hears about it and can stop the agent from a phone.

- Try it live, no wallet, 30 seconds: [watch.html#live](https://guardrail-perps.vercel.app/watch.html#live). Five buttons on a
  shared sandbox guard whose owner and agent keys the demo server holds: a runaway order refused (G1), the alert the phone
  would get (written by the watcher's own code), an order inside the limits accepted and resting on Velocity, pause (which
  cancels that order), an order refused as paused (G7), resume. Each is a real devnet
  transaction, read back from its logs before the page shows it (`sandbox/`, `notes/sandbox-e2e-devnet.txt`).
- One page, no install: [watch.html](https://guardrail-perps.vercel.app/watch.html) (type an order, see the verdict from the live devnet guard).
- No npm install, 30 seconds after cloning: `node watch/watch.mjs --guard HMwVJCozmVJ2qL992oFnWTKetXNgtSYbbRqyExEMC3qg --once` reads the demo guard
  on devnet (no key). Drop `--once` and add `--notify ntfy:<a long random topic>` to get alerts in the ntfy app (on Android, turn on Instant delivery in
  the topic's Subscription settings; the default Firebase delivery showed nothing for about ten minutes on our Seeker).
- The stop page for the same guard: [stop.html](https://guardrail-perps.vercel.app/stop.html?guard=HMwVJCozmVJ2qL992oFnWTKetXNgtSYbbRqyExEMC3qg).
  Only the owner wallet gets a button; one signature pauses the agent and cancels the orders the agent placed (never the owner's own).
- Receipts: `notes/watch-runaway-devnet.txt` (a fresh devnet guard on Dec 2 and the runaway agent: 31 refusals on chain, 4 phone
  alerts, every refusal counted); `notes/watch-e2e-devnet.txt` (on devnet: pause alert, the agent's next order refused on chain as paused, alert,
  resume alert, each with its transaction); `notes/stop-page-e2e.txt` (browser with a test wallet on a local
  validator: 3 agent orders cancelled, the owner's own order still open); CI (`scripts/linux-try-it.sh`, step 9) runs 102
  tests (93 written this week) and the watcher end to end on a local validator; all pass.
- Your own: the last step of [setup.html](https://guardrail-perps.vercel.app/setup.html) gives your guard a topic, the watcher
  command and its stop page.
- No server: `.github/workflows/watch-my-guard.yml` runs the same watcher from a fork on GitHub Actions, with no keys (a
  variable `GUARDRAIL_GUARD`, a secret `GUARDRAIL_NOTIFY`; README, "No server"). Proven here on the sandbox guard: a refusal
  between two runs, exactly one alert (`notes/watch-actions-devnet.txt`). GitHub runs it every 5 minutes at best and often far
  less: on this repo its first scheduled run came 8 hours 41 minutes after the workflow was added.

## 1. One minute, nothing to install

`node demo/replay-llm.mjs` (no key, no SOL, no `npm install`): the language-model agent's recorded devnet run, turn by
turn: what the model said, the order it asked for, the guard's verdict and the devnet transaction.

## 2. One minute, three links

- An order over the per-order limit, [refused on chain](https://explorer.solana.com/tx/3Nejq2iEaLGW5yPmuq7UTcs6J41Ch3wqrseUYxAVgFjcsXau4cM8HrEx4vYu2HXwahyH1W1yJ3qz9vsYiWbs3vvh?cluster=devnet) for a brand-new wallet's guard (ours).
- The agent's own key trying to [withdraw](https://explorer.solana.com/tx/MeqydoxZ7vN3P1RTP7RRvWGSCjSmnfUos2jF3HVgungvWp7ZqfFzgTeT4hHjoKEk4v3GkC3VTW2itHCKoQyf6P3?cluster=devnet) around the guard, refused by Velocity.
- The [live dashboard](https://guardrail-perps.vercel.app): limits, accepted and refused orders with their reasons, and the
  [replay](https://guardrail-perps.vercel.app/replay.html) of a runaway bot, unguarded vs guarded.

## 3. Three minutes, your own guard (Node 22, about 0.1 devnet SOL)

```sh
git clone https://github.com/vijaygopalbalasa/guardrail && cd guardrail
npm --prefix client ci && npm --prefix client run build && npm --prefix mcp ci && npm --prefix demo ci
node demo/quickstart.mjs --keypair <devnet wallet.json>   # a Velocity account, a guard with demo limits, an agent key
node demo/try-mcp.mjs                                     # as the agent, over MCP: 8 answers, each checked
node demo/bypass-attempt.mjs                              # the agent's own key: 3 of 3 attempts refused
```

No devnet SOL? `faucet.solana.com` (web). Faucet dry? Open an issue with your devnet address and I will send 0.1 devnet SOL.
What a run looks like on Linux from a fresh clone: `notes/linux-fresh-wallet-nov28.txt`.

## Where each limit is proven

| Limit | Public devnet (orders rest, never fill) | With fills or in tests |
|---|---|---|
| G1 order size | [refused](https://explorer.solana.com/tx/2wVqpYBxPaypu8WAwDoZsjXh6QDh9rHdoQG91sk1J3mLQuPXBgDhHq3tkBrd7XEckZ6T2p5r28wkHw1noFvfpnBV?cluster=devnet) | mainnet fork, 22.25 SOL refused (`notes/mainnet-fork-live.md`) |
| G2 markets and order types | [market order refused](https://explorer.solana.com/tx/2nrTeju6BGPM2xACV1vMbiutdsQxouenGUaYc9tX7Ly2FXWgJNxPeCPTcie6iX4LQanFSd8hKMvwZ4eW7mWFaduA?cluster=devnet) | tests (`notes/RED.md`) |
| G3 daily notional | [1,416.61 dUSDT refused at a 1,200 cap](https://explorer.solana.com/tx/25VUr6V5t1iRabyoCkaTFqAaVBakE9dzfk2pQXaR4MxacxnAidkUTpJv6TYMUR3FWB3eE7FHf4axesABcJFa56vc?cluster=devnet) | runaway replay, 12 refused (`notes/runaway-replay.txt`) |
| G4 worst-case exposure (resting orders count) | [6.5 SOL refused at a 6 SOL cap](https://explorer.solana.com/tx/3Y9CLmte817AyU6iBusvjj6tVccj1HRQxapAC86RBXfftzFokGYzVW6Rqk9Xz8LkRB9YRFoCVnEAPxmfRER42Rv8?cluster=devnet) | mainnet fork, 4 SOL refused at the cap |
| G5 leverage | needs fills | leverage replay, 97 refused (`notes/g5-replay.txt`) |
| G6 price band | [5% off the oracle refused](https://explorer.solana.com/tx/5LZdbdiNxGVD5rBQVQznjvZxDN1EgkqBoxX1kfK6x4QAKpQ7HjUtZW3NSJdJtE5TVNnzWiuniZxjGAC6gMyB4ceW?cluster=devnet) | tests |
| G7 owner only (limits, pause, agent) | [order refused while paused](https://explorer.solana.com/tx/FUWoxTjvLJ1Eb7bwbTSzuu6ZGtP5bdhvX7rF5mAPwVc7FFUHo6FBr5ZV9YnKT5veGkEFccoHT6bwp9tee7FfvnS?cluster=devnet) (Dec 1); the agent's MCP tools cannot change a limit | tests |
| G8 no withdraw | [agent's withdraw refused](https://explorer.solana.com/tx/MeqydoxZ7vN3P1RTP7RRvWGSCjSmnfUos2jF3HVgungvWp7ZqfFzgTeT4hHjoKEk4v3GkC3VTW2itHCKoQyf6P3?cluster=devnet) | the program has no withdraw instruction |
| G9 exits always allowed (inside the band) | needs a position | tests (`notes/RED.md`, round 8) and a planted bug (`notes/planted-bug-summary.txt`) |
| G10 daily loss | needs fills | runaway replay, 20 refused (`notes/runaway-replay.txt`) |

`notes/planted-bug-summary.txt`: 75 bugs planted on purpose (each check broken or removed), 74 caught by the tests. The
one missed removes a backup check after the Velocity call that the checks before it make unreachable. Five internal
review rounds and their fixes are in `audits/`.

## Limits, plainly

- Devnet and local forks only; nothing runs on Solana mainnet.
- Velocity's devnet oracle is weeks old, so public devnet orders rest without filling; fills are shown on local forks.
- The guard wraps `place_perp_order` and `cancel_order`, not `place_and_take` (a missing feature, not a bypass).
- Leverage can drift with price after an order is placed (2.17x against a 2.0x cap in the leverage replay).
