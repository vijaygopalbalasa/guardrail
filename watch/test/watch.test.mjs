// Runner tests with a fake chain read and a fake fetch: no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, makeSender, tick } from "../watch.mjs";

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
