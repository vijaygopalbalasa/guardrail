#!/usr/bin/env node
// Guardrail Watch: reads a guard on chain every few seconds and tells the owner's phone when the agent is refused,
// nears a cap, or the guard changes, with a one-tap link to pause the agent. Reads only public chain data; holds no keys.
//
//   node watch/watch.mjs --guard <GUARD_ADDRESS> [--rpc https://api.devnet.solana.com] [--every 10]
//        [--notify stdout | ntfy:<topic> | telegram | webhook:<https url>] [--site https://guardrail-perps.vercel.app]
//        [--state watch-state.json]   (remember the last read across restarts)
//        [--quiet 60]   (at most one refusal alert per this many seconds; the rest are summed into the next one)
//        [--once]   (one read and exit, for a scheduler such as GitHub Actions: .github/workflows/watch-my-guard.yml)
//
// telegram reads TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID from the environment (never from the command line).
import { accountInfo, checkedGuard } from "../dashboard/guard-view.js";
import { baselineAlert, diffGuard, mergeRefusals } from "./alerts.mjs";
import { walletDeepLinks } from "../dashboard/stop-logic.js";
import { pathToFileURL } from "node:url";
import { readFileSync, writeFileSync, renameSync } from "node:fs";

export function parseArgs(argv) {
  const o = { rpc: "https://api.devnet.solana.com", every: 10, notify: "stdout", site: "https://guardrail-perps.vercel.app", once: false, state: null, quiet: 60 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => { const x = argv[++i]; if (x === undefined) throw new Error(`${k} needs a value`); return x; };
    if (k === "--guard") o.guard = v();
    else if (k === "--rpc") o.rpc = v();
    else if (k === "--every") o.every = Number(v());
    else if (k === "--notify") o.notify = v();
    else if (k === "--site") o.site = v();
    else if (k === "--once") o.once = true;
    else if (k === "--state") o.state = v();
    else if (k === "--quiet") o.quiet = Number(v());
    else throw new Error(`unknown option ${k}`);
  }
  if (!o.guard || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(o.guard)) throw new Error("--guard <address> is required");
  if (!(o.every >= 2)) throw new Error("--every must be at least 2 seconds (public RPCs rate-limit)");
  return o;
}

/** The same page opened inside Phantom's in-app browser on a phone, where the owner wallet can sign at once. */
const inPhantom = (url) => walletDeepLinks(url, new URL(url).origin).phantom;

/** What the owner's phone shows for an alert (the ntfy and Telegram pushes): the title, the text and its buttons. */
export function phoneView(a) {
  const buttons = a.action ? [{ label: a.action.label, url: a.action.url }, { label: "Open in Phantom", url: inPhantom(a.action.url) }] : [];
  return { title: titleOf(a), text: a.text, buttons };
}

/** A sender for the chosen channel: (alert) => Promise<void>. */
export function makeSender(spec, env = process.env, fetchImpl = fetch) {
  if (spec === "stdout") return async (a) => { console.log(`[${new Date().toISOString()}] ${a.kind}: ${a.text}${a.action ? `\n  ${a.action.label}: ${a.action.url}` : ""}`); };
  if (spec.startsWith("ntfy:")) {
    const topic = spec.slice(5);
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(topic)) throw new Error("ntfy topic: 8 to 64 letters, digits, - or _ (pick a hard-to-guess one)");
    return async (a) => {
      const v = phoneView(a);
      // A refusal or a pause is what the owner must see now: high priority makes the phone pop it up over other apps.
      const urgent = a.kind === "refused" || a.kind === "paused";
      const headers = { Title: v.title, Tags: a.kind === "refused" ? "no_entry" : a.kind === "paused" ? "pause_button" : "warning", Priority: urgent ? "high" : "default" };
      if (a.action) { headers.Click = a.action.url; headers.Actions = v.buttons.map((b) => `view, ${b.label}, ${b.url}`).join("; "); }
      const r = await fetchImpl(`https://ntfy.sh/${topic}`, { method: "POST", headers, body: v.text });
      if (!r.ok) throw new Error(`ntfy ${r.status}`);
    };
  }
  if (spec === "telegram") {
    const token = env.TELEGRAM_BOT_TOKEN, chat = env.TELEGRAM_CHAT_ID;
    if (!token || !chat) throw new Error("set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID");
    return async (a) => {
      const v = phoneView(a);
      const body = { chat_id: chat, text: `${v.title}\n${v.text}`, disable_web_page_preview: true };
      if (v.buttons.length) body.reply_markup = { inline_keyboard: [v.buttons.map((b) => ({ text: b.label, url: b.url }))] };
      const r = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`telegram ${r.status}`);
    };
  }
  if (spec.startsWith("webhook:")) {
    const url = new URL(spec.slice(8));
    if (url.protocol !== "https:") throw new Error("webhook must be https");
    return async (a) => {
      const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(a) });
      if (!r.ok) throw new Error(`webhook ${r.status}`);
    };
  }
  throw new Error(`unknown --notify ${spec}`);
}

export function titleOf(a) {
  return { refused: `Guardrail refused your agent (${a.rule})`, "near-cap": "Guardrail: agent near today's cap", paused: "Guardrail: agent paused",
    resumed: "Guardrail: agent resumed", "agent-changed": "Guardrail: agent key changed", "limits-changed": "Guardrail: limits changed",
    reset: "Guardrail: guard account replaced?", baseline: "Guardrail Watch: first read of your guard" }[a.kind] ?? "Guardrail";
}

// The last read, saved after every poll, so a restart reports what changed while the watcher was down.
const toJson = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? { $big: v.toString() } : v));
const fromJson = (t) => JSON.parse(t, (_, v) => (v && typeof v === "object" && typeof v.$big === "string" && Object.keys(v).length === 1 ? BigInt(v.$big) : v));
export function saveState(file, guard, g, throttle = null) {
  writeFileSync(`${file}.tmp`, toJson({ guard, g, throttle }));
  renameSync(`${file}.tmp`, file);
}
export function loadStateFull(file, guard) {
  try { const s = fromJson(readFileSync(file, "utf8")); return s.guard === guard ? s : null; } catch { return null; }
}
export function loadState(file, guard) { return loadStateFull(file, guard)?.g ?? null; }

/**
 * A phone should not buzz on every refused order. The first refusal goes out at once; more within `windowMs` wait and go out
 * as one summed alert when the window has passed. Pause, resume, near-cap, limit and agent changes always go out at once.
 */
export function makeThrottle(send, { windowMs = 60_000 } = {}, saved = null) {
  let lastSent = Number.isFinite(saved?.lastSent) ? saved.lastSent : -Infinity;
  let pending = Array.isArray(saved?.pending) ? saved.pending : [];
  // A waiting refusal is cleared only after the push succeeded; a failed push keeps it for the next try.
  const flush = async (now) => {
    if (!pending.length || now - lastSent < windowMs) return;
    const [merged] = mergeRefusals(pending);
    await send(merged);
    pending = [];
    lastSent = now;
  };
  return {
    // Non-refusal alerts go first: if one fails, the read throws and is retried, before any refusal was queued (no double count).
    // Refusals are queued, then flushed; a failed flush keeps them queued and does not fail the read (no loss, no double count).
    async push(alerts, now = Date.now()) {
      for (const a of alerts) if (a.kind !== "refused") await send(a);
      pending.push(...alerts.filter((a) => a.kind === "refused"));
      try { await flush(now); this.lastError = null; } catch (e) { this.lastError = e; console.error(`alert not sent yet, kept for the next try: ${e.message}`); }
    },
    lastError: null,
    flush,
    /** What to keep in the state file so a restart still sends the waiting refusals. */
    save: () => ({ pending, lastSent: Number.isFinite(lastSent) ? lastSent : null }),
    get waiting() { return pending.length; },
  };
}

const readGuard = (rpc, g) => accountInfo(rpc, g).then((i) => checkedGuard(i));

/** One poll: read, diff against the last read, send. Returns the new state. Errors reading are reported once, not per poll. */
export async function tick(o, prev, send, read = readGuard) {
  const next = await read(o.rpc, o.guard);
  const alerts = mergeRefusals(diffGuard(prev, next, { guard: o.guard, base: o.site }));
  if (send.push) await send.push(alerts); else for (const a of alerts) await send(a);
  return next;
}

/**
 * One read, for a scheduler such as GitHub Actions (--once): compare with the read saved in --state, send what changed, then
 * save the new read. With nothing saved it cannot know what was already reported, so it sends one alert with the guard's own
 * on-chain counters (baselineAlert) instead of guessing. Delivery is at least once: a refusal alert that fails to send stays
 * in the state file and goes out with the next run's; a failed read or any other failed alert leaves the saved read as it
 * was, so the next run reports the same change again. Returns { next, sent, failed, kept }.
 */
export async function runOnce(o, send, read = readGuard) {
  const saved = o.state ? loadStateFull(o.state, o.guard) : null;
  const next = await read(o.rpc, o.guard);
  const ctx = { guard: o.guard, base: o.site };
  const fresh = saved?.g ? diffGuard(saved.g, next, ctx) : [baselineAlert(next, ctx)];
  const refusals = [...(Array.isArray(saved?.throttle?.pending) ? saved.throttle.pending : []), ...fresh.filter((a) => a.kind === "refused")];
  const sent = [];
  for (const a of fresh) if (a.kind !== "refused") { await send(a); sent.push(a); }
  let kept = [], failed = null;
  if (refusals.length) {
    const [merged] = mergeRefusals(refusals);
    try { await send(merged); sent.push(merged); } catch (e) { kept = refusals; failed = e; }
  }
  if (o.state) saveState(o.state, o.guard, next, { pending: kept, lastSent: null });
  return { next, sent, failed, kept: kept.length };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.once) {
    const r = await runOnce(o, makeSender(o.notify));
    if (o.notify !== "stdout") for (const a of r.sent) console.log(`sent ${a.kind}${a.rule ? ` ${a.rule}` : ""}: ${a.text}`);
    const g = r.next, refused = Object.values(g.refused).reduce((x, y) => x + Number(y), 0);
    console.log(`guard ${o.guard} on ${o.rpc}: agent ${g.paused ? "PAUSED" : "trading"}; ${g.acceptedCount} orders accepted, ${refused} refused on chain; ${r.sent.length} ${r.sent.length === 1 ? "alert" : "alerts"} sent${o.notify === "stdout" ? "" : ` to ${o.notify.split(":")[0]}`}`);
    if (r.failed) { console.error(`the refusal alert was not sent (${r.failed.message}); ${o.state ? "it is kept in the state file for the next run" : "no --state file, so it is lost"}`); process.exitCode = 1; }
    return;
  }
  const saved = o.state ? loadStateFull(o.state, o.guard) : null;
  const send = makeThrottle(makeSender(o.notify), { windowMs: o.quiet * 1000 }, saved?.throttle);
  const persist = (g) => { if (o.state) saveState(o.state, o.guard, g, send.save()); };
  let state = saved?.g ?? null;
  // Pending refusals are sent before exit, so a stop never swallows them.
  const stop = async () => { try { await send.flush(Infinity); } catch (e) { console.error(`could not send the waiting alerts: ${e.message}`); } persist(state); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  state = await tick(o, state, send);
  // Nothing saved to compare with: say so, with the guard's own counters (a failed push here does not stop the watcher).
  if (!saved?.g) { try { await send.push([baselineAlert(state, { guard: o.guard, base: o.site })]); } catch (e) { console.error(`could not send the first-read alert: ${e.message}`); } }
  persist(state);
  const refused = Object.values(state.refused).reduce((x, y) => x + Number(y), 0);
  const summary = `agent ${state.paused ? "PAUSED" : "trading"}; ${state.acceptedCount} orders accepted, ${refused} refused on chain`;
  console.log(`watching guard ${o.guard} on ${o.rpc} every ${o.every}s; ${summary}; alerts to ${o.notify.split(":")[0]}`);
  let failing = false;
  for (;;) {
    await new Promise((r) => setTimeout(r, o.every * 1000));
    try { state = await tick(o, state, send); if (failing) console.log("reading again"); failing = false; }
    catch (e) {
      if (!failing) console.error(`read or send failed, retrying: ${e.message}`);
      failing = true;
      try { await send.flush(Date.now()); } catch { /* the push service is down too; kept for the next try */ }
    }
    persist(state);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exit(1); });
