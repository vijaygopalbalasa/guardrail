// Unit tests for the watcher's pure core: given two reads of the same Guard account, which alerts does the owner get?
// Run: node --test watch/test/alerts.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffGuard, pauseLink, mergeRefusals, baselineAlert } from "../alerts.mjs";

const OWNER = "Own11111111111111111111111111111111111111111";
const AGENT = "Agt11111111111111111111111111111111111111111";
function guard(over = {}) {
  const g = {
    owner: OWNER, agent: AGENT, paused: false,
    limits: { maxOrderBase: 4_000_000_000n, markets: [{ marketIndex: 0, maxExposureBase: 6_000_000_000n }], allowedOrderTypes: 3,
      dailyNotionalCap: 1_200_000_000n, maxLeverageBps: 20_000, priceBandBps: 200, maxOracleStalenessSlots: 100n,
      exitMaxStalenessSlots: 100n, maxOrderLifetimeSecs: 3600n },
    day: 20_000n, dayNotional: 0n, acceptedCount: 0n,
    refused: { G1: 0n, G2: 0n, G3: 0n, G4: 0n, G5: 0n, G6: 0n, G7: 0n, G10: 0n },
    lastRefusal: { rule: 0, reason: 0, value: 0n, cap: 0n, slot: 0n },
    dailyLoss: { max: 50_000_000n, day: 20_000n, baselineEquity: 0n, baselineFlows: 0n },
  };
  return { ...g, ...over, limits: { ...g.limits, ...(over.limits ?? {}) }, refused: { ...g.refused, ...(over.refused ?? {}) } };
}
const ctx = { guard: "Grd11111111111111111111111111111111111111111", base: "https://guardrail-perps.vercel.app" };

test("first read sends nothing (no previous state to compare)", () => {
  assert.deepEqual(diffGuard(null, guard(), ctx), []);
});

test("nothing changed: no alert", () => {
  assert.deepEqual(diffGuard(guard(), guard(), ctx), []);
});

test("one G1 refusal: one alert naming the rule, the measured value and the cap, with the pause link", () => {
  const next = guard({ refused: { G1: 1n }, lastRefusal: { rule: 1, reason: 6000, value: 22_250_000_000n, cap: 4_000_000_000n, slot: 9n } });
  const a = diffGuard(guard(), next, ctx);
  assert.equal(a.length, 1);
  assert.equal(a[0].kind, "refused");
  assert.equal(a[0].rule, "G1");
  assert.match(a[0].text, /22\.25 SOL in one order, limit 4 SOL/);
  assert.equal(a[0].action?.url, pauseLink(ctx));
});

test("three refusals across two rules between reads: one alert per rule with its count", () => {
  const next = guard({ refused: { G1: 2n, G6: 1n }, lastRefusal: { rule: 6, reason: 6007, value: 450n, cap: 200n, slot: 9n } });
  const a = diffGuard(guard(), next, ctx).filter((x) => x.kind === "refused");
  assert.deepEqual(a.map((x) => [x.rule, x.count]), [["G1", 2], ["G6", 1]]);
  assert.match(a.find((x) => x.rule === "G6").text, /4\.50% from the oracle, band 2\.00%/);
});

test("refused while paused (G7) does not offer a pause link again", () => {
  const prev = guard({ paused: true });
  const next = guard({ paused: true, refused: { G7: 1n }, lastRefusal: { rule: 7, reason: 6009, value: 0n, cap: 0n, slot: 9n } });
  const a = diffGuard(prev, next, ctx);
  assert.equal(a.length, 1);
  assert.equal(a[0].rule, "G7");
  assert.notEqual(a[0].action?.label, "Pause agent");
});

test("daily notional crosses 80% of the cap: one warning; staying above does not repeat it", () => {
  const prev = guard({ dayNotional: 900_000_000n });
  const next = guard({ dayNotional: 1_000_000_000n });
  const a = diffGuard(prev, next, ctx);
  assert.equal(a.length, 1);
  assert.equal(a[0].kind, "near-cap");
  assert.match(a[0].text, /1,000 .*1,200/);
  assert.deepEqual(diffGuard(next, guard({ dayNotional: 1_100_000_000n }), ctx), []);
});

test("a new UTC day resets the near-cap memory: crossing 80% again on the next day warns again", () => {
  const prev = guard({ day: 20_001n, dayNotional: 0n });
  const a = diffGuard(guard({ dayNotional: 1_100_000_000n }), prev, ctx);
  assert.deepEqual(a, []);
  assert.equal(diffGuard(prev, guard({ day: 20_001n, dayNotional: 1_000_000_000n }), ctx).length, 1);
});

test("paused and resumed are reported, resume offers nothing to tap except pause again", () => {
  const p = diffGuard(guard(), guard({ paused: true }), ctx);
  assert.deepEqual(p.map((x) => x.kind), ["paused"]);
  assert.equal(p[0].action?.label, "Resume agent");
  const r = diffGuard(guard({ paused: true }), guard(), ctx);
  assert.deepEqual(r.map((x) => x.kind), ["resumed"]);
  assert.equal(r[0].action?.label, "Pause agent");
});

test("limits, agent and daily loss cap changes are reported (someone with the owner key changed them)", () => {
  const a = diffGuard(guard(), guard({ agent: "New11111111111111111111111111111111111111111", limits: { maxOrderBase: 8_000_000_000n } }), ctx);
  assert.deepEqual(a.map((x) => x.kind).sort(), ["agent-changed", "limits-changed"]);
  assert.match(a.find((x) => x.kind === "limits-changed").text, /max order 4 SOL -> 8 SOL/);
});

test("a counter that goes DOWN (account replaced or closed and recreated) is reported, never ignored", () => {
  const a = diffGuard(guard({ refused: { G1: 5n } }), guard({ refused: { G1: 0n } }), ctx);
  assert.deepEqual(a.map((x) => x.kind), ["reset"]);
});

test("pause link carries only the guard address (no keys, no owner data)", () => {
  const u = new URL(pauseLink(ctx));
  assert.deepEqual([...u.searchParams.keys()], ["guard"]);
  assert.equal(u.searchParams.get("guard"), ctx.guard);
});

test("high yesterday, and already over 80% today by the first read of the new day: warns (yesterday's use does not count)", () => {
  const a = diffGuard(guard({ day: 20_000n, dayNotional: 1_100_000_000n }), guard({ day: 20_001n, dayNotional: 1_000_000_000n }), ctx);
  assert.deepEqual(a.map((x) => x.kind), ["near-cap"]);
});

test("one read with refusals under several rules becomes ONE alert that names each rule with its count", () => {
  const next = guard({ refused: { G1: 2n, G6: 3n }, lastRefusal: { rule: 6, reason: 6007, value: 241n, cap: 200n, slot: 9n } });
  const a = mergeRefusals(diffGuard(guard(), next, ctx));
  const r = a.filter((x) => x.kind === "refused");
  assert.equal(r.length, 1);
  assert.equal(r[0].count, 5);
  assert.match(r[0].text, /^Refused 5 orders: G6 price band x3 \(last: 2\.41% from the oracle, band 2\.00%\), G1 order size x2\. Nothing reached Velocity\.$/);
  assert.equal(r[0].action.label, "Pause agent");
});

test("merge leaves a single refusal untouched and keeps non-refusal alerts", () => {
  const one = diffGuard(guard(), guard({ refused: { G1: 1n }, lastRefusal: { rule: 1, reason: 6000, value: 22_250_000_000n, cap: 4_000_000_000n, slot: 9n } }), ctx);
  assert.deepEqual(mergeRefusals(one), one);
  const mixed = [...one, { kind: "paused", text: "p" }];
  assert.deepEqual(mergeRefusals(mixed).map((x) => x.kind), ["refused", "paused"]);
});

test("a first read with nothing saved: one alert that says what it cannot know, with the guard's own on-chain counters", () => {
  const g = guard({ acceptedCount: 1n, refused: { G1: 6n, G6: 6n, G3: 3n, G4: 2n }, lastRefusal: { rule: 1, reason: 6000, value: 22_250_000_000n, cap: 4_000_000_000n, slot: 9n } });
  const a = baselineAlert(g, ctx);
  assert.equal(a.kind, "baseline");
  assert.equal(a.text, "No earlier read of this guard to compare with (a first run, or the saved read was lost), so refusals before this read may not have been alerted. "
    + "On chain now: the agent is trading; 1 order accepted, 17 refused (G1 order size x6, G6 price band x6, G3 daily notional x3, G4 exposure x2); the last: G1 order size, 22.25 SOL in one order, limit 4 SOL.");
  assert.deepEqual(a.action, { label: "Pause agent", url: pauseLink(ctx) });
  const quiet = baselineAlert(guard({ paused: true }), ctx);
  assert.match(quiet.text, /the agent is paused; 0 orders accepted, none refused\.$/);
  assert.equal(quiet.action.label, "Resume agent");
});
