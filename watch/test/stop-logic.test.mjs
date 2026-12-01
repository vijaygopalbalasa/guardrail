// The stop page's decisions, without a browser: what the owner sees and can press.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stopPlan, walletDeepLinks, agentOrderIds } from "../../dashboard/stop-logic.js";

const OWNER = "Own11111111111111111111111111111111111111111";
const g = (paused) => ({ owner: OWNER, paused });

test("not connected: connect first (with or without a wallet found)", () => {
  assert.equal(stopPlan({ guard: g(false), connected: null, walletsFound: 1 }).kind, "connect");
  assert.equal(stopPlan({ guard: g(false), connected: null, walletsFound: 0 }).kind, "connect");
});

test("owner connected: one button, Pause when trading, Resume when paused", () => {
  assert.deepEqual(stopPlan({ guard: g(false), connected: OWNER, openOrders: 0 }), { kind: "act", paused: true, cancel: false, label: "Pause agent" });
  assert.deepEqual(stopPlan({ guard: g(true), connected: OWNER, openOrders: 0 }), { kind: "act", paused: false, cancel: false, label: "Resume agent" });
});

test("owner connected, agent orders resting: one button pauses AND cancels them, in one signature", () => {
  assert.deepEqual(stopPlan({ guard: g(false), connected: OWNER, openOrders: 3 }), { kind: "act", paused: true, cancel: true, label: "Pause agent and cancel its 3 open orders" });
  assert.deepEqual(stopPlan({ guard: g(false), connected: OWNER, openOrders: 1 }).label, "Pause agent and cancel its 1 open order");
  // Already paused but orders still rest (paused elsewhere without cancelling): offer the cancel, keep it paused.
  assert.deepEqual(stopPlan({ guard: g(true), connected: OWNER, openOrders: 2 }), { kind: "act", paused: true, cancel: true, label: "Cancel its 2 open orders (stays paused)", alt: { paused: false, label: "Resume agent" } });
});

test("another wallet connected: no button (the program would refuse it anyway)", () => {
  assert.equal(stopPlan({ guard: g(false), connected: "Oth11111111111111111111111111111111111111111" }).kind, "not-owner");
});

test("no guard read yet: nothing to press", () => {
  assert.equal(stopPlan({ guard: null, connected: OWNER }).kind, "wait");
});

test("deep links open this exact page inside Phantom or Solflare, URL-encoded", () => {
  const page = "https://guardrail-perps.vercel.app/stop.html?guard=HMwVJCozmVJ2qL992oFnWTKetXNgtSYbbRqyExEMC3qg";
  const l = walletDeepLinks(page, "https://guardrail-perps.vercel.app");
  assert.equal(l.phantom, `https://phantom.com/ul/browse/${encodeURIComponent(page)}?ref=${encodeURIComponent("https://guardrail-perps.vercel.app")}`);
  assert.equal(l.solflare, `https://solflare.com/ul/v1/browse/${encodeURIComponent(page)}?ref=${encodeURIComponent("https://guardrail-perps.vercel.app")}`);
});

test("only the agent's orders are cancelled: open orders the guard placed, never the owner's own", () => {
  const guard = { placedOrderIds: [11, 12, 40] };
  const user = { orders: [{ orderId: 11 }, { orderId: 12 }, { orderId: 77 }] }; // 77: the owner's own; 40: already gone
  assert.deepEqual(agentOrderIds(guard, user), [11, 12]);
  assert.deepEqual(agentOrderIds(guard, { orders: [{ orderId: 77 }] }), []);
  assert.deepEqual(agentOrderIds(guard, null), []);
});
