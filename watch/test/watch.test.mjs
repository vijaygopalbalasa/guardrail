// Runner tests with a fake chain read and a fake fetch: no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, makeSender, tick, phoneView } from "../watch.mjs";

const G = "HMwVJCozmVJ2qL992oFnWTKetXNgtSYbbRqyExEMC3qg";
const alert = { kind: "refused", rule: "G1", count: 1, text: "Refused an order by G1 order size: 22.25 SOL in one order, limit 4 SOL.", action: { label: "Pause agent", url: `https://guardrail-perps.vercel.app/stop.html?guard=${G}` } };
const fakeFetch = () => { const calls = []; const f = async (url, init) => { calls.push({ url: String(url), init }); return { ok: true, status: 200 }; }; f.calls = calls; return f; };

test("args: guard required and checked, polling no faster than 2 s, unknown options refused", () => {
  assert.throws(() => parseArgs([]), /--guard/);
  assert.throws(() => parseArgs(["--guard", "not-a-key!"]), /--guard/);
  assert.throws(() => parseArgs(["--guard", G, "--every", "1"]), /at least 2/);
  assert.throws(() => parseArgs(["--guard", G, "--key", "x"]), /unknown option/);
  assert.equal(parseArgs(["--guard", G]).every, 10);
});

test("ntfy: posts the text with a tap-to-open pause action; refuses short, guessable topics", async () => {
  assert.throws(() => makeSender("ntfy:abc"), /8 to 64/);
  const f = fakeFetch();
  await makeSender("ntfy:guardrail-demo-7f3k2", {}, f)(alert);
  assert.equal(f.calls[0].url, "https://ntfy.sh/guardrail-demo-7f3k2");
  assert.equal(f.calls[0].init.headers.Click, alert.action.url);
  assert.equal(f.calls[0].init.headers.Actions, `view, Pause agent, ${alert.action.url}; view, Open in Phantom, https://phantom.com/ul/browse/${encodeURIComponent(alert.action.url)}?ref=${encodeURIComponent("https://guardrail-perps.vercel.app")}`);
  assert.equal(f.calls[0].init.body, alert.text);
});

test("phoneView: exactly the title, text and buttons the ntfy push carries (the sandbox page shows this)", async () => {
  const v = phoneView(alert);
  const f = fakeFetch();
  await makeSender("ntfy:guardrail-demo-7f3k2", {}, f)(alert);
  assert.equal(v.title, f.calls[0].init.headers.Title);
  assert.equal(v.text, f.calls[0].init.body);
  assert.equal(v.buttons.map((b) => `view, ${b.label}, ${b.url}`).join("; "), f.calls[0].init.headers.Actions);
  assert.deepEqual(phoneView({ kind: "reset", text: "x" }).buttons, [], "an alert without an action has no buttons");
});

test("telegram: token only from the environment; message has a URL button, never the token in the body", async () => {
  assert.throws(() => makeSender("telegram", {}), /TELEGRAM_BOT_TOKEN/);
  const f = fakeFetch();
  await makeSender("telegram", { TELEGRAM_BOT_TOKEN: "123:abc", TELEGRAM_CHAT_ID: "42" }, f)(alert);
  const body = JSON.parse(f.calls[0].init.body);
  assert.deepEqual(body.reply_markup.inline_keyboard[0][0], { text: "Pause agent", url: alert.action.url });
  assert.equal(body.reply_markup.inline_keyboard[0][1].text, "Open in Phantom");
  assert.equal(body.chat_id, "42");
  assert.ok(!f.calls[0].init.body.includes("123:abc"));
});

test("webhook: https only", () => {
  assert.throws(() => makeSender("webhook:http://example.com/x"), /https/);
});

test("tick: first read sends nothing, a new refusal sends one alert, a failed send keeps the old state for a retry", async () => {
  const base = { owner: "o", agent: "a", paused: false, day: 1n, dayNotional: 0n, acceptedCount: 0n,
    limits: { maxOrderBase: 1n, markets: [], allowedOrderTypes: 3, dailyNotionalCap: 0n, maxLeverageBps: 1, priceBandBps: 1, maxOracleStalenessSlots: 1n, exitMaxStalenessSlots: 1n, maxOrderLifetimeSecs: 1n },
    refused: { G1: 0n, G2: 0n, G3: 0n, G4: 0n, G5: 0n, G6: 0n, G7: 0n }, lastRefusal: { rule: 0, reason: 0, value: 0n, cap: 0n, slot: 0n } };
  const o = parseArgs(["--guard", G]);
  const sent = [];
  let s = await tick(o, null, async (a) => sent.push(a), async () => base);
  assert.equal(sent.length, 0);
  const next = { ...base, refused: { ...base.refused, G1: 1n }, lastRefusal: { rule: 1, reason: 6000, value: 5n, cap: 1n, slot: 2n } };
  await assert.rejects(tick(o, s, async () => { throw new Error("offline"); }, async () => next), /offline/);
  s = await tick(o, s, async (a) => sent.push(a), async () => next);
  assert.equal(sent.length, 1, "the refusal is delivered on the retry, not lost");
});

test("state file: a restart compares against the last saved read, so refusals while it was down are still reported", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { saveState, loadState } = await import("../watch.mjs");
  const file = join(mkdtempSync(join(tmpdir(), "gw-")), "state.json");
  const g = { owner: "o", agent: "a", paused: false, day: 1n, dayNotional: 5n, acceptedCount: 2n, limits: { maxOrderBase: 1n, markets: [{ marketIndex: 0, maxExposureBase: 3n }] }, refused: { G1: 4n }, lastRefusal: { rule: 1, reason: 6000, value: 9n, cap: 1n, slot: 7n } };
  saveState(file, G, g);
  assert.deepEqual(loadState(file, G), g, "bigints survive the round trip");
  assert.equal(loadState(file, "Other1111111111111111111111111111111111111111"), null, "a state file for another guard is ignored");
  assert.equal(loadState(join(tmpdir(), "does-not-exist-gw.json"), G), null);
});

test("throttle: the first refusal goes out at once; more within a minute wait and go out as one summed alert; other kinds never wait", async () => {
  const { makeThrottle } = await import("../watch.mjs");
  const sent = [];
  const t = makeThrottle(async (a) => sent.push(a), { windowMs: 60_000 });
  const ref = (rule, count) => ({ kind: "refused", rule, count, text: `x ${rule}`, rules: { [rule]: { count, detail: "" } }, action: { label: "Pause agent", url: "u" } });
  await t.push([ref("G1", 1)], 0);
  assert.equal(sent.length, 1);
  await t.push([ref("G6", 2)], 10_000);
  await t.push([ref("G1", 3), { kind: "paused", text: "p" }], 20_000);
  assert.deepEqual(sent.map((a) => a.kind), ["refused", "paused"], "paused goes out at once; refusals wait");
  await t.push([], 59_000);
  assert.equal(sent.length, 2);
  await t.push([], 61_000);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].count, 5);
  assert.match(sent[2].text, /^Refused 5 orders: G1 order size x3, G6 price band x2\./);
});

test("throttle never drops a waiting refusal: a failed push keeps it for the next try; waiting alerts can be saved and restored", async () => {
  const { makeThrottle } = await import("../watch.mjs");
  const ref = (rule, count) => ({ kind: "refused", rule, count, text: `x ${rule}`, rules: { [rule]: { count, detail: "" } } });
  let fail = true;
  const sent = [];
  const t = makeThrottle(async (a) => { if (fail) throw new Error("offline"); sent.push(a); }, { windowMs: 60_000 });
  await t.push([ref("G1", 1)], 0);
  assert.equal(t.waiting, 1, "kept after a failed push");
  assert.match(t.lastError.message, /offline/, "the failed push is reported, the read does not fail (it would be retried and double counted)");
  fail = false;
  await t.push([], 1_000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].count, 1);
  await t.push([ref("G6", 2)], 2_000);
  assert.equal(t.waiting, 1);
  const saved = t.save();
  const t2 = makeThrottle(async (a) => sent.push(a), { windowMs: 60_000 }, saved);
  assert.equal(t2.waiting, 1, "restored from the state file after a restart");
  await t2.flush(Infinity);
  assert.equal(sent[1].count, 2);
});

test("state file keeps the waiting alerts next to the guard read", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { saveState, loadStateFull } = await import("../watch.mjs");
  const file = join(mkdtempSync(join(tmpdir(), "gw-")), "s.json");
  saveState(file, G, { refused: { G1: 3n } }, { pending: [{ kind: "refused", rule: "G1", count: 1 }], lastSent: 5 });
  const s = loadStateFull(file, G);
  assert.equal(s.g.refused.G1, 3n);
  assert.equal(s.throttle.pending[0].count, 1);
  assert.equal(s.throttle.lastSent, 5);
});
