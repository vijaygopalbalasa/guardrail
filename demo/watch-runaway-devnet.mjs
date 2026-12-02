#!/usr/bin/env node
// Guardrail Watch against a real runaway agent on public devnet: a FRESH guard, the watcher reading it every 5 s and pushing
// each alert to ntfy (and the log), while the scripted runaway agent (through guardrail-mcp) keeps asking for orders past the
// limits. Every refusal is a devnet transaction; every alert below came from the watcher reading the guard account.
//   NTFY_TOPIC=<long random topic> node demo/watch-runaway-devnet.mjs   -> notes/watch-runaway-devnet.txt
// Costs about 0.11 devnet SOL from keys/dev.json plus a fee per order. The topic is not written to the receipt.
process.env.DEMO_NETWORK = "devnet";
process.env.DEMO_PACE_MS ??= "1500";
const { writeFileSync } = await import("node:fs");
const { fileURLToPath } = await import("node:url");
const { setupDemo } = await import("./setup.mjs");
const { runAgent } = await import("./agent.mjs");
const { tick, parseArgs, makeSender, makeThrottle } = await import("../watch/watch.mjs");

const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const topic = process.env.NTFY_TOPIC;
const push = topic ? makeSender(`ntfy:${topic}`) : null;
const lines = [];
const log = (s) => { const l = `[${new Date().toISOString()}] ${s}`; lines.push(l); console.log(l); };
const alerts = [];
// The same throttle the watcher uses: the first refusal at once, later ones summed at most once a minute.
const send = makeThrottle(async (a) => {
  alerts.push(a);
  log(`ALERT ${a.kind}${a.rule ? ` ${a.rule} x${a.count}` : ""}: ${a.text}`);
  if (push) await push(a);
}, { windowMs: 60_000 });

const demo = await setupDemo(RPC);
log(`fresh devnet guard ${demo.guard} (owner ${demo.owner}); watcher every 5 s${topic ? ", alerts pushed to ntfy" : ""}`);
const o = parseArgs(["--guard", demo.guard, "--rpc", RPC, "--every", "5"]);
let state = await tick(o, null, send);
let running = true;
const watcher = (async () => {
  while (running) {
    await new Promise((r) => setTimeout(r, 5000));
    try { state = await tick(o, state, send); } catch (e) { log(`watcher read failed, retrying: ${e.message}`); }
  }
})();
const summary = await runAgent({ mode: "runaway", demo, log: (l) => log(`agent: ${l}`) });
await new Promise((r) => setTimeout(r, 8000));
running = false;
await watcher;
state = await tick(o, state, send);
await send.flush(Infinity); // the summed alert still waiting at the end
const refusedAlerts = alerts.filter((a) => a.kind === "refused").reduce((n, a) => n + a.count, 0);
const onChain = Object.values(state.refused).reduce((x, y) => x + Number(y), 0);
log(`done: ${alerts.length} phone alerts for ${onChain} refusals on chain (every refusal counted in an alert: ${refusedAlerts === onChain})`);
const out = fileURLToPath(new URL("../notes/watch-runaway-devnet.txt", import.meta.url));
writeFileSync(out, `Guardrail Watch against the runaway agent on devnet (${new Date().toISOString()})\nguard ${demo.guard}; dashboard https://guardrail-perps.vercel.app/?rpc=${RPC}&guard=${demo.guard}\n\n${lines.join("\n")}\n`);
if (refusedAlerts !== onChain) { console.error("MISMATCH: alerted refusals differ from on-chain refusals"); process.exit(2); }
