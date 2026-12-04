#!/usr/bin/env node
// Creates the shared sandbox guard on Solana devnet, once, with the repo's own setup functions and the demo limits (the same
// path as demo/quickstart.mjs): the owner key gets devnet SOL from a funder, a Velocity account with 1,000 test dUSDT,
// a guard with the demo limits (4 SOL per order, 6 SOL at risk, 1,200 dUSDT a day, 2x, 2% band, a 50 dUSDT daily loss
// cap with the owner as keeper) as the account's delegate, and the agent key funded for fees.
//   node sandbox/setup.mjs --funder keys/dev.json --owner keys/sandbox-owner.json --agent keys/sandbox-agent.json
// Run again, it skips what already exists (and tops the agent up). Keys are read from the files, never printed. Devnet only.
import { readFileSync } from "node:fs";
// The client's own copy of web3.js, so the client and this script share one instance.
import { Connection, Keypair, LAMPORTS_PER_SOL } from "../client/node_modules/@solana/web3.js/lib/index.cjs.js";
import { GuardrailClient } from "../client/dist/index.js";
import { fund, setupVelocityAccount } from "../client/test/velocity-setup.mjs";
import { DEMO_LIMITS } from "../demo/setup.mjs";
import { DEVNET_GENESIS } from "./chain.mjs";

const RPC = "https://api.devnet.solana.com";
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const files = { funder: arg("--funder"), owner: arg("--owner"), agent: arg("--agent") };
if (!files.funder || !files.owner || !files.agent) {
  console.error("usage: node sandbox/setup.mjs --funder <devnet wallet.json> --owner <sandbox owner.json> --agent <sandbox agent.json>");
  process.exit(2);
}
const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(f, "utf8"))));
const funder = load(files.funder), owner = load(files.owner), agent = load(files.agent);
const conn = new Connection(RPC, "confirmed");
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("not Solana devnet; refusing");
const client = new GuardrailClient(conn);
const { guard, velocityUser } = client.guardFor(owner.publicKey);
const sol = (l) => (l / LAMPORTS_PER_SOL).toFixed(4);
console.log(`owner ${owner.publicKey.toBase58()}, agent ${agent.publicKey.toBase58()}, guard ${guard.toBase58()}`);

const ownerTarget = 0.3 * LAMPORTS_PER_SOL;
const ownerHas = await conn.getBalance(owner.publicKey);
if (ownerHas < 0.25 * LAMPORTS_PER_SOL) {
  console.log(`1/4 the owner has ${sol(ownerHas)} SOL; funding it to 0.3 SOL from ${funder.publicKey.toBase58()}`);
  await fund(conn, funder, owner.publicKey, ownerTarget - ownerHas);
} else console.log(`1/4 the owner has ${sol(ownerHas)} SOL`);

if (await conn.getAccountInfo(velocityUser)) console.log(`2/4 Velocity account ${velocityUser.toBase58()} exists`);
else {
  console.log("2/4 Velocity account (sub-account 0) with 1,000 test dUSDT from Velocity's devnet faucet");
  await setupVelocityAccount(conn, owner, 1_000);
}

const agentHas = await conn.getBalance(agent.publicKey);
if (agentHas < 0.04 * LAMPORTS_PER_SOL) {
  console.log(`3/4 the agent has ${sol(agentHas)} SOL; funding it to 0.05 SOL for fees (about 10,000 orders)`);
  await fund(conn, owner, agent.publicKey, 0.05 * LAMPORTS_PER_SOL - agentHas);
} else console.log(`3/4 the agent has ${sol(agentHas)} SOL for fees`);

if (await conn.getAccountInfo(guard)) console.log(`4/4 guard ${guard.toBase58()} exists`);
else {
  console.log("4/4 the guard with the demo limits, as the account's delegate; daily loss cap 50 dUSDT with the owner as keeper");
  // Velocity's devnet oracle is weeks old, so the staleness limits are loose on devnet (orders rest and do not fill).
  const init = await client.initGuard(owner, agent.publicKey, { ...DEMO_LIMITS, maxOracleStalenessSlots: 100_000_000n, exitMaxStalenessSlots: 100_000_000n });
  console.log(`  init_guard + delegate: ${init.signature}`);
  console.log(`  set_keeper: ${(await client.setKeeper(owner, owner.publicKey)).signature}`);
  console.log(`  set_daily_loss: ${(await client.setDailyLoss(owner, 50_000_000n)).signature}`);
}

const g = await client.getGuard(owner.publicKey);
const ok = g.agent.equals(agent.publicKey) && g.owner.equals(owner.publicKey) && !g.paused;
console.log(`guard read back: agent ${g.agent.equals(agent.publicKey) ? "matches" : "DIFFERS"}, ${g.paused ? "PAUSED" : "trading"}, ${Number(g.limits.maxOrderBase) / 1e9} SOL per order, ${Number(g.limits.markets[0].maxExposureBase) / 1e9} SOL at risk, band ${g.limits.priceBandBps / 100}%`);
console.log(`owner ${sol(await conn.getBalance(owner.publicKey))} SOL, agent ${sol(await conn.getBalance(agent.publicKey))} SOL left for fees`);
console.log(`dashboard: https://guardrail-perps.vercel.app/?rpc=${RPC}&guard=${guard.toBase58()}`);
if (!ok) process.exit(1);
