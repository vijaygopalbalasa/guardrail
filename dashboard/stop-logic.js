// Pure decisions for the stop page (tested in watch/test/stop-logic.test.mjs).

/** What the owner can do now: connect a wallet, press Pause/Resume, or nothing (wrong wallet, still loading). */
export function stopPlan({ guard, connected }) {
  if (!guard) return { kind: "wait" };
  if (!connected) return { kind: "connect" };
  if (connected !== guard.owner) return { kind: "not-owner" };
  return guard.paused ? { kind: "act", paused: false, label: "Resume agent" } : { kind: "act", paused: true, label: "Pause agent" };
}

/** Links that open `pageUrl` inside a wallet's in-app browser on a phone (Phantom and Solflare universal links). */
export function walletDeepLinks(pageUrl, origin) {
  const u = encodeURIComponent(pageUrl), r = encodeURIComponent(origin);
  return { phantom: `https://phantom.app/ul/browse/${u}?ref=${r}`, solflare: `https://solflare.com/ul/v1/browse/${u}?ref=${r}` };
}
