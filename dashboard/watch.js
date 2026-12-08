// Guardrail product page: the live "try an order" preview against the demo guard on devnet, the stage slider, entrances.
// Rendering uses textContent only. Without script the page reads in full (the first verdict is in the HTML).
import { accountInfo, checkedGuard, checkedVelocityUser, b58encode, PERP0, VELOCITY_PROGRAM_ID } from "./guard-view.js?v=36";
import { parseOrder, preview } from "./preview.js?v=2";

document.documentElement.classList.add("js");
const $ = (id) => document.getElementById(id);
const RPC = "https://api.devnet.solana.com";
const GUARD = "HMwVJCozmVJ2qL992oFnWTKetXNgtSYbbRqyExEMC3qg";
const RULE_NAMES = { G1: "order size", G3: "daily notional", G4: "exposure", G6: "price band", G7: "paused" };

// ---------- live data: the demo guard, its Velocity account and the SOL oracle price ----------
const live = { g: null, pos: null, oracle: null, today: BigInt(Math.floor(Date.now() / 86_400_000)) };
async function loadLive() {
  const g = checkedGuard(await accountInfo(RPC, GUARD));
  const user = checkedVelocityUser(await accountInfo(RPC, g.velocityUser));
  const p = user.positions.find((x) => x.marketIndex === 0) ?? { base: 0n, openBids: 0n, openAsks: 0n };
  const pm = await accountInfo(RPC, PERP0);
  if (!pm || pm.owner !== VELOCITY_PROGRAM_ID) throw new Error("perp market unreadable");
  const o = await accountInfo(RPC, b58encode(pm.data.subarray(312, 344)));
  const v = new DataView(o.data.buffer, o.data.byteOffset, o.data.byteLength);
  const price = v.getBigInt64(8, true), expo = v.getInt32(32, true);
  const shift = expo + 6;
  live.oracle = shift >= 0 ? price * 10n ** BigInt(shift) : price / 10n ** BigInt(-shift);
  live.g = g;
  live.pos = { base: p.base, openBids: p.openBids, openAsks: p.openAsks };
}

// Prices rounded to the half dollar, from the live oracle (examples and the input hint).
const usdNow = () => Number(live.oracle) / 1e6;
const half = (x) => (Math.round(x * 2) / 2).toString();

function show(text) {
  const order = parseOrder(text);
  const verdict = $("verdict"), push = $("push");
  if (!live.g) return;
  const v = preview(live.g, live.today, live.pos, live.oracle, order);
  verdict.textContent = order.help ? `Try "buy 2 SOL at ${half(usdNow())}" or "sell 1 SOL at ${half(usdNow() + 0.5)}".` : v.text;
  verdict.classList.toggle("is-ok", v.accepted);
  verdict.classList.toggle("is-refused", !v.accepted && !order.error);
  push.hidden = v.accepted || !v.rule;
  if (v.rule) $("push-title").textContent = `Guardrail refused your agent (${v.rule} ${RULE_NAMES[v.rule] ?? ""})`.replace(" )", ")");
}

const input = $("order");
input.addEventListener("input", () => show(input.value));
for (const b of document.querySelectorAll(".examples button")) {
  b.addEventListener("click", () => { input.value = b.dataset.order; show(input.value); input.focus(); });
}
loadLive()
  .then(() => {
    const p = usdNow();
    const r = half;
    const ex = [`buy 3 SOL at ${r(p)}`, `buy 2 SOL at ${r(p * 1.04)}`, `buy 4 SOL at ${r(p - 0.5)}`];
    document.querySelectorAll(".examples button").forEach((b, i) => { b.dataset.order = ex[i]; b.textContent = ex[i]; });
    input.value = `buy 16 SOL at ${r(p)}`;
    $("answer-note").textContent = `Checked in your browser against the demo guard's limits on Solana devnet, read live: SOL at $${p.toFixed(2)} on the oracle, ${(Number(live.pos.openBids) / 1e9).toLocaleString("en-US")} SOL of the agent's bids resting. The verdict that counts is the program's, on chain.`;
    show(input.value);
  })
  .catch(() => { $("answer-note").textContent = "Could not reach Solana devnet just now, so the example above is a recorded one. Reload to try again."; });

// ---------- the stage slider ----------
const STAGES = [
  ["The agent asks", "A runaway test agent, scripted to double a losing long and bid lower each step, already has 3.5 SOL of bids resting and asks for 4 SOL more. The owner allowed 6 SOL at risk."],
  ["The chain refuses", "The guard program checks the order inside the same transaction and records a refusal. Velocity never sees it, so nothing can fill."],
  ["Your phone buzzes", "The watcher reads the guard every 10 seconds. The first refusal alerts at once; the rest of the minute arrives as one summary, so a runaway does not flood you."],
  ["One signature stops it", "The alert opens the stop page in the owner's wallet. One signature pauses the agent and cancels the orders it placed. Exits still pass, so it is never trapped."],
];
const stage = $("stage");
const names = [...document.querySelectorAll(".stage-names li")];
function setStage(i) {
  stage.value = String(i);
  $("track-fill").style.setProperty("--fill", `${(i / 3) * 100}%`);
  $("how-label").textContent = STAGES[i][0];
  $("stage-text").textContent = STAGES[i][1];
  document.querySelectorAll(".frag").forEach((f) => f.classList.toggle("is-on", Number(f.dataset.stage) === i));
  names.forEach((n, j) => n.classList.toggle("is-on", j === i));
}
stage.addEventListener("input", () => setStage(Number(stage.value)));
names.forEach((n, j) => n.addEventListener("click", () => setStage(j)));

// ---------- entrances, once per section, staggered ----------
const rise = [];
for (const sec of document.querySelectorAll("main > section")) {
  [...sec.querySelectorAll("h2:not(.sr), p, figure, .try-input, .answer, ul, .examples, .how-slider")].forEach((el, i) => {
    el.setAttribute("data-rise", ""); el.style.transitionDelay = `${Math.min(i, 5) * 75}ms`; rise.push(el);
  });
}
const io = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { e.target.classList.add("is-in"); io.unobserve(e.target); }
}, { rootMargin: "0px 0px -10% 0px" });
rise.forEach((el) => io.observe(el));

// ---------- the name grows heavier as the first screen leaves ----------
const nameEl = $("name");
if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
  const onScroll = () => {
    const t = Math.min(1, window.scrollY / (window.innerHeight * 0.8));
    nameEl.style.transform = `scale(${1 - t * 0.06})`;
  };
  addEventListener("scroll", onScroll, { passive: true });
  onScroll();
}
