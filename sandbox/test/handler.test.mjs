// The sandbox request handler against a pretend devnet (fake-devnet.mjs): request validation, the write rate limits,
// auto-resume after 3 minutes paused, and that nothing is ever claimed that the confirmed transaction's logs do not say.
// Run: node --test sandbox/test/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { b58encode, GUARD_PROGRAM_ID, VELOCITY_PROGRAM_ID } from "../../dashboard/guard-view.js";
import { cancelOrdersByIdsIx, setPausedIx } from "../../dashboard/setup-tx.js";
import { createSandbox, WRITE_GAP_MS, AUTO_RESUME_AFTER_MS } from "../handler.mjs";
import { fakeDevnet, ORACLE, USDT_ORACLE } from "./fake-devnet.mjs";

const BUDGET = "ComputeBudget111111111111111111111111111111";
const SITE = "https://guardrail-perps.vercel.app";

function newKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const d = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return { secret: Buffer.concat([d, x]).toString("base64"), publicKey: b58encode(x) };
}

async function setup({ fakeAgent, ...opts } = {}) {
  const clock = { t: 1_796_200_000_000 };
  const owner = newKey(), agent = newKey();
  const dev = await fakeDevnet({ owner: owner.publicKey, agent: fakeAgent ?? agent.publicKey, clock });
  const sb = createSandbox({ ownerSecret: owner.secret, agentSecret: agent.secret, fetchImpl: dev.fetchImpl, now: () => clock.t, sleep: async () => {}, ...opts });
  const call = async (method, body, { ip = "203.0.113.7", type = "application/json", query = "" } = {}) => {
    const init = { method, headers: { "x-real-ip": ip } };
    if (body !== undefined) { init.body = typeof body === "string" ? body : JSON.stringify(body); init.headers["content-type"] = type; }
    const res = await sb.handle(new Request(`https://sandbox.test/api/sandbox${query}`, init));
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const post = (action, o) => call("POST", { action }, o);
  return { clock, owner, agent, dev, sb, call, post };
}
const sends = (dev) => dev.calls.filter((m) => m === "sendTransaction").length;

test("status: the sandbox guard read live from devnet; no cache in the browser", async () => {
  const { call, dev } = await setup();
  const r = await call("GET");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.body.ok, true);
  assert.equal(r.body.guard.address, dev.guard);
  assert.equal(r.body.guard.paused, false);
  assert.deepEqual(r.body.guard.limits, { orderSol: 4, exposureSol: 6, dailyNotional: 1200, bandPct: 2, leverageX: 2 });
  assert.equal(r.body.guard.oracleUsd, 91.39);
  assert.equal(r.body.guard.refusedTotal, 0);
  assert.equal((await call("GET", undefined, { query: "?action=status" })).status, 200);
  assert.equal(sends(dev), 0);
});

test("validation: wrong method, content type, JSON, shape, action, extra field or size is refused and nothing is sent", async () => {
  const { call, dev } = await setup();
  const cases = [
    ["GET ?action=runaway", await call("GET", undefined, { query: "?action=runaway" }), 405],
    ["PUT", await call("PUT", "{}"), 405],
    ["DELETE", await call("DELETE"), 405],
    ["text/plain", await call("POST", '{"action":"runaway"}', { type: "text/plain" }), 415],
    ["bad JSON", await call("POST", "{not json"), 400],
    ["array", await call("POST", "[1]"), 400],
    ["unknown action", await call("POST", { action: "drain" }), 400],
    ["action not a string", await call("POST", { action: 7 }), 400],
    ["extra field", await call("POST", { action: "pause", amount: 5 }), 400],
    ["too large", await call("POST", JSON.stringify({ action: "pause", pad: "x".repeat(2000) })), 413],
  ];
  for (const [what, r, want] of cases) {
    assert.equal(r.status, want, `${what}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.ok, false, what);
    assert.ok(r.body.error && !/undefined|\[object/.test(r.body.error), what);
  }
  assert.equal(cases[1][1].headers.get("allow"), "GET, POST");
  assert.equal(sends(dev), 0);
  // A refused request does not use up the write slot.
  assert.equal((await call("POST", { action: "runaway" })).status, 200);
});

test("not set up: missing or broken keys, or an RPC that is not devnet, answer 503 and send nothing", async () => {
  for (const opts of [{ ownerSecret: undefined }, { agentSecret: "[1,2,3]" }]) {
    const { post, dev } = await setup(opts);
    const r = await post("runaway");
    assert.equal(r.status, 503);
    assert.match(r.body.error, /not set up/);
    assert.equal(dev.calls.length, 0);
  }
  const { post, dev } = await setup();
  dev.state.fail.genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"; // mainnet-beta
  const r = await post("runaway");
  assert.equal(r.status, 503);
  assert.match(r.body.error, /only runs on Solana devnet/);
  assert.equal(sends(dev), 0);
  // A guard that is not this server's (another agent key): refused before anything is sent.
  const other = await setup({ fakeAgent: newKey().publicKey });
  const m = await other.post("runaway");
  assert.equal(m.status, 503);
  assert.match(m.body.error, /does not match/);
  assert.equal(sends(other.dev), 0);
});

test("runaway: refused on chain by G1, read back from the logs; the alert is the watcher's own title, text and buttons", async () => {
  const { post, dev, agent } = await setup();
  const r = await post("runaway");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.order, { side: "long", sizeSol: 8, priceUsd: 91.39 });
  assert.deepEqual(r.body.verdict, { accepted: false, rule: "G1", name: "G1 order size", value: "8000000000", cap: "4000000000", reason: "OrderTooLarge", text: "8 SOL in one order, limit 4 SOL" });
  assert.deepEqual(r.body.words, ["guard REFUSED (rule 1): G1: order size exceeds the owner's limit (value 8000000000, cap 4000000000)"]);
  assert.equal(r.body.tx.explorer, `https://explorer.solana.com/tx/${r.body.tx.signature}?cluster=devnet`);
  assert.equal(dev.sent[0].signer, agent.publicKey, "the agent key signs its own order");
  assert.deepEqual(dev.sent[0].programs, [BUDGET, GUARD_PROGRAM_ID]);
  const stop = `${SITE}/stop.html?guard=${dev.guard}`;
  assert.deepEqual(r.body.alerts, [{
    kind: "refused", rule: "G1", title: "Guardrail refused your agent (G1)",
    text: "Refused an order by G1 order size: 8 SOL in one order, limit 4 SOL. Nothing reached Velocity.",
    buttons: [{ label: "Pause agent", url: stop }, { label: "Open in Phantom", url: `https://phantom.com/ul/browse/${encodeURIComponent(stop)}?ref=${encodeURIComponent(SITE)}` }],
  }]);
  assert.equal(r.body.guard.refusedByRule.G1, 1);
  assert.equal(r.body.guard.lastRefusal.text, "8 SOL in one order, limit 4 SOL");
});

test("never fails open: no verdict, failed, unconfirmed or unreadable transactions and a dead RPC are errors, not refusals", async () => {
  const cases = [
    ["noEvent", /expected the guard's verdict/, true],
    ["mismatch", /event and its own log line disagree/, true],
    ["txErr", /failed on devnet/, true],
    ["noLogs", /logs could not be read back/, true],
    ["statusNever", /not confirmed it yet/, true],
    ["sendError", /refused the transaction before it landed/, false],
    ["down", /did not answer/, false],
  ];
  for (const [flag, msg, hasSig] of cases) {
    const { post, dev } = await setup();
    dev.state.fail[flag] = true;
    const r = await post("runaway");
    assert.equal(r.status, 502, `${flag}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.ok, false);
    assert.match(r.body.error, msg, flag);
    assert.equal(r.body.verdict, undefined, `${flag}: no verdict is claimed`);
    assert.equal(r.body.alerts, undefined, `${flag}: no alert is claimed`);
    assert.equal(Boolean(r.body.signature), hasSig, `${flag}: signature ${hasSig ? "given" : "absent"}`);
    if (hasSig) assert.equal(r.body.explorer, `https://explorer.solana.com/tx/${r.body.signature}?cluster=devnet`);
  }
  // A rate-limited RPC is retried, then answers.
  const { post, dev } = await setup();
  dev.state.fail.http429 = 2;
  assert.equal((await post("runaway")).status, 200);
});

test("rate limit: one write per 4 s per IP and per instance; reads never wait; a refused write sends nothing", async () => {
  const { post, call, clock, dev } = await setup();
  assert.equal((await post("runaway", { ip: "198.51.100.1" })).status, 200);
  const sent = sends(dev);
  clock.t += 1000;
  const mine = await post("pause", { ip: "198.51.100.1" });
  assert.equal(mine.status, 429);
  assert.match(mine.body.error, /you pressed a moment ago/);
  assert.equal(mine.headers.get("retry-after"), "3");
  assert.equal(mine.body.retryAfterMs, 3000);
  const other = await post("pause", { ip: "198.51.100.2" });
  assert.equal(other.status, 429);
  assert.match(other.body.error, /another visitor pressed a moment ago/);
  assert.equal((await call("GET")).status, 200, "status is a read and never waits");
  assert.equal(sends(dev), sent, "nothing sent for the refused writes");
  clock.t += WRITE_GAP_MS;
  assert.equal((await post("pause", { ip: "198.51.100.2" })).status, 200);
  // Two writes at once in one instance: one goes, the other waits.
  clock.t += WRITE_GAP_MS;
  const both = await Promise.all([post("resume", { ip: "198.51.100.3" }), post("runaway", { ip: "198.51.100.4" })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 429]);
});

/** Holds the next transaction send until release() is called (never, if it is not): { reached, release }. */
function holdNextSend(dev) {
  let release;
  const until = new Promise((r) => { release = r; });
  const reached = new Promise((r) => { dev.state.fail.hold = { reached: r, until }; });
  return { reached, release };
}

test("rate limit: a write still on its way blocks the next one even after 4 s", async () => {
  const { post, clock, dev } = await setup();
  const hold = holdNextSend(dev);
  const first = post("runaway", { ip: "198.51.100.8" });
  await hold.reached; // the first write is sending its transaction and holds the lock
  clock.t += WRITE_GAP_MS + 1000; // 5 s pass, and another visitor presses
  const r = await post("pause", { ip: "198.51.100.9" });
  assert.equal(r.status, 429);
  assert.match(r.body.error, /still on its way to devnet/);
  hold.release();
  assert.equal((await first).status, 200);
  assert.equal(sends(dev), 1);
});

test("rate limit: the 4 seconds count from when the previous write finished, so a press right after a slow answer waits", async () => {
  const { post, clock, dev } = await setup();
  const hold = holdNextSend(dev);
  const first = post("runaway", { ip: "198.51.100.30" });
  await hold.reached;
  clock.t += 5_000; // a slow devnet: the write takes 5 s
  hold.release();
  assert.equal((await first).status, 200);
  clock.t += 1_000; // pressed 1 s after that answer
  const r = await post("pause", { ip: "198.51.100.31" });
  assert.equal(r.status, 429);
  assert.match(r.body.error, /another visitor pressed a moment ago/);
  assert.equal(sends(dev), 1);
  clock.t += WRITE_GAP_MS;
  assert.equal((await post("pause", { ip: "198.51.100.31" })).status, 200);
});

test("rate limit: a write cut off mid-way does not hold the lock forever; it expires after 75 s", async () => {
  const { post, clock, dev } = await setup();
  assert.equal((await post("runaway", { ip: "198.51.100.20" })).status, 200);
  clock.t += WRITE_GAP_MS;
  const hold = holdNextSend(dev); // never released: the platform would cut this invocation off
  post("pause", { ip: "198.51.100.21" });
  await hold.reached;
  assert.equal(sends(dev), 2, "the hanging write got as far as sending");
  clock.t += 10_000;
  const blocked = await post("resume", { ip: "198.51.100.22" });
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.error, /still on its way/);
  clock.t += 70_000;
  assert.equal((await post("runaway", { ip: "198.51.100.22" })).status, 200);
});

test("status is read-only: it never sends a transaction, even after 3 minutes paused; it says the next action resumes it", async () => {
  const { call, dev } = await setup();
  dev.pastPause(AUTO_RESUME_AFTER_MS + 1000);
  const r = await call("GET");
  assert.equal(r.status, 200);
  assert.equal(sends(dev), 0, "a GET never writes");
  assert.equal(r.body.guard.paused, true);
  assert.equal(r.body.guard.resumesOnNextAction, true);
  assert.equal(r.body.guard.resumesInSeconds, 0);
  assert.equal(r.body.autoResumed, undefined);
});

test("auto-resume: after 3 minutes paused, the next action resumes it first (owner signs, read back from the logs)", async () => {
  const { post, dev, owner } = await setup();
  dev.pastPause(AUTO_RESUME_AFTER_MS + 1000);
  const r = await post("runaway");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.autoResumed.pausedForSeconds, 181);
  assert.deepEqual(r.body.autoResumed.words, ["guard: paused = false"]);
  assert.match(r.body.autoResumed.tx.explorer, /^https:\/\/explorer\.solana\.com\/tx\/\w+\?cluster=devnet$/);
  assert.equal(dev.sent[0].signer, owner.publicKey);
  assert.deepEqual([...dev.sent[0].data[0]], [...setPausedIx(owner.publicKey, dev.guard, false).data]);
  assert.equal(r.body.verdict.rule, "G1", "then the order meets the size limit, not the pause");
});

test("auto-resume waits: paused 2 minutes ago, the guard stays paused and the reply says when the next action resumes it", async () => {
  const { call, post, dev } = await setup();
  dev.pastPause(120_000);
  const r = await call("GET");
  assert.equal(r.body.guard.paused, true);
  assert.equal(r.body.guard.resumesInSeconds, 60);
  assert.equal(r.body.guard.resumesOnNextAction, false);
  assert.ok(r.body.guard.pausedSince);
  assert.equal(sends(dev), 0);
  const o = await post("runaway");
  assert.equal(o.body.autoResumed, undefined, "too early: the runaway order meets the pause");
  assert.equal(o.body.verdict.rule, "G7");
});

test("auto-resume never guesses: with no pause found or an unreadable history, the next action leaves the guard paused", async () => {
  const a = await setup();
  a.dev.state.paused = true; // paused, but no set_paused in the owner's history (not indexed yet, say)
  let r = await a.post("runaway");
  assert.equal(r.body.autoResumed, undefined);
  assert.equal(r.body.verdict.rule, "G7");
  assert.equal(sends(a.dev), 1, "only the order");
  const b = await setup();
  b.dev.pastPause(AUTO_RESUME_AFTER_MS + 60_000);
  b.dev.state.fail.sigsError = true;
  r = await b.post("runaway");
  assert.equal(r.status, 200);
  assert.equal(r.body.verdict.rule, "G7");
  assert.equal(sends(b.dev), 1);
});

test("an order inside the limits: accepted on chain and resting on Velocity, read back; the next one replaces it in one transaction", async () => {
  const { post, dev, clock, agent } = await setup();
  const r = await post("in-limit-order");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.order, { side: "long", sizeSol: 0.1, priceUsd: 90.93 });
  assert.equal(r.body.verdict.accepted, true);
  assert.deepEqual(r.body.words, ["guard: order accepted, size 100000000 market 0"]);
  assert.deepEqual(r.body.resting, { id: 100, sizeSol: 0.1, priceUsd: 90.93 });
  assert.deepEqual(r.body.replaced, []);
  assert.equal(dev.sent[0].signer, agent.publicKey);
  assert.equal(r.body.guard.agentOpenOrders, 1);
  clock.t += WRITE_GAP_MS;
  const r2 = await post("in-limit-order");
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.deepEqual(r2.body.replaced, [100]);
  assert.equal(r2.body.resting.id, 101);
  assert.deepEqual(r2.body.words, ["guard: cancel 100 forwarded", "guard: order accepted, size 100000000 market 0"]);
  assert.equal(dev.sent.length, 2, "the cancel and the new order went in one transaction");
  assert.deepEqual(dev.state.orders.map((o) => o.id), [101], "one resting agent order at a time");
});

test("an order inside the limits while the agent is paused: 409, nothing sent", async () => {
  const { post, dev, clock } = await setup();
  await post("pause");
  clock.t += WRITE_GAP_MS;
  const r = await post("in-limit-order");
  assert.equal(r.status, 409);
  assert.match(r.body.error, /paused right now/);
  assert.equal(sends(dev), 1, "only the pause");
});

test("pause cancels the resting order and says so only after reading it gone from Velocity", async () => {
  const { post, dev, clock } = await setup();
  await post("in-limit-order");
  clock.t += WRITE_GAP_MS;
  const p = await post("pause");
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(p.body.cancelled, [100]);
  assert.deepEqual(p.body.stillOpen, []);
  assert.deepEqual(p.body.velocityWords, ["Instruction: CancelOrdersByIds"]);
  assert.equal(p.body.guard.agentOpenOrders, 0);
  // If Velocity did not remove it, the reply says so instead of claiming a cancel.
  const b = await setup();
  await b.post("in-limit-order");
  b.clock.t += WRITE_GAP_MS;
  b.dev.state.fail.cancelNoop = true;
  const q = await b.post("pause");
  assert.equal(q.status, 200);
  assert.deepEqual(q.body.cancelled, []);
  assert.deepEqual(q.body.stillOpen, [100]);
});

test("a runaway order after a stale pause: the sandbox resumes first, so the order meets G1, not G7", async () => {
  const { post, dev } = await setup();
  dev.pastPause(AUTO_RESUME_AFTER_MS + 5000);
  const r = await post("runaway");
  assert.equal(r.status, 200);
  assert.ok(r.body.autoResumed.tx.signature);
  assert.equal(r.body.verdict.rule, "G1");
  assert.deepEqual(dev.sent.map((s) => s.programs.at(-1)), [GUARD_PROGRAM_ID, GUARD_PROGRAM_ID]);
});

test("the steps: pause (alert), order while paused refused by G7 (alert), resume (alert); trading order-while-paused sends nothing", async () => {
  const { post, dev, clock, owner } = await setup();
  const early = await post("order-while-paused");
  assert.equal(early.status, 409);
  assert.match(early.body.error, /Press Pause first/);
  assert.equal(sends(dev), 0);
  clock.t += WRITE_GAP_MS;
  const p = await post("pause");
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(p.body.words, ["guard: paused = true"]);
  assert.equal(dev.sent.at(-1).signer, owner.publicKey);
  assert.equal(p.body.guard.paused, true);
  assert.equal(p.body.guard.resumesInSeconds, 180);
  assert.deepEqual(p.body.alerts.map((a) => [a.kind, a.title, a.buttons[0]?.label]), [["paused", "Guardrail: agent paused", "Resume agent"]]);
  clock.t += WRITE_GAP_MS;
  const o = await post("order-while-paused");
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.deepEqual(o.body.order, { side: "long", sizeSol: 0.1, priceUsd: 90.93 });
  assert.equal(o.body.verdict.rule, "G7");
  assert.deepEqual(o.body.words, ["guard REFUSED (rule 7): G7: guard is paused (value 1, cap 0)"]);
  assert.deepEqual(o.body.alerts.map((a) => [a.title, a.text]), [["Guardrail refused your agent (G7)", "Refused an order by G7 paused: the owner paused the guard. Nothing reached Velocity."]]);
  clock.t += WRITE_GAP_MS;
  const r = await post("resume");
  assert.deepEqual(r.body.words, ["guard: paused = false"]);
  assert.equal(r.body.guard.paused, false);
  assert.deepEqual(r.body.alerts.map((a) => a.kind), ["resumed"]);
  assert.equal(r.body.guard.refusedByRule.G7, 1);
});

test("pause is the stop page's transaction: set_paused plus a cancel of only the agent's orders; if that fails it pauses alone", async () => {
  const { post, dev, owner } = await setup();
  dev.state.orders.push({ id: 41, size: 1_000_000_000n, price: 90_000_000n }, { id: 77, size: 500_000_000n, price: 89_000_000n });
  dev.state.placed.push(41); // 77 is the owner's own order: never cancelled
  const r = await post("pause");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.cancelled, [41]);
  const tx = dev.sent[0];
  assert.deepEqual(tx.programs, [GUARD_PROGRAM_ID, VELOCITY_PROGRAM_ID]);
  const a = dev.address;
  const remaining = [USDT_ORACLE, ORACLE, a.spot0, a.perp0].map((k, i) => ({ pubkey: k, isSigner: false, isWritable: i >= 2 }));
  for (const [i, ix] of [setPausedIx(owner.publicKey, dev.guard, true), cancelOrdersByIdsIx(owner.publicKey, a, [41], remaining)].entries()) {
    assert.deepEqual([...tx.data[i]], [...ix.data]);
    assert.deepEqual(tx.accounts[i], ix.keys.map((k) => k.pubkey));
  }
  assert.deepEqual(dev.state.orders.map((o) => o.id), [77]);
  assert.equal(r.body.guard.agentOpenOrders, 0);

  const b = await setup();
  b.dev.state.orders.push({ id: 41, size: 1_000_000_000n, price: 90_000_000n });
  b.dev.state.placed.push(41);
  b.dev.state.fail.failIf = (t) => t.ixs.length > 1; // the combined transaction fails before it lands
  const f = await b.post("pause");
  assert.equal(f.status, 200, JSON.stringify(f.body));
  assert.deepEqual(f.body.cancelled, []);
  assert.match(f.body.note, /paused on its own/);
  assert.equal(f.body.guard.paused, true);
  assert.equal(f.body.guard.agentOpenOrders, 1);
});

test("a race: if another visitor resumes just before the paused order lands and the guard accepts it, the agent cancels it at once", async () => {
  const { post, dev, clock } = await setup();
  await post("pause");
  clock.t += WRITE_GAP_MS;
  dev.state.fail.failIf = (t) => { if (t.ixs.length === 2 && t.keys[0] === dev.state.agent && !dev.state.racedOnce) { dev.state.paused = false; dev.state.racedOnce = true; } return false; };
  const o = await post("order-while-paused");
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(o.body.verdict.accepted, true);
  assert.deepEqual(o.body.cleanup.cancelled, [100]);
  assert.match(o.body.cleanup.words[0], /^guard: cancel 100 forwarded$/);
  assert.equal(dev.state.orders.length, 0);
});

test("out of fees: a key without devnet SOL sends nothing and says so", async () => {
  const { post, dev } = await setup();
  dev.state.balances[dev.state.agent] = 0;
  const r = await post("runaway");
  assert.equal(r.status, 503);
  assert.match(r.body.error, /agent key is out of devnet SOL/);
  assert.equal(sends(dev), 0);
});

test("resume when the agent is already trading sends nothing and says so, so step 5 agrees with the chain", async () => {
  const { post, dev } = await setup();
  const r = await post("resume");
  assert.equal(r.status, 409);
  assert.match(r.body.error, /already trading/);
  assert.equal(r.body.guard.paused, false);
  assert.equal(sends(dev), 0);
});

test("pause when already paused sends nothing unless the agent has orders open, which it then cancels (as the stop page does)", async () => {
  const { post, dev, clock } = await setup();
  const sig = dev.pastPause(60_000);
  const r = await post("pause");
  assert.equal(r.status, 409);
  assert.match(r.body.error, /already paused/);
  assert.equal(r.body.guard.pausedBy.signature, sig);
  assert.equal(sends(dev), 0);
  dev.state.orders.push({ id: 55, size: 100_000_000n, price: 90_000_000n });
  dev.state.placed.push(55);
  clock.t += WRITE_GAP_MS;
  const c = await post("pause");
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.deepEqual(c.body.cancelled, [55]);
  assert.equal(c.body.guard.paused, true);
});

test("status names the pause transaction while paused, so a page that lost an answer can still link it", async () => {
  const { call, post, dev, clock } = await setup();
  const sig = dev.pastPause(60_000);
  const r = await call("GET");
  assert.deepEqual(r.body.guard.pausedBy, { signature: sig, explorer: `https://explorer.solana.com/tx/${sig}?cluster=devnet` });
  clock.t += WRITE_GAP_MS;
  await post("resume");
  clock.t += 2_000;
  assert.equal((await call("GET")).body.guard.pausedBy, null, "no pause transaction while trading");
  const p = await (async () => { clock.t += WRITE_GAP_MS; return post("pause"); })();
  assert.equal(p.body.guard.pausedBy.signature, p.body.tx.signature, "the pause reply names its own transaction");
});
