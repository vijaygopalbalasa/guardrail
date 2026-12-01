// Pure decisions for the stop page (tested in watch/test/stop-logic.test.mjs).

/**
 * What the owner can do now: connect a wallet, press one button, or nothing (wrong wallet, still loading).
 * `openOrders`: the Velocity account's open orders. Pausing stops new orders; cancelling removes the ones already resting,
 * both in one owner signature (Velocity's own cancel_orders, signed by the account's authority).
 */
export function stopPlan({ guard, connected, openOrders = 0 }) {
  if (!guard) return { kind: "wait" };
  if (!connected) return { kind: "connect" };
  if (connected !== guard.owner) return { kind: "not-owner" };
  const n = Number(openOrders) || 0;
  const orders = `${n} open order${n === 1 ? "" : "s"}`;
  if (!guard.paused) return n > 0 ? { kind: "act", paused: true, cancel: true, label: `Pause agent and cancel its ${orders}` } : { kind: "act", paused: true, cancel: false, label: "Pause agent" };
  if (n > 0) return { kind: "act", paused: true, cancel: true, label: `Cancel its ${orders} (stays paused)`, alt: { paused: false, label: "Resume agent" } };
  return { kind: "act", paused: false, cancel: false, label: "Resume agent" };
}

/** Links that open `pageUrl` inside a wallet's in-app browser on a phone (Phantom and Solflare universal links). */
export function walletDeepLinks(pageUrl, origin) {
  const u = encodeURIComponent(pageUrl), r = encodeURIComponent(origin);
  return { phantom: `https://phantom.com/ul/browse/${u}?ref=${r}`, solflare: `https://solflare.com/ul/v1/browse/${u}?ref=${r}` };
}

/** The agent's open orders: ids the guard placed that are still open on Velocity. The owner's own orders are never included. */
export function agentOrderIds(guard, user) {
  const placed = new Set((guard?.placedOrderIds ?? []).map(Number).filter(Boolean));
  return (user?.orders ?? []).map((o) => Number(o.orderId)).filter((id) => placed.has(id));
}
