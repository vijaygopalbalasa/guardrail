#!/usr/bin/env node
// End to end on the local validator: dashboard/stop.html in a headless browser, opened as a Guardrail Watch alert link,
// with a Wallet Standard test wallet injected by THIS script (stop.html has no test hook). Needs the validator and the
// demo guard with resting orders: scripts/local-validator.sh start && node demo/setup.mjs && node demo/agent.mjs runaway
//   node client/test/stop-page.e2e.mjs     (from the repo root)
import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { chromium } from "playwright-core";
import { serveDashboard, injectTestWallet } from "./test-wallet.mjs";
import { accountInfo, checkedGuard, checkedVelocityUser } from "../../dashboard/guard-view.js";

const RPC = "http://127.0.0.1:8999";
const check = (ok, what) => { if (!ok) throw new Error(`FAILED: ${what}`); console.log(`ok  ${what}`); };
const d = JSON.parse(readFileSync("out/demo.json", "utf8"));
const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(`out/demo-owner-${d.owner.slice(0, 8)}.json`, "utf8"))));
const chain = async () => {
  const g = checkedGuard(await accountInfo(RPC, d.guard));
  return { paused: g.paused, orders: checkedVelocityUser(await accountInfo(RPC, g.velocityUser)).orders.length };
};

const start = await chain();
check(!start.paused && start.orders > 0, `demo guard trading with ${start.orders} resting orders`);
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
  await page.waitForFunction(() => /Paused, open orders cancelled|failed|declined|busy/.test(document.getElementById("status").textContent), null, { timeout: 60_000 });
  console.log(`page: ${await page.textContent("#status")}`);
  const after = await chain();
  check(after.paused && after.orders === 0, `on chain: paused, ${start.orders} orders cancelled (now ${after.orders})`);
  check((await page.textContent("#state")) === "Agent PAUSED", "page shows Agent PAUSED");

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
