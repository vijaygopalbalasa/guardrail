// The sandbox server's transaction pieces, with no npm dependencies (the Vercel function runs without an install):
// the agent's order and cancel through the guard, the compute-unit limit, and Ed25519 signing with Node's own crypto.
// The owner's pause and cancel come from the stop page's builders (dashboard/setup-tx.js), unchanged.
// client/test/sandbox-tx.test.mjs checks every instruction here against @guardrail/client and @solana/web3.js.
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { b58encode, GUARD_PROGRAM_ID, VELOCITY_PROGRAM_ID } from "../dashboard/guard-view.js";
import { compileMessage, parseKey } from "../dashboard/setup-tx.js";

export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const tag = (name) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
const PLACE_PERP_ORDER = tag("place_perp_order");
const CANCEL_ORDER = tag("cancel_order");
const ORDER_TYPE_TAG = { market: 0, limit: 1, oracle: 4 };
const meta = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });

class W {
  constructor() { this.b = []; }
  u8(v) { this.b.push(v & 255); return this; }
  u16(v) { return this.u8(v).u8(v >> 8); }
  u32(v) { for (let i = 0; i < 4; i++) this.b.push((v >>> (8 * i)) & 255); return this; }
  u64(v) { let x = BigInt.asUintN(64, BigInt(v)); for (let i = 0; i < 8; i++) { this.b.push(Number(x & 255n)); x >>= 8n; } return this; }
  i64(v) { return this.u64(BigInt.asUintN(64, BigInt(v))); }
  opt(v, f) { if (v === undefined || v === null) return this.u8(0); this.u8(1); f(v); return this; }
  bytes(a) { for (const x of a) this.b.push(x); return this; }
  done() { return Uint8Array.from(this.b); }
}

/** Velocity's OrderParams as the guard reads them (the same bytes as encodeOrderParams in client/src/codec.ts). */
export function encodeOrderParams(o) {
  const w = new W();
  w.u8(ORDER_TYPE_TAG[o.orderType ?? "limit"]).u8(1).u8(o.side === "long" ? 0 : 1).u8(o.userOrderId ?? 0);
  w.u64(o.size).u64(o.price ?? 0n).u16(o.marketIndex ?? 0).u8(o.reduceOnly ? 1 : 0).u8(o.postOnly ? 1 : 0).u8(0);
  w.opt(o.maxTs, (x) => w.i64(x));
  w.u8(0); // trigger_price: None
  w.u8(0); // trigger_condition
  w.opt(o.oracleOffset, (x) => w.i64(x));
  w.u8(0).u8(0).u8(0); // auction duration, start, end: None
  w.u8(0).u8(0); // builder_idx, builder_fee_tenth_bps: None
  return w.done();
}

/** The accounts every agent call through the guard starts with (the client's tradeKeys), then the pricing accounts. */
function tradeKeys(agent, a, remaining) {
  return [meta(agent, true, false), meta(a.guard, false, true), meta(a.state, false, false), meta(a.velocityUser, false, true), meta(VELOCITY_PROGRAM_ID, false, false), ...remaining];
}

/** The agent's order through the guard. `a` = addressesFor(owner); `remaining` = pricingAccounts(...) for the active markets. */
export function placeOrderIx(agent, a, order, remaining) {
  return { programId: GUARD_PROGRAM_ID, keys: tradeKeys(agent, a, remaining), data: Uint8Array.from([...PLACE_PERP_ORDER, ...encodeOrderParams(order)]) };
}

/** The agent's cancel of one order the guard placed (always allowed, even while paused). */
export function agentCancelIx(agent, a, orderId, remaining) {
  return { programId: GUARD_PROGRAM_ID, keys: tradeKeys(agent, a, remaining), data: new W().bytes(CANCEL_ORDER).u8(1).u32(orderId).done() };
}

/** ComputeBudget SetComputeUnitLimit. */
export function computeUnitLimitIx(units) {
  return { programId: COMPUTE_BUDGET_PROGRAM, keys: [], data: new W().u8(2).u32(units).done() };
}

/** A 64-byte secret key (seed then public key) from the environment: base64, or a JSON array as solana-keygen writes. */
export function parseSecret(text) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  let bytes;
  try { bytes = t.startsWith("[") ? Uint8Array.from(JSON.parse(t)) : Uint8Array.from(Buffer.from(t, "base64")); } catch { return null; }
  return bytes.length === 64 ? bytes : null;
}

/** A signer from a 64-byte secret: the Node key object and the base58 public key, checked against the seed. */
export function signerFromSecret(secret) {
  const s = Uint8Array.from(secret);
  if (s.length !== 64) throw new Error("a secret key has 64 bytes");
  // PKCS#8 for an Ed25519 seed: a fixed 16-byte header, then the 32-byte seed.
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), s.subarray(0, 32)]);
  const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const pub = createPublicKey(privateKey).export({ format: "jwk" }).x;
  if (pub !== Buffer.from(s.subarray(32)).toString("base64url")) throw new Error("the secret key's public half does not match its seed");
  return { publicKey: b58encode(s.subarray(32)), privateKey };
}

/** The signed wire transaction (legacy), with `signer` as the fee payer and only signer. Returns { tx, signature }. */
export function signedTransaction(signer, ixs, recentBlockhash) {
  if (!parseKey(recentBlockhash)) throw new Error("bad blockhash");
  const { message, signers } = compileMessage(signer.publicKey, ixs, recentBlockhash);
  if (signers.length !== 1 || signers[0] !== signer.publicKey) throw new Error("the sandbox signs with one key per transaction");
  const sig = new Uint8Array(sign(null, message, signer.privateKey));
  const tx = new Uint8Array(1 + 64 + message.length);
  tx[0] = 1;
  tx.set(sig, 1);
  tx.set(message, 65);
  if (tx.length > 1232) throw new Error(`transaction is ${tx.length} bytes, over the 1,232 byte limit`);
  return { tx, signature: b58encode(sig) };
}
