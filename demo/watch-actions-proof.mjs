#!/usr/bin/env node
// The no-server watcher, proven on this repository: GitHub Actions runs .github/workflows/watch-my-guard.yml for the sandbox
// guard. One run; then a runaway order on the sandbox, refused on chain; then the next run, which must send exactly one alert
// for it; then the ntfy topic's own JSON shows what arrived. Every run created after the order is checked, so a scheduled run
// that happens to come first is counted too, and no refusal may be alerted twice.
// Needs gh (logged in; this repository's variable GUARDRAIL_GUARD and secret GUARDRAIL_NOTIFY set) and NTFY_TOPIC, the same
// topic, used here only to fetch what was delivered. The topic is never printed or written to the receipt.
//   NTFY_TOPIC=<topic> node demo/watch-actions-proof.mjs [--sandbox https://guardrail-perps.vercel.app]   -> notes/watch-actions-devnet.txt
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REPO = "vijaygopalbalasa/guardrail";
const WORKFLOW = "watch-my-guard.yml";
const topic = process.env.NTFY_TOPIC;
if (!topic || !/^[A-Za-z0-9_-]{8,64}$/.test(topic)) { console.error("set NTFY_TOPIC to the topic in the GUARDRAIL_NOTIFY secret"); process.exit(2); }
const arg = (name, d) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : d; };
const sandbox = arg("--sandbox", "https://guardrail-perps.vercel.app").replace(/\/+$/, "");
const lines = [];
const log = (s) => { const l = `[${new Date().toISOString()}] ${s}`; lines.push(l); console.log(l); };
let passed = 0;
const failed = [];
const check = (ok, what) => { log(`${ok ? "ok  " : "FAIL"} ${what}`); if (ok) passed++; else failed.push(what); return ok; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const redact = (s) => String(s).split(topic).join("<topic>");

/** Starts the workflow by hand and returns its run once it shows up. */
async function dispatch() {
  const since = Date.now() - 5_000;
  gh("workflow", "run", WORKFLOW, "--repo", REPO, "--ref", "master");
  for (let i = 0; i < 40; i++) {
    await sleep(3_000);
    const runs = JSON.parse(gh("run", "list", "--repo", REPO, "--workflow", WORKFLOW, "--event", "workflow_dispatch", "--limit", "5", "--json", "databaseId,createdAt,url"));
    const r = runs.find((x) => Date.parse(x.createdAt) >= since);
    if (r) return r;
  }
  throw new Error("the dispatched run did not show up");
}
const finish = (id) => { try { gh("run", "watch", String(id), "--repo", REPO, "--exit-status", "--interval", "5"); return true; } catch { return false; } };
/** The watcher's own output lines from a run's log, without timestamps. Matched by what they say: gh sometimes labels every
 *  line of an older run's log "UNKNOWN STEP", so the step name cannot be relied on. */
function watcherLines(id) {
  return gh("run", "view", String(id), "--repo", REPO, "--log").split("\n")
    .map((l) => l.split("\t").slice(2).join("\t").replace(/^\S+Z /, ""))
    .filter((l) => /^(sent |guard [1-9A-HJ-NP-Za-km-z]{32,44} on |the refusal alert)/.test(l));
}
async function ntfySince(unix) {
  const r = await fetch(`https://ntfy.sh/${topic}/json?poll=1&since=${unix}`);
  const text = await r.text();
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.event === "message");
}
async function sandboxApi(action) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${sandbox}/api/sandbox`, action === "status" ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) });
    const body = await r.json();
    if (r.status !== 429) return { status: r.status, body };
    await sleep((body.retryAfterMs ?? 4_000) + 500);
  }
  throw new Error("the sandbox kept answering 429");
}

const t0 = Math.floor(Date.now() / 1000) - 2;
log(`the no-server watcher on ${REPO}: workflow ${WORKFLOW}, sandbox ${sandbox}`);
const st = await sandboxApi("status");
const G = st.body.guard;
log(`sandbox guard ${G.address}: ${G.paused ? "PAUSED" : "trading"}, ${G.refusedTotal} refused on chain so far`);
check(gh("variable", "get", "GUARDRAIL_GUARD", "--repo", REPO).trim() === G.address, "the repository variable GUARDRAIL_GUARD is the sandbox guard");

const a = await dispatch();
log(`run A started by hand: ${a.url}`);
check(finish(a.databaseId), "run A succeeded");
for (const l of watcherLines(a.databaseId)) log(`  run A: ${l}`);

const press = Math.floor(Date.now() / 1000);
const ra = await sandboxApi("runaway");
const v = ra.body.verdict;
check(ra.status === 200 && v && !v.accepted, `the sandbox's runaway order, refused on chain by ${v?.name}: ${v?.text} (https://explorer.solana.com/tx/${ra.body.tx?.signature}?cluster=devnet)`);

const b = await dispatch();
log(`run B started by hand: ${b.url}`);
check(finish(b.databaseId), "run B succeeded");
for (const l of watcherLines(b.databaseId)) log(`  run B: ${l}`);

// Every run created after the order, by hand or on the schedule: together they must alert the refusal exactly once.
await sleep(5_000);
const after = JSON.parse(gh("run", "list", "--repo", REPO, "--workflow", WORKFLOW, "--limit", "20", "--json", "databaseId,createdAt,event,url,status"))
  .filter((r) => Date.parse(r.createdAt) / 1000 >= press && r.status === "completed").reverse();
let refusalAlerts = 0;
for (const r of after) {
  const sent = watcherLines(r.databaseId).filter((l) => l.startsWith("sent refused"));
  refusalAlerts += sent.length;
  log(`run ${r.databaseId} (${r.event}, ${r.createdAt}): ${sent.length} refusal ${sent.length === 1 ? "alert" : "alerts"} ${r.url}`);
}
check(refusalAlerts === 1, `the runs after the order sent exactly one refusal alert between them (${refusalAlerts})`);
/** Public-log facts for one run: did it restore a saved read, and does the topic appear anywhere (it must be masked). */
function logFacts(id) {
  const log = gh("run", "view", String(id), "--repo", REPO, "--log");
  return { restored: /Cache restored from key: (guardrail-watch-\S+)/.exec(log)?.[1] ?? null, topicShown: log.includes(topic), masked: /NOTIFY: \*\*\*/.test(log) };
}
const fa = logFacts(a.databaseId), fb = logFacts(b.databaseId);
check(Boolean(fb.restored?.startsWith(`guardrail-watch-${G.address}-`)), `run B compared with a saved read: its log says "Cache restored from key: ${fb.restored}"`);
check(!fa.topicShown && !fb.topicShown && fa.masked && fb.masked, "neither run's public log shows the topic; the secret appears only as NOTIFY: ***");
const bSent = watcherLines(b.databaseId).filter((l) => l.startsWith("sent refused"));
check(bSent.length === 1 && bSent[0].includes(v.rule), `run B's log sends it: "${bSent[0] ?? "nothing"}"`);

const msgs = await ntfySince(t0);
log(`ntfy topic <topic>, messages since run A started (topic redacted):`);
for (const m of msgs) {
  log(`  ${JSON.stringify({ id: m.id, time: new Date(m.time * 1000).toISOString(), title: m.title, message: redact(m.message), click: m.click, actions: (m.actions ?? []).map((x) => ({ label: x.label, url: x.url })), tags: m.tags })}`);
}
const refusalsDelivered = msgs.filter((m) => m.time >= press && /^Guardrail refused your agent/.test(m.title ?? ""));
check(refusalsDelivered.length === 1, `ntfy delivered exactly one refusal alert after the order (${refusalsDelivered.length})`);
check(refusalsDelivered[0]?.message?.includes(v.text) && refusalsDelivered[0]?.click === `https://guardrail-perps.vercel.app/stop.html?guard=${G.address}`, `its text names the refusal ("${v.text}") and tapping it opens the guard's stop page`);

log(`${passed} checks passed, ${failed.length} failed${failed.length ? `: ${failed.join("; ")}` : ""}`);
const out = fileURLToPath(new URL("../notes/watch-actions-devnet.txt", import.meta.url));
writeFileSync(out, `Guardrail Watch with no server: GitHub Actions (${WORKFLOW}) watching the sandbox guard on devnet (${new Date().toISOString()})\nThe ntfy topic is a repository secret and is redacted here.\n\n${lines.map(redact).join("\n")}\n`);
console.log(`written ${out}`);
process.exit(failed.length ? 1 : 0);
