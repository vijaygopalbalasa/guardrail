// Guardrail Watch, pure core: compare two reads of the same Guard account and say what the owner should hear about.
// No network, no keys. The runner (watch.mjs) reads the account and delivers the alerts.
import { RULES } from "../dashboard/guard-view.js";
import { measure } from "../dashboard/render.js";

const num = (x) => Number(x);
const sol = (b) => (num(b) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 });
const usd = (b) => (num(b) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
const RULE_BY_KEY = { G1: 1, G2: 2, G3: 3, G4: 4, G5: 5, G6: 6, G7: 7, G10: 10 };
export const NEAR_CAP = 0.8;

/** The page where the owner signs pause or resume. It carries only the guard address. */
export function pauseLink({ base, guard }) {
  const u = new URL("/stop.html", base);
  u.searchParams.set("guard", guard);
  return u.toString();
}

const actionFor = (paused, ctx) => ({ label: paused ? "Resume agent" : "Pause agent", url: pauseLink(ctx) });

function limitChanges(a, b) {
  const out = [];
  const add = (name, x, y, f) => { if (x !== y) out.push(`${name} ${f(x)} -> ${f(y)}`); };
  add("max order", a.maxOrderBase, b.maxOrderBase, (v) => `${sol(v)} SOL`);
  add("daily notional cap", a.dailyNotionalCap, b.dailyNotionalCap, (v) => usd(v));
  add("max leverage", a.maxLeverageBps, b.maxLeverageBps, (v) => `${(num(v) / 1e4).toFixed(2)}x`);
  add("price band", a.priceBandBps, b.priceBandBps, (v) => `${(num(v) / 100).toFixed(2)}%`);
  add("order types", a.allowedOrderTypes, b.allowedOrderTypes, (v) => String(v));
  add("order lifetime", a.maxOrderLifetimeSecs, b.maxOrderLifetimeSecs, (v) => `${num(v)} s`);
  add("oracle freshness", a.maxOracleStalenessSlots, b.maxOracleStalenessSlots, (v) => `${num(v)} slots`);
  const m = (l) => JSON.stringify(l.markets.map((x) => [num(x.marketIndex), String(x.maxExposureBase)]));
  if (m(a) !== m(b)) out.push(`markets/exposure ${b.markets.map((x) => `market ${num(x.marketIndex)} ${sol(x.maxExposureBase)} SOL`).join(", ") || "none"}`);
  return out;
}

/**
 * Alerts for the owner, from the previous read `prev` to the new read `next` (decoded with decodeGuard).
 * ctx = { guard: <guard address>, base: <site origin that serves stop.html> }.
 * Each alert: { kind, text, rule?, count?, action?: { label, url } }.
 */
export function diffGuard(prev, next, ctx) {
  if (!prev || !next) return [];
  const keys = Object.keys(RULE_BY_KEY);
  const went = (k) => num(next.refused[k] ?? 0n) - num(prev.refused[k] ?? 0n);
  // A counter can only grow on one account. If one shrank, the account was replaced: say so and nothing else.
  if (keys.some((k) => went(k) < 0) || num(next.acceptedCount) < num(prev.acceptedCount)) {
    return [{ kind: "reset", text: "The guard's counters went down: the account was closed and recreated, or this is a different guard. Check it before trusting the agent." }];
  }
  const out = [];
  for (const k of keys) {
    const n = went(k);
    if (n <= 0) continue;
    const rule = RULE_BY_KEY[k];
    const lr = next.lastRefusal;
    const detail = lr && num(lr.rule) === rule ? measure(rule, lr.value, lr.cap, num(lr.reason)) : "";
    const what = RULES[rule] ?? k;
    out.push({
      kind: "refused", rule: k, count: n, rules: { [k]: { count: n, detail } },
      text: `Refused ${n === 1 ? "an order" : `${n} orders`} by ${what}${detail ? `: ${detail}` : ""}. Nothing reached Velocity.`,
      action: actionFor(next.paused, ctx),
    });
  }
  if (prev.paused !== next.paused) {
    out.push(next.paused
      ? { kind: "paused", text: "The agent is paused: new orders are refused on chain. Exits and cancels still pass.", action: actionFor(true, ctx) }
      : { kind: "resumed", text: "The agent is trading again under your limits.", action: actionFor(false, ctx) });
  }
  if (prev.agent !== next.agent) out.push({ kind: "agent-changed", text: `The agent key changed to ${next.agent}.`, action: actionFor(next.paused, ctx) });
  const lc = limitChanges(prev.limits, next.limits);
  if (prev.dailyLoss && next.dailyLoss && prev.dailyLoss.max !== next.dailyLoss.max) lc.push(`daily loss cap ${usd(prev.dailyLoss.max)} -> ${usd(next.dailyLoss.max)}`);
  if (lc.length) out.push({ kind: "limits-changed", text: `Limits changed: ${lc.join("; ")}.`, action: actionFor(next.paused, ctx) });
  const cap = num(next.limits.dailyNotionalCap);
  if (cap > 0) {
    const at = num(next.dayNotional) / cap;
    const before = prev.day === next.day ? num(prev.dayNotional) / cap : 0;
    if (at >= NEAR_CAP && before < NEAR_CAP && prev.day <= next.day) {
      out.push({ kind: "near-cap", text: `${usd(next.dayNotional)} of the ${usd(cap)} daily notional cap used today (${Math.round(at * 100)}%).`, action: actionFor(next.paused, ctx) });
    }
  }
  return out;
}

/**
 * The alert for a read with nothing saved to compare it with (a first run, or a saved read that was lost). The watcher cannot
 * know which refusals were already reported, so it says so and gives the guard's own on-chain counters instead of guessing.
 */
export function baselineAlert(g, ctx) {
  const rows = Object.entries(g.refused ?? {}).filter(([, n]) => num(n) > 0)
    .sort((a, b) => num(b[1]) - num(a[1]) || (RULE_BY_KEY[a[0]] ?? 99) - (RULE_BY_KEY[b[0]] ?? 99));
  const total = rows.reduce((s, [, n]) => s + num(n), 0);
  const accepted = num(g.acceptedCount ?? 0);
  const rule = num(g.lastRefusal?.rule ?? 0);
  const detail = rule ? measure(rule, g.lastRefusal.value, g.lastRefusal.cap, num(g.lastRefusal.reason)) : "";
  const last = rule ? `; the last: ${RULES[rule] ?? `rule ${rule}`}${detail ? `, ${detail}` : ""}` : "";
  const refused = total ? `${total} refused (${rows.map(([k, n]) => `${RULES[RULE_BY_KEY[k]] ?? k} x${num(n)}`).join(", ")})${last}` : "none refused";
  return {
    kind: "baseline",
    text: `No earlier read of this guard to compare with (a first run, or the saved read was lost), so refusals before this read may not have been alerted. On chain now: the agent is ${g.paused ? "paused" : "trading"}; ${accepted} ${accepted === 1 ? "order" : "orders"} accepted, ${refused}.`,
    action: actionFor(g.paused, ctx),
  };
}

/** One line for several rules: "Refused 5 orders: G6 price band x3 (last: ...), G1 order size x2. Nothing reached Velocity." */
export function refusalText(rules) {
  const rows = Object.entries(rules).sort((a, b) => b[1].count - a[1].count || RULE_BY_KEY[a[0]] - RULE_BY_KEY[b[0]]);
  const total = rows.reduce((n, [, r]) => n + r.count, 0);
  const parts = rows.map(([k, r]) => `${RULES[RULE_BY_KEY[k]] ?? k} x${r.count}${r.detail ? ` (last: ${r.detail})` : ""}`);
  return `Refused ${total} orders: ${parts.join(", ")}. Nothing reached Velocity.`;
}

/** Sums the refused alerts of one read (or of a waiting window) into one alert; other alerts pass through in order. */
export function mergeRefusals(alerts) {
  const refused = alerts.filter((a) => a.kind === "refused");
  if (refused.length <= 1) return alerts;
  const rules = {};
  for (const a of refused) for (const [k, r] of Object.entries(a.rules ?? { [a.rule]: { count: a.count, detail: "" } })) {
    const cur = rules[k] ?? { count: 0, detail: "" };
    rules[k] = { count: cur.count + r.count, detail: r.detail || cur.detail };
  }
  const count = Object.values(rules).reduce((n, r) => n + r.count, 0);
  const last = refused[refused.length - 1];
  const merged = { kind: "refused", rule: Object.keys(rules).join("+"), count, rules, text: refusalText(rules), action: last.action };
  const out = [];
  let placed = false;
  for (const a of alerts) {
    if (a.kind !== "refused") out.push(a);
    else if (!placed) { out.push(merged); placed = true; }
  }
  return out;
}
