// "Try it: no wallet needed": four buttons that ask the sandbox server (/api/sandbox) to send real devnet transactions through
// a shared sandbox guard whose owner and agent keys it holds. Each step shows the transaction, the guard's own words from
// its logs and, for the runaway order, the alert the watcher writes for the owner's phone, whose Pause agent button runs step 3
// here. Rendering uses textContent only.
import { cardActions, nextAfterRefusal, recoveryPlan, stateLine, stepView } from "./sandbox-view.js?v=4";

const API = "/api/sandbox";
const ORDER = ["runaway", "in-limit-order", "pause", "order-while-paused", "resume"];
const $ = (id) => document.getElementById(id);
const steps = new Map([...document.querySelectorAll(".step[data-action]")].map((li) => [li.dataset.action, li]));
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
let busy = false;
// What this visit's own results showed: the ending's summary is shown only when every part of it is true.
const visit = { refusedTooBig: false, accepted: false, pauseCancelled: false, refusedPaused: false, resumed: false };

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const link = (cls, text, href) => { const a = el("a", cls, text); a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer"; return a; };

async function call(action) {
  const t0 = performance.now();
  const init = action === "status"
    ? { cache: "no-store", signal: AbortSignal.timeout(30_000) }
    : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }), signal: AbortSignal.timeout(90_000) };
  try {
    const r = await fetch(API, init);
    let body = null;
    try { body = await r.json(); } catch { /* not JSON: said below */ }
    return { status: r.status, body: body ?? { ok: false, error: `The sandbox server answered HTTP ${r.status} without a readable reply.` }, ms: performance.now() - t0 };
  } catch (e) {
    return { status: 0, body: { ok: false, error: e?.name === "TimeoutError" ? "The sandbox server did not answer in time." : "Could not reach the sandbox server." }, ms: performance.now() - t0 };
  }
}

// Tone classes are toggled, never assigned: the page's entrance animation keeps its own class (is-in) on the same element.
function setTone(tone) {
  const p = $("live-state");
  for (const t of ["trading", "paused", "down"]) p.classList.toggle(`is-${t}`, t === tone);
}
function showState(g, autoResumed) {
  const s = stateLine(g, autoResumed);
  $("live-state").textContent = s.text;
  setTone(s.tone);
}
const down = (on) => { $("live-down").hidden = !on; };
const setNext = (action) => { for (const [a, li] of steps) li.classList.toggle("is-next", a === action); };
function setBusy(on, action) {
  busy = on;
  for (const [a, li] of steps) {
    li.querySelector(".step-btn").disabled = on;
    li.setAttribute("aria-busy", String(on && a === action));
  }
  for (const b of document.querySelectorAll("#live .push-act")) b.disabled = on;
}

/** The alert as the owner's phone shows it. Its own action is a real button here: it runs that step (step 3, Pause agent). */
function phoneCard(alert) {
  const card = el("div", "push push-live");
  card.append(el("span", "push-app", "ntfy"), el("span", "push-title", alert.title), el("span", "push-text", alert.text));
  const acts = el("span", "push-actions");
  for (const a of cardActions(alert)) {
    if (a.kind === "step") {
      const b = el("button", "push-act", a.label);
      b.type = "button";
      b.disabled = busy;
      b.addEventListener("click", () => press(a.step, steps.get(a.step), b));
      acts.append(b);
    } else acts.append(el("span", "push-note", a.text));
  }
  card.append(acts);
  return card;
}

function render(li, v, ms) {
  const kids = [el("p", `out-verdict is-${v.tone}`, v.verdict)];
  for (const n of v.notes) kids.push(el("p", "out-note", n));
  if (v.words.length) {
    kids.push(el("p", "out-label", "The guard's own words, from the transaction's logs"));
    const w = el("p", "out-words");
    w.append(el("code", "", v.words.join("\n")));
    kids.push(w);
  }
  if (v.velocityWords?.length) {
    kids.push(el("p", "out-label", "Velocity's own words, from the same logs"));
    const w = el("p", "out-words");
    w.append(el("code", "", v.velocityWords.join("\n")));
    kids.push(w);
  }
  if (v.link) {
    const p = el("p", "out-tx");
    p.append(link("out-link", v.link.text, v.link.href));
    if (v.meta) p.append(el("span", "out-meta", `${v.meta}, answered in ${(ms / 1000).toFixed(1)} s`));
    kids.push(p);
  }
  if (v.alert) {
    kids.push(el("p", "out-label", "The alert your phone would get"), phoneCard(v.alert));
    const note = el("p", "out-note", "Written by the watcher's own code from the guard account before and after this order.");
    const act = cardActions(v.alert).find((a) => a.kind === "step");
    const stop = v.alert.buttons[0]?.url;
    if (act && stop && act.step === "pause") note.append(" On the owner's phone, Pause agent opens ", link("", "this guard's stop page", stop), ". Step 3 below signs the same pause; send step 2's order first so the pause has an order to cancel.");
    else if (act && stop) note.append(` On the owner's phone, ${act.label} opens `, link("", "this guard's stop page", stop), `. Step ${act.n} below signs the same.`);
    kids.push(note);
  }
  if (v.alertTitles?.length) kids.push(el("p", "out-note", `Phone alert: ${v.alertTitles.join("; ")}.`));
  li.querySelector(".step-out").replaceChildren(...kids);
}

/** Runs one step. `from`: the phone card's button when it was pressed there (the step then scrolls into view). */
async function press(action, li, from = null) {
  if (busy) return;
  setBusy(true, action);
  const btn = li.querySelector(".step-btn");
  const label = btn.textContent, fromLabel = from?.textContent;
  const out = li.querySelector(".step-out");
  btn.textContent = "Sending to devnet...";
  if (from) {
    from.textContent = "Sending...";
    li.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
  }
  out.replaceChildren(el("p", "out-wait", "Signing and sending on Solana devnet, then reading the guard's logs back. Usually 2 to 5 seconds."));
  let res = await sendOnce(action, out);
  let v = null;
  if (res.status === 0) {
    // No answer came back: the press may or may not have reached the sandbox. Read the guard on devnet before saying
    // anything, and send again only what did not happen.
    out.replaceChildren(el("p", "out-wait", "No answer came back. Reading the guard on devnet to see whether it happened..."));
    const st = await call("status");
    const plan = recoveryPlan(action, st.status, st.body);
    if (plan.kind === "done") { v = plan.view; res = { status: 200, body: st.body, ms: st.ms }; }
    else if (plan.kind === "retry") {
      out.replaceChildren(el("p", "out-wait", "It did not happen, so the page sends it once more..."));
      res = await sendOnce(action, out);
    }
  }
  btn.textContent = label;
  if (from) from.textContent = fromLabel;
  v ??= stepView(action, res.status, res.body);
  render(li, v, res.ms);
  if (res.body?.guard) showState(res.body.guard, res.body.autoResumed);
  down(v.down);
  if (res.body?.ok) {
    li.classList.add("is-done");
    note(action, res.body);
    const next = action === "resume" ? null : ORDER[ORDER.indexOf(action) + 1];
    setNext(next);
    if (next) out.append(nextButton(next));
    else showEnding();
  } else if (res.status === 409) setNext(nextAfterRefusal(action));
  setBusy(false);
}

/** Records what a successful reply showed, for the ending's summary. */
function note(action, body) {
  if (action === "runaway") visit.refusedTooBig = body.verdict?.rule === "G1";
  if (action === "in-limit-order") visit.accepted = Boolean(body.verdict?.accepted && body.resting);
  if (action === "pause") visit.pauseCancelled = (body.cancelled?.length ?? 0) > 0;
  if (action === "order-while-paused") visit.refusedPaused = body.verdict?.rule === "G7";
  if (action === "resume") visit.resumed = true;
}

/** "Next: 2. Send an order inside the limits": scrolls the next step to the top and focuses its button. */
function nextButton(action) {
  const li = steps.get(action);
  const b = el("button", "next-btn", `Next: ${li.querySelector(".step-n").textContent}. ${li.querySelector(".step-btn").textContent}`);
  b.type = "button";
  b.addEventListener("click", () => {
    li.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
    li.querySelector(".step-btn").focus({ preventScroll: true });
  });
  return b;
}

/** The ending, only when all five steps are done in this visit and its summary is true for what they showed. */
function showEnding() {
  const all = [...steps.values()].every((li) => li.classList.contains("is-done"));
  $("live-end").hidden = !(all && Object.values(visit).every(Boolean));
}

/** One press sent, waiting out the 4 s limit once if the sandbox asks. */
async function sendOnce(action, out) {
  let res = await call(action);
  if (res.status === 429) {
    const wait = Math.min(Number(res.body.retryAfterMs) || 4_000, 6_000);
    out.replaceChildren(el("p", "out-wait", `One action every 4 seconds for everyone; sending in ${Math.ceil(wait / 1000)} s.`));
    await new Promise((r) => setTimeout(r, wait + 300));
    res = await call(action);
  }
  return res;
}

async function refresh() {
  const res = await call("status");
  if (res.body?.ok) { showState(res.body.guard, res.body.autoResumed); down(false); return; }
  $("live-state").textContent = `Could not read the sandbox guard just now: ${res.body?.error ?? "no answer"}`;
  setTone("down");
  down(true);
}

for (const [action, li] of steps) {
  const b = li.querySelector(".step-btn");
  b.addEventListener("click", () => press(action, li));
  b.disabled = false;
}
setNext("runaway");
refresh();
// Another visitor may pause or resume the shared guard: read it again now and then while the page is open.
setInterval(() => { if (!busy && document.visibilityState === "visible") refresh(); }, 45_000);
