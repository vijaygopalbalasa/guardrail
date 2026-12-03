#!/usr/bin/env node
// End to end on the local validator: dashboard/stop.html in a headless browser, opened as a Guardrail Watch alert link,
// with a Wallet Standard test wallet injected by THIS script (stop.html has no test hook). Needs the validator and the
// demo guard with resting orders: scripts/local-validator.sh start && node demo/setup.mjs && node demo/agent.mjs runaway
//   node client/test/stop-page.e2e.mjs     (from the repo root)
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { GuardrailClient, discriminator, encodeOrderParams, toBase, VELOCITY_PROGRAM_ID } from "../dist/index.js";
import { addressesFor } from "../../dashboard/setup-tx.js";
import { chromium } from "playwright-core";
import { serveDashboard, injectTestWallet } from "./test-wallet.mjs";
import { accountInfo, checkedGuard, checkedVelocityUser } from "../../dashboard/guard-view.js";

const RPC = "http://127.0.0.1:8999";
const check = (ok, what) => { if (!ok) throw new Error(`FAILED: ${what}`); console.log(`ok  ${what}`); };
const d = JSON.parse(readFileSync("out/demo.json", "utf8"));
const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(`out/demo-owner-${d.owner.slice(0, 8)}.json`, "utf8"))));
const chain = async () => {
  const g = checkedGuard(await accountInfo(RPC, d.guard));
  const ids = checkedVelocityUser(await accountInfo(RPC, g.velocityUser)).orders.map((o) => o.orderId);
  const placed = new Set(g.placedOrderIds);
  return { paused: g.paused, agent: ids.filter((i) => placed.has(i)).length, own: ids.filter((i) => !placed.has(i)).length };
};

// The owner's own resting order, placed directly on Velocity (not through the guard): the tap must leave it alone.
const conn = new Connection(RPC, "confirmed");
const a = await addressesFor(d.owner);
const pricing = await new GuardrailClient(conn).remainingAccounts(new PublicKey(a.velocityUser), 0);
const m = (k, w, sg = false) => ({ pubkey: new PublicKey(k), isSigner: sg, isWritable: w });
const ownIx = new TransactionInstruction({ programId: new PublicKey(VELOCITY_PROGRAM_ID), keys: [m(a.state, false), m(a.velocityUser, true), m(d.owner, false, true), ...pricing],
  data: Buffer.concat([discriminator("global", "place_perp_order"), encodeOrderParams({ side: "long", size: toBase(0.2), orderType: "oracle", oracleOffset: -5_000_000n })]) });
const tx = new Transaction().add(ownIx); tx.feePayer = owner.publicKey; tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash; tx.sign(owner);
await conn.confirmTransaction(await conn.sendRawTransaction(tx.serialize()), "confirmed");

const start = await chain();
check(!start.paused && start.agent > 0 && start.own === 1, `demo guard trading; the agent has ${start.agent} resting orders, the owner 1 of their own`);
const { base, close } = await serveDashboard();
const browser = await chromium.launch({ headless: true });
const url = `${base}/stop.html?guard=${d.guard}&rpc=${encodeURIComponent(RPC)}`;
try {
  // A stranger's wallet: no button, and the page says why.
  const p1 = await (await browser.newContext()).newPage();
  await injectTestWallet(p1, Keypair.generate());
  await p1.goto(url);
  await p1.waitForSelector("#wallets button");
  await p1.click("#wallets button");
  await p1.waitForFunction(() => /not this guard's owner/.test(document.getElementById("status").textContent));
  check((await p1.$$("#wallets button")).length === 0, "another wallet gets no pause button and a plain reason");

  // The owner: one tap pauses and cancels the resting orders in one signature.
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (e) => console.log(`page error: ${e.message}`));
  await injectTestWallet(page, owner);
  await page.goto(url);
  await page.waitForFunction(() => document.getElementById("state").textContent === "Agent trading");
  await page.click("#wallets button");
  await page.waitForFunction(() => /Pause agent and cancel its \d+ open orders?/.test(document.getElementById("wallets").textContent));
  console.log(`page button: ${await page.textContent("#wallets button")}`);
  await page.click("#wallets button");
  await page.waitForFunction(() => /Paused, the agent's open orders cancelled|failed|declined|busy/.test(document.getElementById("status").textContent), null, { timeout: 60_000 });
  console.log(`page: ${await page.textContent("#status")}`);
  const after = await chain();
  check(after.paused && after.agent === 0, `on chain: paused, the agent's ${start.agent} orders cancelled (now ${after.agent})`);
  check(after.own === 1, "the owner's own order is still open");
  check((await page.textContent("#state")) === "Agent paused", "page shows Agent paused");

  // Resume from the same page.
  await page.waitForFunction(() => document.getElementById("wallets").textContent.includes("Resume agent"));
  await page.click("#wallets button");
  await page.waitForFunction(() => /Resumed|failed/.test(document.getElementById("status").textContent), null, { timeout: 60_000 });
  check(!(await chain()).paused, "on chain: resumed");
} finally {
  await browser.close();
  close();
}
console.log("stop page e2e: PASS");
