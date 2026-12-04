// "Try it: no wallet needed" on the product page: what each sandbox reply says, in plain words. Pure, no DOM (tested in
// sandbox/test/view.test.mjs); sandbox.js renders it with textContent only. Every sentence about the chain comes from
// the reply, which the server read back from the confirmed transaction's logs.

const short = (k) => `${String(k).slice(0, 4)}...${String(k).slice(-4)}`;
const orders = (n) => `${n} ${n === 1 ? "order" : "orders"}`;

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
    state = "agent paused";
    if (g.resumesInSeconds > 0) state += `; the sandbox resumes it on its own in ${inMinutes(g.resumesInSeconds)}`;
  }
  const resumed = autoResumed ? ` It had been paused for ${inMinutes(autoResumed.pausedForSeconds)}, so the sandbox resumed it just now.` : "";
  return {
    tone: g.paused ? "paused" : "trading",
    text: `Sandbox guard ${short(g.address)} on devnet: ${state}. ${orders(g.refusedTotal)} refused on chain so far. Limits: ${g.limits.orderSol} SOL per order, ${g.limits.exposureSol} SOL at risk, ${g.limits.bandPct}% from the oracle price.${resumed}`,
  };
}

/**
 * The phone card's buttons as this page shows them. The alert's own action (Pause agent, or Resume agent when the agent was
 * already paused) runs that step here, the step the real button leads the owner to on the stop page. Open in Phantom only
 * means something on the owner's phone, so it becomes a note. Returns [{ kind: "step", label, step, n } | { kind: "note", text }].
 */
export function cardActions(alert) {
  return (alert?.buttons ?? []).map((b) => {
    if (b.label === "Pause agent") return { kind: "step", label: b.label, step: "pause", n: 2 };
    if (b.label === "Resume agent") return { kind: "step", label: b.label, step: "resume", n: 4 };
    if (b.label === "Open in Phantom") return { kind: "note", text: "On the owner's phone, Open in Phantom opens this guard's stop page inside Phantom." };
    return { kind: "note", text: b.label };
  });
}

/**
 * What a step shows for the reply to `action` (HTTP `status`, JSON `body`):
 * { tone: refused | ok | info | error, verdict, notes[], words[], link, meta, alert, alertTitles[], down, retryAfterMs }.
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
  const v = { tone: "ok", verdict: "", notes: [], words: body.words ?? [], link: { href: body.tx.explorer, text: "Open the transaction on devnet" }, meta: `slot ${body.tx.slot}`, alert: null, alertTitles: [], down: false };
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
      if (action === "runaway" && d.rule === "G7") v.notes.push("The shared guard is paused right now, so it refused the order before looking at its size. Resume it (step 4) to see the size limit.");
      else if (action === "runaway") v.notes.push(`The test agent asked for ${o.sizeSol} SOL at $${o.priceUsd}. The guard recorded the refusal and Velocity never saw the order, so nothing can fill.`);
      else v.notes.push(`${o.sizeSol} SOL at $${o.priceUsd} is inside every limit; paused, the guard refuses it anyway.`);
    }
    const refused = alerts.find((a) => a.kind === "refused");
    if (action === "runaway" && refused) v.alert = refused;
    else v.alertTitles = alerts.map((a) => a.title);
  } else if (action === "pause") {
    v.verdict = "Paused, signed by the owner's key. New orders are now refused on chain.";
    const n = body.cancelled?.length ?? 0;
    v.notes.push(n ? `The same transaction cancelled the agent's ${orders(n)} resting on Velocity.` : "The agent had no orders resting on Velocity, so there was nothing to cancel.");
    if (body.note) v.notes.push(body.note);
    v.alertTitles = alerts.map((a) => a.title);
  } else if (action === "resume") {
    v.verdict = "Resumed, signed by the owner's key. The agent trades again under the same limits.";
    v.alertTitles = alerts.map((a) => a.title);
  }
  return v;
}
