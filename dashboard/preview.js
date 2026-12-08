// "Try an order": the guard's checks in the order the program runs them (programs/guard/src/lib.rs), computed in the browser
// from a guard's live limits and the oracle price. A preview only: the verdict that counts is the one the program gives on chain.
// Units as on chain: SOL in base units (1e9), prices and notional in quote units (1e6). Tested in watch/test/preview.test.mjs.

const BASE = 1_000_000_000n;
const PRICE = 1_000_000n;
const sol = (b) => (Number(b) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 });
const usd = (q) => (Number(q) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
const abs = (x) => (x < 0n ? -x : x);

function decimal(text, scale) {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) return null;
  const digits = String(scale).length - 1;
  const frac = (m[2] ?? "").slice(0, digits).padEnd(digits, "0");
  return BigInt(m[1]) * scale + BigInt(frac || "0");
}

/** "buy 16 SOL at 140", "sell 0.5 sol @ 139.25", "buy 2" -> { side, size, price } or { error }. */
export function parseOrder(text) {
  // The page replaces this hint with one priced at the live oracle (watch.js); `help` marks it.
  const help = 'Try "buy 2 SOL at" a price near the oracle, or "sell 1 SOL at" one.';
  const m = /^\s*(buy|long|sell|short)\s+(\d+(?:\.\d+)?)\s*(?:sol)?\s*(?:(?:at|@)\s*\$?\s*(\d+(?:\.\d+)?))?\s*$/i.exec(String(text ?? ""));
  if (!m) return { error: help, help: true };
  const size = decimal(m[2], BASE);
  if (!size) return { error: "The size has to be more than 0 SOL." };
  return { side: /^(buy|long)$/i.test(m[1]) ? "long" : "short", size, price: m[3] ? decimal(m[3], PRICE) : null };
}

/**
 * The verdict for `order` on guard `g` (decodeGuard shape), on UTC day `today`, with the agent's position on market 0
 * `pos` ({ base, openBids, openAsks }, base units, asks negative as Velocity stores them) and the oracle price (1e6).
 * Returns { accepted, rule, text }.
 */
export function preview(g, today, pos, oracle, order) {
  if (order.error) return { accepted: false, rule: null, text: order.error };
  const l = g.limits;
  const dir = order.side === "long" ? 1n : -1n;
  // An exit: opposes the position and, with what already rests on its side, fits inside it. The guard sends it reduce-only:
  // it skips the pause and the caps, but never the price band.
  const resting = order.side === "short" ? abs(pos.openAsks) : abs(pos.openBids);
  const exit = pos.base !== 0n && (pos.base > 0n ? dir < 0n : dir > 0n) && order.size + resting <= abs(pos.base);
  const refuse = (rule, text) => ({ accepted: false, rule, text: `Would be refused on chain by ${rule}: ${text}. Nothing would reach Velocity.` });

  if (!exit && g.paused) return refuse("G7", "the owner paused the agent");
  if (!exit && order.size > l.maxOrderBase) return refuse("G1", `${sol(order.size)} SOL in one order, limit ${sol(l.maxOrderBase)} SOL`);
  if (order.price === null) return refuse("G6", "the guard only takes orders with a limit price");
  const devBps = (abs(order.price - oracle) * 10_000n) / oracle;
  if (devBps > BigInt(l.priceBandBps)) {
    return refuse("G6", `${(Number(devBps) / 100).toFixed(2)}% from the oracle price of $${usd(oracle)}, band ${(l.priceBandBps / 100).toFixed(2)}%`);
  }
  if (exit) return { accepted: true, rule: "G9", text: `Would pass: an exit that only shrinks the position (reduce-only), so the caps do not apply.` };
  const used = g.day === today ? g.dayNotional : 0n;
  const after = used + (order.size * oracle) / BASE;
  if (after > l.dailyNotionalCap) return refuse("G3", `${usd(after)} traded today, cap ${usd(l.dailyNotionalCap)}`);
  const cap = l.markets.find((m) => Number(m.marketIndex) === 0)?.maxExposureBase ?? 0n;
  let bids = pos.openBids, asks = pos.openAsks;
  if (dir > 0n) bids += order.size; else asks -= order.size;
  const worst = [abs(pos.base + bids), abs(pos.base + asks)].reduce((a, b) => (a > b ? a : b));
  if (worst > cap) return refuse("G4", `${sol(worst)} SOL at risk on this market, cap ${sol(cap)} SOL`);
  return { accepted: true, rule: null, text: `Would pass: inside every limit, so the guard would send it to Velocity, which then checks leverage against the account's equity.` };
}
