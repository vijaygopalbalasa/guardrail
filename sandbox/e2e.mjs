#!/usr/bin/env node
// End to end against a running sandbox (a Vercel deployment, or sandbox/dev-server.mjs): the status, then the four steps in
// order (runaway order, pause, order while paused, resume) and a write pressed too soon (refused, nothing sent). Every
// signature the sandbox returns is read again straight from devnet, not through the sandbox, and its logs must say what
// the sandbox claimed: the guard's verdict event, the guard's own log line, and which key signed.
//   node sandbox/e2e.mjs <base url> [--out <file>] [--auto-resume]
// --auto-resume then pauses, waits 3 minutes, and checks that the next status resumes the guard first (about 4 minutes).
// Run against a deployment, it writes notes/sandbox-e2e-devnet.txt.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkedGuard, decodeEvents } from "../dashboard/guard-view.js";
import { guardWords } from "./chain.mjs";

const base = process.argv[2]?.replace(/\/+$/, "");
if (!base || !/^https?:\/\//.test(base)) { console.error("usage: node sandbox/e2e.mjs <base url> [--out <file>] [--auto-resume]"); process.exit(2); }
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const local = /127\.0\.0\.1|localhost/.test(base);
const out = fileURLToPath(new URL(`../${arg("--out") ?? (local ? "out/sandbox-e2e-local.txt" : "notes/sandbox-e2e-devnet.txt")}`, import.meta.url));
const RPC = "https://api.devnet.solana.com";
const lines = [];
const log = (s) => { const l = `[${new Date().toISOString()}] ${s}`; lines.push(l); console.log(l); };
let passed = 0;
const failed = [];
const check = (ok, what) => { log(`${ok ? "ok  " : "FAIL"} ${what}`); if (ok) passed++; else failed.push(what); return ok; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gap = () => sleep(4_500); // the sandbox takes one write per 4 seconds

async function api(action) {
  const t0 = Date.now();
  const init = action === "status" ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) };
  const r = await fetch(`${base}/api/sandbox`, init);
  const body = await r.json().catch(() => ({ error: `not JSON (HTTP ${r.status})` }));
  return { status: r.status, body, ms: Date.now() - t0 };
}

async function rpc(method, params) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      if (r.status === 429 && i < 6) { await sleep(1500 * i); continue; }
      const j = await r.json();
      if (j.error) throw new Error(`${method}: ${j.error.message}`);
      return j.result;
    } catch (e) { if (i >= 6) throw e; await sleep(1500 * i); }
  }
}
async function guardOnDevnet(address) {
  const r = await rpc("getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
  return checkedGuard(r.value ? { owner: r.value.owner, data: Buffer.from(r.value.data[0], "base64") } : null);
}

/** Reads the transaction straight from devnet and checks the sandbox's claims against its logs. */
async function onDevnet(label, sig, { signer, who, guard, rule, paused }) {
  let t = null;
  for (let i = 0; i < 20 && !t; i++) { t = await rpc("getTransaction", [sig, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]); if (!t) await sleep(1000); }
  if (!check(Boolean(t), `${label}: devnet has the transaction https://explorer.solana.com/tx/${sig}?cluster=devnet`)) return;
  const logs = t.meta.logMessages ?? [];
  const words = guardWords(logs);
  check(t.meta.err === null, `${label}: devnet says it succeeded (slot ${t.slot})`);
  check(t.transaction.message.accountKeys[0] === signer, `${label}: signed and paid by the ${who} key ${signer}`);
  if (rule !== undefined) {
    const ev = decodeEvents(logs, guard);
    check(ev.length === 1 && !ev[0].accepted && Number(ev[0].rule) === rule, `${label}: the guard's OrderChecked event on devnet: refused, rule G${rule}, value ${ev[0]?.value}, cap ${ev[0]?.cap}`);
    check(words.some((w) => w.startsWith(`guard REFUSED (rule ${rule})`)), `${label}: the guard's own words on devnet: "${words.join(" / ")}"`);
  }
  if (paused !== undefined) check(words.includes(`guard: paused = ${paused}`), `${label}: the guard's own words on devnet: "${words.join(" / ")}"`);
}

log(`sandbox end to end against ${base}`);
const s = await api("status");
if (!check(s.status === 200 && s.body.ok && s.body.network === "devnet", `status: HTTP ${s.status} in ${s.ms} ms${s.body.error ? ` (${s.body.error})` : ""}`)) {
  writeFileSync(out, `${lines.join("\n")}\n`);
  process.exit(1);
}
const G = s.body.guard;
log(`sandbox guard ${G.address} (owner ${G.owner}, agent ${G.agent}): ${G.paused ? "PAUSED" : "trading"}, ${G.refusedTotal} refused so far; limits ${G.limits.orderSol} SOL per order, ${G.limits.exposureSol} SOL at risk, band ${G.limits.bandPct}%; oracle $${G.oracleUsd}`);
if (G.paused) {
  await gap();
  const r = await api("resume");
  log(`it started paused, so resume first: HTTP ${r.status}, tx ${r.body.tx?.signature}`);
}

await gap();
const ra = await api("runaway");
if (check(ra.status === 200 && ra.body.verdict?.rule === "G1" && !ra.body.verdict.accepted, `1. runaway order: HTTP ${ra.status} in ${ra.ms} ms: ${ra.body.order?.sizeSol} SOL at $${ra.body.order?.priceUsd} -> ${ra.body.verdict ? `refused by ${ra.body.verdict.name}: ${ra.body.verdict.text}` : ra.body.error}`)) {
  await onDevnet("1. runaway order", ra.body.tx.signature, { signer: G.agent, who: "agent", guard: G.address, rule: 1 });
  const a = ra.body.alerts?.[0];
  check(a?.title === "Guardrail refused your agent (G1)" && /^Refused (an order|\d+ orders) by G1 order size: 8 SOL in one order, limit 4 SOL\. Nothing reached Velocity\.$/.test(a?.text ?? ""), `1. the phone alert (the watcher's code): "${a?.title}" / "${a?.text}" / buttons ${a?.buttons?.map((b) => b.label).join(", ")}`);
  check(a?.buttons?.[0]?.url === `https://guardrail-perps.vercel.app/stop.html?guard=${G.address}`, `1. its Pause agent button opens ${a?.buttons?.[0]?.url}`);
}

const early = await api("pause");
check(early.status === 429, `a second write within 4 s: HTTP ${early.status}: "${early.body.error}"`);
check(!(await guardOnDevnet(G.address)).paused, "the guard on devnet is still trading: the early press sent nothing");

await gap();
const pa = await api("pause");
if (check(pa.status === 200 && pa.body.words?.includes("guard: paused = true"), `2. pause: HTTP ${pa.status} in ${pa.ms} ms: ${pa.body.words?.join(" / ") ?? pa.body.error}; agent orders cancelled: ${pa.body.cancelled?.length ?? "?"}; alert "${pa.body.alerts?.[0]?.title}"`)) {
  await onDevnet("2. pause", pa.body.tx.signature, { signer: G.owner, who: "owner", paused: true });
  check((await guardOnDevnet(G.address)).paused, "2. the guard account on devnet reads paused");
}

await gap();
const op = await api("order-while-paused");
if (check(op.status === 200 && op.body.verdict?.rule === "G7", `3. order while paused: HTTP ${op.status} in ${op.ms} ms: ${op.body.order?.sizeSol} SOL at $${op.body.order?.priceUsd} -> ${op.body.verdict ? `refused by ${op.body.verdict.name}` : op.body.error}; alert "${op.body.alerts?.[0]?.title}": "${op.body.alerts?.[0]?.text}"`)) {
  await onDevnet("3. order while paused", op.body.tx.signature, { signer: G.agent, who: "agent", guard: G.address, rule: 7 });
}

await gap();
const re = await api("resume");
if (check(re.status === 200 && re.body.words?.includes("guard: paused = false"), `4. resume: HTTP ${re.status} in ${re.ms} ms: ${re.body.words?.join(" / ") ?? re.body.error}; alert "${re.body.alerts?.[0]?.title}"`)) {
  await onDevnet("4. resume", re.body.tx.signature, { signer: G.owner, who: "owner", paused: false });
  check(!(await guardOnDevnet(G.address)).paused, "4. the guard account on devnet reads trading");
}

if (process.argv.includes("--auto-resume")) {
  await gap();
  const p = await api("pause");
  check(p.status === 200, `5. pause again and leave it: HTTP ${p.status}, tx ${p.body.tx?.signature}`);
  log("5. waiting 3 minutes and 10 seconds without touching the sandbox...");
  await sleep(190_000);
  const st = await api("status");
  const ar = st.body.autoResumed;
  if (check(st.status === 200 && ar?.tx?.signature && st.body.guard?.paused === false, `5. the next status resumed it first: paused for ${ar?.pausedForSeconds} s, tx ${ar?.tx?.signature}`)) {
    await onDevnet("5. auto-resume", ar.tx.signature, { signer: G.owner, who: "owner", paused: false });
  }
}

const end = await api("status");
log(`after the run: ${end.body.guard?.refusedTotal} refused on chain (G1 ${end.body.guard?.refusedByRule?.G1}, G7 ${end.body.guard?.refusedByRule?.G7}); fees left: owner ${end.body.guard?.feesLeftSol?.owner} SOL, agent ${end.body.guard?.feesLeftSol?.agent} SOL`);
log(`${passed} checks passed, ${failed.length} failed${failed.length ? `: ${failed.join("; ")}` : ""}`);
writeFileSync(out, `Guardrail no-wallet sandbox, end to end against ${base} (${new Date().toISOString()})\nEvery signature below was read again straight from ${RPC}, not through the sandbox.\n\n${lines.join("\n")}\n`);
console.log(`written ${out}`);
process.exit(failed.length ? 1 : 0);
