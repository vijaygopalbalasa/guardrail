// The product page's "try an order" preview: the guard's own checks, in the program's order, on this guard's live limits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOrder, preview } from "../../dashboard/preview.js";

const g = {
  paused: false,
  limits: { maxOrderBase: 4_000_000_000n, markets: [{ marketIndex: 0, maxExposureBase: 6_000_000_000n }], dailyNotionalCap: 1_200_000_000n, priceBandBps: 200, maxLeverageBps: 20_000 },
  day: 20_425n, dayNotional: 0n,
};
const today = 20_425n;
const flat = { base: 0n, openBids: 0n, openAsks: 0n };
const oracle = 140_000_000n; // $140

test("parse: buy/sell, size in SOL, optional price; anything else is a plain error", () => {
  assert.deepEqual(parseOrder("buy 16 SOL at 140"), { side: "long", size: 16_000_000_000n, price: 140_000_000n });
  assert.deepEqual(parseOrder("Sell 0.5 sol @ 139.25"), { side: "short", size: 500_000_000n, price: 139_250_000n });
  assert.deepEqual(parseOrder("buy 2"), { side: "long", size: 2_000_000_000n, price: null });
  assert.match(parseOrder("hello").error, /Try "buy 2 SOL at" a price near the oracle/);
  assert.match(parseOrder("buy 0 SOL").error, /more than 0/);
});

test("G1 order size comes first", () => {
  const v = preview(g, today, flat, oracle, parseOrder("buy 16 SOL at 140"));
  assert.equal(v.accepted, false); assert.equal(v.rule, "G1");
  assert.match(v.text, /16 SOL in one order, limit 4 SOL/);
});

test("no price = refused by the band (the guard needs a worst price)", () => {
  const v = preview(g, today, flat, oracle, parseOrder("buy 2"));
  assert.equal(v.rule, "G6"); assert.match(v.text, /the guard only takes orders with a limit price/);
});

test("G6 price band: 3% above the oracle with a 2% band is refused; 1% is not", () => {
  assert.equal(preview(g, today, flat, oracle, parseOrder("buy 2 SOL at 144.2")).rule, "G6");
  assert.equal(preview(g, today, flat, oracle, parseOrder("buy 2 SOL at 141.4")).accepted, true);
});

test("G3 daily notional at the oracle price, counting what was traded today only", () => {
  const busy = { ...g, dayNotional: 1_000_000_000n };
  const v = preview(busy, today, flat, oracle, parseOrder("buy 2 SOL at 140"));
  assert.equal(v.rule, "G3"); assert.match(v.text, /1,280 traded today, cap 1,200/);
  assert.equal(preview(busy, today + 1n, flat, oracle, parseOrder("buy 2 SOL at 140")).accepted, true, "a new UTC day starts at 0");
});

test("G4 worst-case exposure counts the position and resting orders on the same side", () => {
  const resting = { base: 0n, openBids: 4_000_000_000n, openAsks: 0n };
  const v = preview(g, today, resting, oracle, parseOrder("buy 3 SOL at 140"));
  assert.equal(v.rule, "G4"); assert.match(v.text, /7 SOL at risk on this market, cap 6 SOL/);
  assert.equal(preview(g, today, resting, oracle, parseOrder("buy 2 SOL at 140")).accepted, true);
});

test("an exit that shrinks a long is not stopped by G4", () => {
  const long = { base: 6_000_000_000n, openBids: 0n, openAsks: 0n };
  assert.equal(preview(g, today, long, oracle, parseOrder("sell 3 SOL at 140")).accepted, true);
});

test("paused: new risk is refused (G7), an exit still passes", () => {
  const p = { ...g, paused: true };
  assert.equal(preview(p, today, flat, oracle, parseOrder("buy 1 SOL at 140")).rule, "G7");
  const long = { base: 2_000_000_000n, openBids: 0n, openAsks: 0n };
  assert.equal(preview(p, today, long, oracle, parseOrder("sell 1 SOL at 140")).accepted, true);
});
