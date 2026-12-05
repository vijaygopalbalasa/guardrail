// The no-wallet sandbox: one shared guard on Solana devnet whose owner and agent keys this server holds, so a visitor can
// press four buttons and see real transactions. A runaway order is refused on chain, the alert is written by the watcher's
// own code, the owner pauses (the stop page's instructions), the next order is refused as paused, the owner resumes.
//
//   GET  ?action=status           the guard's live state; read-only, it never sends a transaction
//   POST {"action": "runaway" | "in-limit-order" | "pause" | "order-while-paused" | "resume"}
//   (the next runaway, in-limit or paused order after the guard has been paused 3 minutes resumes it first)
//
// Every claim in a reply is read back from the confirmed transaction's logs or from the guard account after it.
// Writes: one at a time, and 4 seconds after the previous one finished, in this instance and per IP (in memory, per instance).
import { RULES, REASONS } from "../dashboard/guard-view.js";
import { measure } from "../dashboard/render.js";
import { cancelOrdersByIdsIx, setPausedIx } from "../dashboard/setup-tx.js";
import { agentOrderIds } from "../dashboard/stop-logic.js";
import { diffGuard, mergeRefusals } from "../watch/alerts.mjs";
import { phoneView } from "../watch/watch.mjs";
import { ChainError, DEVNET_GENESIS, devnetChain, guardWords, orderVerdict, pausedSaid, rpcClient, velocityWords } from "./chain.mjs";
import { agentCancelIx, computeUnitLimitIx, parseSecret, placeOrderIx, signerFromSecret } from "./tx.mjs";

export const WRITE_GAP_MS = 4_000;
export const AUTO_RESUME_AFTER_MS = 180_000;
export const WRITES = ["runaway", "in-limit-order", "pause", "order-while-paused", "resume"];
export const ACTIONS = ["status", ...WRITES];
const STATUS_CACHE_MS = 1_500;
// A write holds the instance's lock at most this long, so an invocation cut off by the platform cannot block writes forever.
const LOCK_MS = 75_000;
const MIN_FEE_LAMPORTS = 1_000_000; // 0.001 SOL: two hundred fees
const BASE = 1_000_000_000n;
const explorerTx = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const explorerAddress = (a) => `https://explorer.solana.com/address/${a}?cluster=devnet`;
const sol = (b) => Number(b) / 1e9;
const usd = (q) => Number(q) / 1e6;
const cents = (p) => (p / 10_000n) * 10_000n;

export class HttpError extends Error {
  constructor(status, message, extra = {}, headers = {}) { super(message); this.status = status; this.extra = extra; this.headers = headers; }
}

function reply(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers } });
}

/** The visitor's address as Vercel's edge reports it (Vercel sets these headers itself). */
export function clientIp(headers) {
  return headers.get("x-real-ip")?.trim() || (headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
}

/** { action } from the request, or an HttpError: GET reads the status; POST takes {"action": ...} and nothing else. */
export async function parseRequest(request) {
  if (request.method === "GET") {
    const action = new URL(request.url).searchParams.get("action") ?? "status";
    if (action !== "status") throw new HttpError(405, "Actions that send a transaction need a POST.", {}, { allow: "POST" });
    return { action };
  }
  if (request.method !== "POST") throw new HttpError(405, "Use GET for the status or POST for an action.", {}, { allow: "GET, POST" });
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) throw new HttpError(415, 'Send JSON, for example {"action": "runaway"}.');
  if (Number(request.headers.get("content-length") ?? 0) > 1024) throw new HttpError(413, "The request is too large.");
  const text = await request.text();
  if (text.length > 1024) throw new HttpError(413, "The request is too large.");
  let body;
  try { body = JSON.parse(text); } catch { throw new HttpError(400, "The request is not valid JSON."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, 'Send an object, for example {"action": "runaway"}.');
  if (Object.keys(body).some((k) => k !== "action")) throw new HttpError(400, 'Only "action" is read; remove the other fields.');
  if (typeof body.action !== "string" || !ACTIONS.includes(body.action)) throw new HttpError(400, `Unknown action. Use one of: ${ACTIONS.join(", ")}.`);
  return { action: body.action };
}

/**
 * The sandbox for one owner and one agent key. Options: ownerSecret and agentSecret (base64 or a JSON array of 64 bytes),
 * rpcUrl, site (where the alerts' stop page lives), and for tests fetchImpl, now and sleep.
 * Returns { handle(request) -> Response }.
 */
export function createSandbox({ ownerSecret, agentSecret, rpcUrl = "https://api.devnet.solana.com", site = "https://guardrail-perps.vercel.app", fetchImpl = fetch, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const rpc = rpcClient(rpcUrl, { fetchImpl, sleep });
  const chain = devnetChain({ rpc, sleep });
  const limiter = { busyUntil: 0, lastWriteAt: -Infinity, byIp: new Map() };
  const busy = () => now() < limiter.busyUntil;
  let keys = null;
  let onDevnet = false;
  let statusCache = null;

  function signers() {
    if (keys) return keys;
    const o = parseSecret(ownerSecret), g = parseSecret(agentSecret);
    if (!o || !g) throw new HttpError(503, "The sandbox is not set up on this server (its keys are missing).");
    try { keys = { owner: signerFromSecret(o), agent: signerFromSecret(g) }; } catch { throw new HttpError(503, "The sandbox keys on this server are not valid."); }
    return keys;
  }

  async function devnetOnly() {
    if (onDevnet) return;
    if ((await rpc("getGenesisHash", [])) !== DEVNET_GENESIS) throw new HttpError(503, "This sandbox only runs on Solana devnet, and the server's RPC is not devnet.");
    onDevnet = true;
  }

  function admit(ip) {
    const t = now();
    if (busy()) return { wait: WRITE_GAP_MS, why: "another action is still on its way to devnet" };
    const mine = (limiter.byIp.get(ip) ?? -Infinity) + WRITE_GAP_MS - t;
    if (mine > 0) return { wait: mine, why: "you pressed a moment ago" };
    const any = limiter.lastWriteAt + WRITE_GAP_MS - t;
    if (any > 0) return { wait: any, why: "another visitor pressed a moment ago" };
    return null;
  }
  function reserve(ip) {
    const t = now();
    limiter.busyUntil = t + LOCK_MS;
    limiter.lastWriteAt = t;
    limiter.byIp.set(ip, t);
    if (limiter.byIp.size > 500) for (const [k, v] of limiter.byIp) if (t - v > WRITE_GAP_MS) limiter.byIp.delete(k);
  }

  const load = (k, minContextSlot) => chain.load(k.owner.publicKey, k.agent.publicKey, minContextSlot);
  function needFees(ctx, who) {
    if (ctx.balances[who] < MIN_FEE_LAMPORTS) throw new HttpError(503, `The sandbox's ${who} key is out of devnet SOL for fees, so nothing was sent.`);
  }

  /**
   * Read-only: when the guard was paused and when the next action may resume it. Only a found pause with a time counts;
   * a missing one may simply not be indexed yet, so nobody can say, and nothing will resume it on its own.
   */
  async function pauseInfo(k, ctx) {
    if (!ctx.guard.paused) return null;
    let last;
    try { last = await chain.lastPause(k.owner.publicKey, ctx.a.guard); } catch { return { pausedAt: null }; }
    if (!last || !last.paused) return { pausedAt: null };
    if (!last.at) return { pausedAt: null, signature: last.signature };
    const left = AUTO_RESUME_AFTER_MS - (now() - last.at);
    return { pausedAt: last.at, signature: last.signature, resumesInSeconds: Math.max(0, Math.ceil(left / 1000)), resumesOnNextAction: left <= 0 };
  }

  /** Inside a write (the lock is held): if the guard has been paused over 3 minutes, resume it first. */
  async function autoResume(k, ctx) {
    const info = await pauseInfo(k, ctx);
    if (!info?.resumesOnNextAction || ctx.balances.owner < MIN_FEE_LAMPORTS) return info;
    const r = await chain.send([setPausedIx(k.owner.publicKey, ctx.a.guard, false)], k.owner);
    onLanded(r, () => pausedSaid(r.logs, false));
    return { resumed: true, pausedForSeconds: Math.round((now() - info.pausedAt) / 1000), pausedSince: new Date(info.pausedAt).toISOString(), tx: txView(r), words: guardWords(r.logs), slot: r.slot };
  }

  /** Runs a check on a landed transaction; an error from it carries the signature, so the reply links the transaction. */
  function onLanded(r, check) {
    try { return check(); } catch (e) { if (e instanceof ChainError && !e.signature) e.signature = r.signature; throw e; }
  }

  function txView(r) { return { signature: r.signature, explorer: explorerTx(r.signature), slot: r.slot, blockTime: r.blockTime }; }

  function guardView(ctx, pause = null) {
    const g = ctx.guard, l = g.limits;
    const refusedByRule = Object.fromEntries(Object.entries(g.refused).map(([key, v]) => [key, Number(v)]));
    const lr = g.lastRefusal, rule = Number(lr.rule);
    return {
      address: ctx.a.guard, explorer: explorerAddress(ctx.a.guard), owner: g.owner, agent: g.agent,
      paused: g.paused,
      pausedSince: g.paused && pause?.pausedAt ? new Date(pause.pausedAt).toISOString() : null,
      resumesInSeconds: g.paused && pause?.resumesInSeconds !== undefined ? pause.resumesInSeconds : null,
      resumesOnNextAction: g.paused ? pause?.resumesOnNextAction === true : false,
      // The owner's pause transaction, so a page that lost an answer can still link it.
      pausedBy: g.paused && pause?.signature ? { signature: pause.signature, explorer: explorerTx(pause.signature) } : null,
      refusedTotal: Object.values(refusedByRule).reduce((x, y) => x + y, 0), refusedByRule, acceptedCount: Number(g.acceptedCount),
      lastRefusal: rule ? { rule: `G${rule}`, name: RULES[rule] ?? `rule ${rule}`, text: measure(rule, lr.value, lr.cap, Number(lr.reason)) || REASONS[Number(lr.reason)] || "" } : null,
      limits: { orderSol: sol(l.maxOrderBase), exposureSol: sol(l.markets.find((m) => Number(m.marketIndex) === 0)?.maxExposureBase ?? 0n), dailyNotional: usd(l.dailyNotionalCap), bandPct: l.priceBandBps / 100, leverageX: l.maxLeverageBps / 10_000 },
      agentOpenOrders: agentOrderIds(g, ctx.user).length,
      oracleUsd: usd(ctx.oracle),
      feesLeftSol: { owner: ctx.balances.owner / 1e9, agent: ctx.balances.agent / 1e9 },
    };
  }

  function verdictView(e) {
    const rule = Number(e.rule);
    return {
      accepted: e.accepted, rule: rule ? `G${rule}` : null, name: RULES[rule] ?? `rule ${rule}`,
      value: e.value.toString(), cap: e.cap.toString(), reason: e.reason ? REASONS[e.reason] ?? String(e.reason) : null,
      text: e.accepted ? "" : measure(rule, e.value, e.cap, Number(e.reason)),
    };
  }

  /** The alerts the watcher would send for the change between two reads, exactly as the phone shows them. */
  function alertsView(prev, next, guard) {
    return mergeRefusals(diffGuard(prev, next, { guard, base: site })).map((a) => ({ kind: a.kind, rule: a.rule ?? null, ...phoneView(a) }));
  }

  /** An order the guard accepted where the sandbox expected a refusal (another visitor resumed in between): cancel it now. */
  async function cancelAccepted(k, before, after) {
    const fresh = agentOrderIds(after.guard, after.user).filter((id) => !before.guard.placedOrderIds.includes(id));
    if (!fresh.length) return null;
    const r = await chain.send([computeUnitLimitIx(800_000 - Math.floor(Math.random() * 1000)), ...fresh.map((id) => agentCancelIx(k.agent.publicKey, after.a, id, after.remaining))], k.agent);
    return { cancelled: fresh, tx: txView(r), words: guardWords(r.logs) };
  }

  /** The agent sends one order through the guard; the verdict comes from the confirmed transaction's logs. */
  async function agentOrder(k, ctx, order) {
    needFees(ctx, "agent");
    const r = await chain.send([computeUnitLimitIx(800_000 - Math.floor(Math.random() * 1000)), placeOrderIx(k.agent.publicKey, ctx.a, order, ctx.remaining)], k.agent);
    const e = onLanded(r, () => orderVerdict(r.logs, ctx.a.guard));
    const after = await load(k, r.slot);
    const cleanup = e.accepted ? await cancelAccepted(k, ctx, after) : null;
    return { r, e, after, cleanup };
  }

  const orderView = (o) => ({ side: o.side, sizeSol: sol(o.size), priceUsd: usd(o.price) });
  /** An order inside every limit: 0.1 SOL (or the per-order limit, if smaller) bid 0.5% under the oracle, inside the band. */
  const smallOrder = (ctx) => ({ side: "long", size: ctx.guard.limits.maxOrderBase < BASE / 10n ? ctx.guard.limits.maxOrderBase : BASE / 10n, orderType: "limit", price: cents((ctx.oracle * 995n) / 1000n), reduceOnly: false });
  const maxTs = () => BigInt(Math.floor(now() / 1000) + 600);

  const run = {
    async runaway(k) {
      let ctx = await load(k);
      const resumed = await autoResume(k, ctx);
      if (resumed?.resumed) ctx = await load(k, resumed.slot);
      // Twice the per-order limit, priced at the oracle: only the size breaks a limit (G7 answers first if the guard is paused).
      const order = { side: "long", size: ctx.guard.limits.maxOrderBase * 2n, orderType: "limit", price: cents(ctx.oracle), reduceOnly: false, maxTs: maxTs() };
      const { r, e, after, cleanup } = await agentOrder(k, ctx, order);
      return { action: "runaway", order: orderView(order), tx: txView(r), verdict: verdictView(e), words: guardWords(r.logs), alerts: alertsView(ctx.guard, after.guard, ctx.a.guard), guard: guardView(after, resumed?.resumed ? null : resumed), autoResumed: resumed?.resumed ? resumed : undefined, cleanup: cleanup ?? undefined };
    },

    // The agent's order inside every limit: accepted, sent on to Velocity, and resting there (devnet has no one to fill it).
    // At most one rests at a time: any earlier agent order is cancelled through the guard in the same transaction.
    async "in-limit-order"(k) {
      let ctx = await load(k);
      const resumed = await autoResume(k, ctx);
      if (resumed?.resumed) ctx = await load(k, resumed.slot);
      if (ctx.guard.paused) {
        throw new HttpError(409, "The agent is paused right now, so an order inside the limits would be refused as paused (step 4 shows that). Press Resume first.", { guard: guardView(ctx, resumed) });
      }
      needFees(ctx, "agent");
      const order = smallOrder(ctx);
      const earlier = agentOrderIds(ctx.guard, ctx.user).slice(0, 3);
      const r = await chain.send([
        computeUnitLimitIx(800_000 - Math.floor(Math.random() * 1000)),
        ...earlier.map((id) => agentCancelIx(k.agent.publicKey, ctx.a, id, ctx.remaining)),
        placeOrderIx(k.agent.publicKey, ctx.a, order, ctx.remaining),
      ], k.agent);
      const e = onLanded(r, () => orderVerdict(r.logs, ctx.a.guard));
      const after = await load(k, r.slot);
      const open = agentOrderIds(after.guard, after.user);
      const rest = after.user.orders.find((o) => open.includes(o.orderId) && !earlier.includes(o.orderId) && !ctx.guard.placedOrderIds.includes(o.orderId));
      return {
        action: "in-limit-order", order: orderView(order), tx: txView(r), verdict: verdictView(e), words: guardWords(r.logs), velocityWords: velocityWords(r.logs),
        resting: e.accepted && rest ? { id: rest.orderId, sizeSol: sol(rest.size - rest.filled), priceUsd: usd(rest.price) } : null,
        replaced: earlier.filter((id) => !open.includes(id)),
        alerts: alertsView(ctx.guard, after.guard, ctx.a.guard), guard: guardView(after), autoResumed: resumed?.resumed ? resumed : undefined,
      };
    },

    async pause(k) {
      const ctx = await load(k);
      // The stop page's transaction: set_paused(true), plus Velocity's cancel_orders_by_ids for the orders the agent placed.
      const ids = agentOrderIds(ctx.guard, ctx.user);
      if (ctx.guard.paused && !ids.length) {
        throw new HttpError(409, "The agent is already paused and has no orders open to cancel, so nothing was sent.", { guard: guardView(ctx, await pauseInfo(k, ctx)) });
      }
      needFees(ctx, "owner");
      const pauseIx = setPausedIx(k.owner.publicKey, ctx.a.guard, true);
      let r, cancelled = ids, note = null;
      try {
        r = await chain.send(ids.length ? [pauseIx, cancelOrdersByIdsIx(k.owner.publicKey, ctx.a, ids, ctx.remaining)] : [pauseIx], k.owner);
      } catch (e) {
        // Like the stop page, a stop never fails open: if pause plus cancel failed, pause on its own at once.
        if (!ids.length || !(e instanceof ChainError) || e.unreachable) throw e;
        r = await chain.send([pauseIx], k.owner);
        cancelled = [];
        note = "The cancel part failed, so the guard was paused on its own; the agent's open orders are still listed.";
      }
      onLanded(r, () => pausedSaid(r.logs, true));
      const after = await load(k, r.slot);
      // A cancel is claimed only for an order that Velocity no longer lists, read after the transaction.
      const open = new Set(after.user.orders.map((o) => o.orderId));
      const stillOpen = ids.filter((id) => open.has(id));
      cancelled = cancelled.filter((id) => !open.has(id));
      return { action: "pause", tx: txView(r), words: guardWords(r.logs), velocityWords: velocityWords(r.logs), cancelled, stillOpen, note, alerts: alertsView(ctx.guard, after.guard, ctx.a.guard), guard: guardView(after, { pausedAt: (r.blockTime ?? Math.floor(now() / 1000)) * 1000, signature: r.signature, resumesInSeconds: AUTO_RESUME_AFTER_MS / 1000, resumesOnNextAction: false }) };
    },

    async "order-while-paused"(k) {
      let ctx = await load(k);
      const resumed = await autoResume(k, ctx);
      if (resumed?.resumed) ctx = await load(k, resumed.slot);
      if (!ctx.guard.paused) {
        throw new HttpError(409, resumed?.resumed
          ? "The agent had been paused for over 3 minutes, so the sandbox resumed it first. Press Pause, then send this order again."
          : "The agent is trading right now, so this in-limit order would go through. Press Pause first.", { guard: guardView(ctx), autoResumed: resumed?.resumed ? resumed : undefined });
      }
      const order = { ...smallOrder(ctx), maxTs: maxTs() };
      const { r, e, after, cleanup } = await agentOrder(k, ctx, order);
      return { action: "order-while-paused", order: orderView(order), tx: txView(r), verdict: verdictView(e), words: guardWords(r.logs), alerts: alertsView(ctx.guard, after.guard, ctx.a.guard), guard: guardView(after, resumed), cleanup: cleanup ?? undefined };
    },

    async resume(k) {
      const ctx = await load(k);
      if (!ctx.guard.paused) throw new HttpError(409, "The agent is already trading, so there is nothing to resume and nothing was sent.", { guard: guardView(ctx) });
      needFees(ctx, "owner");
      const r = await chain.send([setPausedIx(k.owner.publicKey, ctx.a.guard, false)], k.owner);
      onLanded(r, () => pausedSaid(r.logs, false));
      const after = await load(k, r.slot);
      return { action: "resume", tx: txView(r), words: guardWords(r.logs), alerts: alertsView(ctx.guard, after.guard, ctx.a.guard), guard: guardView(after) };
    },
  };

  async function status() {
    const k = signers();
    await devnetOnly();
    if (statusCache && now() - statusCache.at < STATUS_CACHE_MS) return statusCache.body;
    const ctx = await load(k);
    // Read-only: a GET never sends a transaction. A guard paused over 3 minutes is resumed by the next action instead.
    const body = { ok: true, action: "status", network: "devnet", guard: guardView(ctx, await pauseInfo(k, ctx)) };
    statusCache = { at: now(), body };
    return body;
  }

  async function write(action, ip) {
    const k = signers();
    await devnetOnly();
    const block = admit(ip);
    if (block) {
      const s = Math.ceil(block.wait / 1000);
      throw new HttpError(429, `One action every 4 seconds: ${block.why}. Try again in ${s} s.`, { retryAfterMs: Math.ceil(block.wait) }, { "retry-after": String(s) });
    }
    reserve(ip);
    // The 4 seconds count from when this write finishes, so a press right after a slow answer still waits.
    try { return { ok: true, ...(await run[action](k)) }; }
    finally { const t = now(); limiter.busyUntil = 0; limiter.lastWriteAt = t; limiter.byIp.set(ip, t); statusCache = null; }
  }

  async function handle(request) {
    try {
      const { action } = await parseRequest(request);
      return reply(200, action === "status" ? await status() : await write(action, clientIp(request.headers)));
    } catch (e) {
      if (e instanceof HttpError) return reply(e.status, { ok: false, error: e.message, ...e.extra }, e.headers);
      if (e instanceof ChainError) {
        const said = /^Solana devnet/.test(e.message) ? e.message : `Solana devnet: ${e.message}`;
        const body = { ok: false, error: e.misconfigured ? "The sandbox guard on devnet does not match this server's keys." : `${said}.` };
        if (e.signature) Object.assign(body, { signature: e.signature, explorer: explorerTx(e.signature) });
        const words = guardWords(e.logs ?? []);
        if (words.length) body.words = words;
        return reply(e.misconfigured ? 503 : 502, body);
      }
      return reply(500, { ok: false, error: "The sandbox server hit an unexpected error; nothing is claimed about this request." });
    }
  }

  return { handle, limiter };
}
