// "Try it: no wallet needed" on the product page: what each sandbox reply says, in plain words. Pure, no DOM (tested in
// sandbox/test/view.test.mjs); sandbox.js renders it with textContent only. Every sentence about the chain comes from
// the reply, which the server read back from the confirmed transaction's logs.

const short = (k) => `${String(k).slice(0, 4)}...${String(k).slice(-4)}`;
const orders = (n) => `${n} ${n === 1 ? "order" : "orders"}`;
/** "order 7", "orders 7 and 8", "orders 6, 7 and 8". */
const orderIds = (ids) => (ids.length === 1 ? `order ${ids[0]}` : `orders ${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`);

/** 75 -> "1 min 15 s". */
export function inMinutes(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60), r = s % 60;
  return r ? `${m} min ${r} s` : `${m} min`;
}

/** The one-line state of the shared sandbox guard, from a reply's `guard`. */
export function stateLine(g, autoResumed = null) {
  let state = "agent trading";
  if (g.paused) {
    // The status read never writes: a guard paused over 3 minutes is resumed by the next action, not by a timer.
    if (g.resumesOnNextAction) state = "agent paused for over 3 minutes; the next action resumes it first";
    else if (g.resumesInSeconds > 0) state = `agent paused; in ${inMinutes(g.resumesInSeconds)} the next action resumes it first`;
    else state = "agent paused";
  }
  const resumed = autoResumed ? ` It had been paused for ${inMinutes(autoResumed.pausedForSeconds)}, so the sandbox resumed it just now.` : "";
  return {
    tone: g.paused ? "paused" : "trading",
    text: `Sandbox guard ${short(g.address)} on devnet, read live: ${state}. ${orders(g.refusedTotal)} refused on chain so far. Limits: ${g.limits.orderSol} SOL per order, ${g.limits.exposureSol} SOL at risk, ${g.limits.bandPct}% from the oracle price.${resumed}`,
  };
}

/**
 * The phone card's buttons as this page shows them. The alert's own action (Pause agent, or Resume agent when the agent was
 * already paused) runs that step here, the step the real button leads the owner to on the stop page. Open in Phantom only
 * means something on the owner's phone, so it becomes a note. Returns [{ kind: "step", label, step, n } | { kind: "note", text }].
 */
export function cardActions(alert) {
  return (alert?.buttons ?? []).map((b) => {
    if (b.label === "Pause agent") return { kind: "step", label: b.label, step: "pause", n: 3 };
    if (b.label === "Resume agent") return { kind: "step", label: b.label, step: "resume", n: 5 };
    if (b.label === "Open in Phantom") return { kind: "note", text: "On the owner's phone, Open in Phantom opens this guard's stop page inside Phantom." };
    return { kind: "note", text: b.label };
  });
}

/**
 * What a step shows for the reply to `action` (HTTP `status`, JSON `body`):
 * { tone: refused | ok | info | error, verdict, notes[], words[], velocityWords[], link, meta, alert, alertTitles[], down, retryAfterMs }.
 */
export function stepView(action, status, body) {
  if (status === 429) return { tone: "info", verdict: body?.error ?? "One action every 4 seconds.", notes: [], words: [], retryAfterMs: Number(body?.retryAfterMs) || 4_000 };
  if (!body?.ok) {
    return {
      tone: status === 409 ? "info" : "error",
      verdict: body?.error ?? `The sandbox answered HTTP ${status}.`,
      notes: body?.autoResumed ? [`The sandbox had been paused for ${inMinutes(body.autoResumed.pausedForSeconds)}, so it resumed the agent first.`] : [],
      words: body?.words ?? [],
      link: body?.explorer ? { href: body.explorer, text: "Open the transaction on devnet" } : null,
      down: status === 0 || status >= 500,
    };
  }
  const v = { tone: "ok", verdict: "", notes: [], words: body.words ?? [], velocityWords: body.velocityWords ?? [], link: { href: body.tx.explorer, text: "Open the transaction on devnet" }, meta: `slot ${body.tx.slot}`, alert: null, alertTitles: [], down: false };
  if (body.autoResumed) v.notes.push(`The sandbox had been paused for ${inMinutes(body.autoResumed.pausedForSeconds)}, so it resumed the agent first.`);
  const alerts = body.alerts ?? [];
  if (action === "runaway" || action === "order-while-paused") {
    const d = body.verdict;
    if (d.accepted) {
      v.tone = "info";
      v.verdict = "Accepted by the guard: another visitor resumed it a moment before this order landed.";
      if (body.cleanup) v.notes.push(`The agent cancelled it at once (order ${body.cleanup.cancelled.join(", ")}).`);
    } else {
      v.tone = "refused";
      v.verdict = `Refused on chain by ${d.name}: ${d.text}.`;
      const o = body.order;
      if (action === "runaway" && d.rule === "G7") v.notes.push("The shared guard is paused right now, so it refused the order before looking at its size. Resume it (step 5) to see the size limit.");
      else if (action === "runaway") v.notes.push(`The test agent asked for ${o.sizeSol} SOL at $${o.priceUsd}. The guard recorded the refusal and Velocity never saw the order, so nothing can fill.`);
      else v.notes.push(`${o.sizeSol} SOL at $${o.priceUsd} is inside every limit; paused, the guard refuses it anyway.`);
    }
    const refused = alerts.find((a) => a.kind === "refused");
    if (action === "runaway" && refused) v.alert = refused;
    else v.alertTitles = alerts.map((a) => a.title);
  } else if (action === "in-limit-order") {
    const d = body.verdict, o = body.order, r = body.resting;
    if (!d.accepted) {
      v.tone = "refused";
      v.verdict = `Refused on chain by ${d.name}: ${d.text}.`;
    } else if (r) {
      v.verdict = `Accepted on chain: inside every limit, so the guard sent it on to Velocity, where it rests as order ${r.id} (${r.sizeSol} SOL at $${r.priceUsd}).`;
      if (body.replaced?.length) v.notes.push(`It replaced the agent's earlier resting ${orderIds(body.replaced)}, cancelled in the same transaction.`);
      v.notes.push("Devnet has nobody to trade with, so it rests there until the agent is paused in step 3, which cancels it.");
    } else {
      v.tone = "info";
      v.verdict = `Accepted on chain and sent to Velocity, but Velocity lists no resting order for it now (${o.sizeSol} SOL at $${o.priceUsd}); it may have filled.`;
    }
    v.alertTitles = alerts.map((a) => a.title);
  } else if (action === "pause") {
    v.verdict = "Paused, signed by the owner's key. New orders are now refused on chain.";
    const done = body.cancelled ?? [], open = body.stillOpen ?? [];
    if (done.length) v.notes.push(`The same transaction cancelled the agent's ${orderIds(done)} on Velocity; read back after it, Velocity no longer lists ${done.length === 1 ? "it" : "them"}.`);
    if (open.length) v.notes.push(`Velocity still lists the agent's ${orderIds(open)} after the transaction.`);
    if (!done.length && !open.length) v.notes.push("The agent had no orders resting on Velocity, so there was nothing to cancel.");
    if (body.note) v.notes.push(body.note);
    v.alertTitles = alerts.map((a) => a.title);
  } else if (action === "resume") {
    v.verdict = "Resumed, signed by the owner's key. The agent trades again under the same limits.";
    v.alertTitles = alerts.map((a) => a.title);
  }
  return v;
}

/** What the guard's live state says about a press whose answer was lost: what to show, or that it did not happen. */
function lostView(word, g) {
  const notes = word === "Paused" ? [g.agentOpenOrders ? `Velocity still lists ${orders(g.agentOpenOrders)} the agent placed.` : "The agent has no orders open on Velocity."] : [];
  return {
    tone: "ok", verdict: `${word}: read from devnet just now. The answer to your press was lost on the way, but the guard reads ${word.toLowerCase()}.`,
    notes, words: [], velocityWords: [], link: word === "Paused" && g.pausedBy ? { href: g.pausedBy.explorer, text: "Open the pause transaction on devnet" } : null,
    meta: "", alert: null, alertTitles: [], down: false,
  };
}

/**
 * A press got no answer (the connection dropped, or no reply in time): it may or may not have reached the sandbox. Given
 * a fresh status read, either the guard already shows the result ({ kind: "done", view }), or it did not happen and is
 * safe to send once more ({ kind: "retry" }: pause and resume are only sent when they change something, and an agent order
 * again is another refusal or replaces the resting one), or the sandbox cannot be read at all ({ kind: "down" }).
 */
export function recoveryPlan(action, status, body) {
  if (status !== 200 || !body?.ok || !body.guard) return { kind: "down" };
  if (action === "pause" && body.guard.paused) return { kind: "done", view: lostView("Paused", body.guard) };
  if (action === "resume" && !body.guard.paused) return { kind: "done", view: lostView("Trading", body.guard) };
  return { kind: "retry" };
}

/** After a 409 (nothing sent, because of the guard's real state), the step that makes sense next. */
export function nextAfterRefusal(action) {
  return { "in-limit-order": "resume", "order-while-paused": "pause", pause: "order-while-paused", resume: "runaway" }[action] ?? "runaway";
}
