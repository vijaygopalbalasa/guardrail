// What the product page's sandbox section says for each reply (dashboard/sandbox-view.js), with replies shaped like the
// real ones from a devnet run (out/sandbox-e2e-local.txt). Run: node --test sandbox/test/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { cardActions, inMinutes, nextAfterRefusal, recoveryPlan, stateLine, stepView } from "../../dashboard/sandbox-view.js";

const guard = (over = {}) => ({
  address: "G5YDwW1ZtxoJd7haRRgCeYcjxaY3XhRyzceBz6NvjEh1", paused: false, resumesInSeconds: null, refusedTotal: 2,
  limits: { orderSol: 4, exposureSol: 6, dailyNotional: 1200, bandPct: 2, leverageX: 2 }, ...over,
});
const tx = { signature: "i3nKfEp4", explorer: "https://explorer.solana.com/tx/i3nKfEp4?cluster=devnet", slot: 529359336 };
const stop = "https://guardrail-perps.vercel.app/stop.html?guard=G5YDwW1ZtxoJd7haRRgCeYcjxaY3XhRyzceBz6NvjEh1";
const refusedAlert = { kind: "refused", rule: "G1", title: "Guardrail refused your agent (G1)", text: "Refused an order by G1 order size: 8 SOL in one order, limit 4 SOL. Nothing reached Velocity.", buttons: [{ label: "Pause agent", url: stop }, { label: "Open in Phantom", url: "https://phantom.com/ul/browse/x" }] };

test("minutes and seconds in plain words", () => {
  assert.equal(inMinutes(42), "42 s");
  assert.equal(inMinutes(60), "1 min");
  assert.equal(inMinutes(135), "2 min 15 s");
  assert.equal(inMinutes(-3), "0 s");
});

test("state line: trading, paused with the auto-resume countdown, and a resume the sandbox just made", () => {
  assert.deepEqual(stateLine(guard()), { tone: "trading", text: "Sandbox guard G5YD...jEh1 on devnet, read live: agent trading. 2 orders refused on chain so far. Limits: 4 SOL per order, 6 SOL at risk, 2% from the oracle price." });
  const p = stateLine(guard({ paused: true, resumesInSeconds: 140, resumesOnNextAction: false, refusedTotal: 1 }));
  assert.equal(p.tone, "paused");
  assert.match(p.text, /agent paused; in 2 min 20 s the next action resumes it first\. 1 order refused/);
  assert.match(stateLine(guard({ paused: true, resumesInSeconds: 0, resumesOnNextAction: true })).text, /agent paused for over 3 minutes; the next action resumes it first\./);
  assert.match(stateLine(guard(), { pausedForSeconds: 250 }).text, /It had been paused for 4 min 10 s, so the sandbox resumed it just now\.$/);
});

test("runaway: the refusal, the guard's own words, the transaction and the phone alert", () => {
  const v = stepView("runaway", 200, {
    ok: true, action: "runaway", order: { side: "long", sizeSol: 8, priceUsd: 65.98 }, tx,
    verdict: { accepted: false, rule: "G1", name: "G1 order size", value: "8000000000", cap: "4000000000", reason: "OrderTooLarge", text: "8 SOL in one order, limit 4 SOL" },
    words: ["guard REFUSED (rule 1): G1: order size exceeds the owner's limit (value 8000000000, cap 4000000000)"], alerts: [refusedAlert], guard: guard(),
  });
  assert.equal(v.tone, "refused");
  assert.equal(v.verdict, "Refused on chain by G1 order size: 8 SOL in one order, limit 4 SOL.");
  assert.match(v.notes[0], /asked for 8 SOL at \$65\.98\. The guard recorded the refusal and Velocity never saw the order/);
  assert.deepEqual(v.words, ["guard REFUSED (rule 1): G1: order size exceeds the owner's limit (value 8000000000, cap 4000000000)"]);
  assert.deepEqual(v.link, { href: tx.explorer, text: "Open the transaction on devnet" });
  assert.equal(v.meta, "slot 529359336");
  assert.equal(v.alert, refusedAlert);
  assert.equal(v.down, false);
});

test("runaway while another visitor has it paused: G7 first, and the page says why", () => {
  const v = stepView("runaway", 200, { ok: true, order: { sizeSol: 8, priceUsd: 65.98 }, tx, verdict: { accepted: false, rule: "G7", name: "G7 paused", text: "the owner paused the guard" }, words: [], alerts: [], guard: guard({ paused: true }) });
  assert.equal(v.verdict, "Refused on chain by G7 paused: the owner paused the guard.");
  assert.match(v.notes[0], /paused right now, so it refused the order before looking at its size\. Resume it \(step 5\)/);
});

test("pause, the order while paused and resume: what each says, with the alerts' titles", () => {
  const p = stepView("pause", 200, { ok: true, tx, words: ["guard: paused = true"], cancelled: [], alerts: [{ kind: "paused", title: "Guardrail: agent paused", text: "", buttons: [] }], guard: guard({ paused: true }) });
  assert.equal(p.tone, "ok");
  assert.equal(p.verdict, "Paused, signed by the owner's key. New orders are now refused on chain.");
  assert.equal(p.notes[0], "The agent had no orders resting on Velocity, so there was nothing to cancel.");
  assert.deepEqual(p.alertTitles, ["Guardrail: agent paused"]);
  const p2 = stepView("pause", 200, { ok: true, tx, words: [], cancelled: [41, 42], note: "The cancel part failed...", alerts: [], guard: guard() });
  assert.deepEqual(p2.notes, ["The same transaction cancelled the agent's orders 41 and 42 on Velocity; read back after it, Velocity no longer lists them.", "The cancel part failed..."]);
  const o = stepView("order-while-paused", 200, { ok: true, order: { sizeSol: 0.1, priceUsd: 65.65 }, tx, verdict: { accepted: false, rule: "G7", name: "G7 paused", text: "the owner paused the guard" }, words: ["guard REFUSED (rule 7): G7: guard is paused (value 1, cap 0)"], alerts: [{ kind: "refused", title: "Guardrail refused your agent (G7)", text: "", buttons: [] }], guard: guard({ paused: true }) });
  assert.equal(o.verdict, "Refused on chain by G7 paused: the owner paused the guard.");
  assert.equal(o.notes[0], "0.1 SOL at $65.65 is inside every limit; paused, the guard refuses it anyway.");
  assert.equal(o.alert, null, "the full phone card is shown once, for the runaway order");
  assert.deepEqual(o.alertTitles, ["Guardrail refused your agent (G7)"]);
  const r = stepView("resume", 200, { ok: true, tx, words: ["guard: paused = false"], alerts: [{ kind: "resumed", title: "Guardrail: agent resumed" }], guard: guard() });
  assert.equal(r.verdict, "Resumed, signed by the owner's key. The agent trades again under the same limits.");
});

test("an order the guard accepted in a race is said plainly, with the agent's cancel", () => {
  const v = stepView("order-while-paused", 200, { ok: true, order: { sizeSol: 0.1, priceUsd: 65.65 }, tx, verdict: { accepted: true, rule: null, name: "accepted", text: "" }, words: [], alerts: [], cleanup: { cancelled: [100] }, guard: guard() });
  assert.equal(v.tone, "info");
  assert.match(v.verdict, /^Accepted by the guard: another visitor resumed it/);
  assert.equal(v.notes[0], "The agent cancelled it at once (order 100).");
});

test("errors: the server's own words; a landed transaction keeps its link; 5xx and no answer point to the recorded run", () => {
  const bad = stepView("runaway", 502, { ok: false, error: "Solana devnet: the transaction failed on devnet.", signature: "abc", explorer: "https://explorer.solana.com/tx/abc?cluster=devnet" });
  assert.equal(bad.tone, "error");
  assert.equal(bad.verdict, "Solana devnet: the transaction failed on devnet.");
  assert.equal(bad.link.href, "https://explorer.solana.com/tx/abc?cluster=devnet");
  assert.equal(bad.down, true);
  assert.equal(stepView("runaway", 0, { ok: false, error: "Could not reach the sandbox server." }).down, true);
  const busy = stepView("pause", 409, { ok: false, error: "The agent is trading right now, so this in-limit order would go through. Press Pause first." });
  assert.equal(busy.tone, "info");
  assert.equal(busy.down, false);
  const wait = stepView("pause", 429, { ok: false, error: "One action every 4 seconds: you pressed a moment ago. Try again in 3 s.", retryAfterMs: 2600 });
  assert.equal(wait.retryAfterMs, 2600);
});

test("the phone card: Pause agent runs step 2 (Resume agent, step 4); Open in Phantom is a note, not a button", () => {
  assert.deepEqual(cardActions(refusedAlert), [
    { kind: "step", label: "Pause agent", step: "pause", n: 3 },
    { kind: "note", text: "On the owner's phone, Open in Phantom opens this guard's stop page inside Phantom." },
  ]);
  const whilePaused = { ...refusedAlert, buttons: [{ label: "Resume agent", url: stop }, { label: "Open in Phantom", url: "https://phantom.com/ul/browse/x" }] };
  assert.deepEqual(cardActions(whilePaused)[0], { kind: "step", label: "Resume agent", step: "resume", n: 5 });
  assert.equal(cardActions(whilePaused).filter((a) => a.kind === "step").length, 1, "only the alert's own action runs a step");
  assert.deepEqual(cardActions({ kind: "reset", text: "x", buttons: [] }), []);
  assert.deepEqual(cardActions(null), []);
});

test("an order inside the limits: accepted and resting on Velocity as order N, with Velocity's own words; refused or filled said plainly", () => {
  const body = { ok: true, order: { side: "long", sizeSol: 0.1, priceUsd: 65.65 }, tx, verdict: { accepted: true, rule: null, name: "accepted", text: "" },
    words: ["guard: order accepted, size 100000000 market 0"], velocityWords: ["Instruction: PlacePerpOrder"], resting: { id: 7, sizeSol: 0.1, priceUsd: 65.65 }, replaced: [], alerts: [], guard: guard() };
  const v = stepView("in-limit-order", 200, body);
  assert.equal(v.tone, "ok");
  assert.equal(v.verdict, "Accepted on chain: inside every limit, so the guard sent it on to Velocity, where it rests as order 7 (0.1 SOL at $65.65).");
  assert.deepEqual(v.notes, ["Devnet has nobody to trade with, so it rests there until the agent is paused in step 3, which cancels it."]);
  assert.deepEqual(v.velocityWords, ["Instruction: PlacePerpOrder"]);
  assert.match(stepView("in-limit-order", 200, { ...body, replaced: [6] }).notes[0], /^It replaced the agent's earlier resting order 6, cancelled in the same transaction\./);
  const filled = stepView("in-limit-order", 200, { ...body, resting: null });
  assert.equal(filled.tone, "info");
  assert.match(filled.verdict, /^Accepted on chain and sent to Velocity, but Velocity lists no resting order for it now/);
  const refused = stepView("in-limit-order", 200, { ...body, verdict: { accepted: false, rule: "G3", name: "G3 daily notional", text: "1,206.5 dUSDT traded today, cap 1,200" }, resting: null });
  assert.equal(refused.tone, "refused");
  assert.equal(refused.verdict, "Refused on chain by G3 daily notional: 1,206.5 dUSDT traded today, cap 1,200.");
});

test("pause: the cancelled order is named only after Velocity no longer lists it; one still open is said plainly", () => {
  const base = { ok: true, tx, words: ["guard: paused = true"], velocityWords: ["Instruction: CancelOrdersByIds"], alerts: [], guard: guard({ paused: true }) };
  const v = stepView("pause", 200, { ...base, cancelled: [7], stillOpen: [] });
  assert.deepEqual(v.notes, ["The same transaction cancelled the agent's order 7 on Velocity; read back after it, Velocity no longer lists it."]);
  assert.deepEqual(v.velocityWords, ["Instruction: CancelOrdersByIds"]);
  const open = stepView("pause", 200, { ...base, cancelled: [], stillOpen: [7] });
  assert.match(open.notes.join(" "), /Velocity still lists the agent's order 7 after the transaction/);
});

test("a lost answer: the page reads devnet before saying anything, and sends again only what did not happen", () => {
  const pausedBy = { signature: "5A6E", explorer: "https://explorer.solana.com/tx/5A6E?cluster=devnet" };
  const paused = { ok: true, guard: guard({ paused: true, pausedBy, agentOpenOrders: 0 }) };
  const trading = { ok: true, guard: guard({ paused: false, pausedBy: null }) };
  assert.deepEqual(recoveryPlan("pause", 200, trading), { kind: "retry" }, "not paused: the pause did not happen, send it again");
  const done = recoveryPlan("pause", 200, paused);
  assert.equal(done.kind, "done");
  assert.equal(done.view.tone, "ok");
  assert.equal(done.view.verdict, "Paused: read from devnet just now. The answer to your press was lost on the way, but the guard reads paused.");
  assert.deepEqual(done.view.link, { href: pausedBy.explorer, text: "Open the pause transaction on devnet" });
  assert.match(done.view.notes.join(" "), /The agent has no orders open on Velocity\./);
  assert.deepEqual(recoveryPlan("resume", 200, paused), { kind: "retry" });
  const resumed = recoveryPlan("resume", 200, trading);
  assert.equal(resumed.kind, "done");
  assert.equal(resumed.view.verdict, "Trading: read from devnet just now. The answer to your press was lost on the way, but the guard reads trading.");
  for (const a of ["runaway", "in-limit-order", "order-while-paused"]) assert.deepEqual(recoveryPlan(a, 200, trading), { kind: "retry" }, a);
  assert.deepEqual(recoveryPlan("pause", 0, { ok: false, error: "Could not reach the sandbox server." }), { kind: "down" });
});

test("after a 409 the next step follows the chain's real state", () => {
  assert.equal(nextAfterRefusal("in-limit-order"), "resume");
  assert.equal(nextAfterRefusal("order-while-paused"), "pause");
  assert.equal(nextAfterRefusal("pause"), "order-while-paused");
  assert.equal(nextAfterRefusal("resume"), "runaway");
});
