// A pretend Solana devnet for the sandbox handler's tests: a JSON-RPC `fetch` holding one guard's state. It decodes the
// transactions the handler sends, checks their signatures, applies set_paused, the agent's order and cancel, and Velocity's
// cancel_orders_by_ids the way the program does for the cases the sandbox uses, and writes the same log lines and
// OrderChecked event the real program writes (compare notes/watch-e2e-devnet.txt). Failures can be injected per method.
import { createHash, createPublicKey, verify, randomBytes } from "node:crypto";
import { b58decode, b58encode, GUARD_PROGRAM_ID, VELOCITY_PROGRAM_ID } from "../../dashboard/guard-view.js";
import { addressesFor } from "../../dashboard/setup-tx.js";
import { DEVNET_GENESIS } from "../chain.mjs";

const tag = (name) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8).toString("hex");
const TAGS = { setPaused: tag("set_paused"), place: tag("place_perp_order"), cancel: tag("cancel_order") };
const CANCEL_BY_IDS = Buffer.from([134, 19, 144, 165, 94, 240, 210, 94]).toString("hex");
const fixedKey = (label) => b58encode(createHash("sha256").update(label).digest());
export const ORACLE = fixedKey("fake SOL oracle");
export const USDT_ORACLE = fixedKey("fake USDT oracle");
const BUDGET = "ComputeBudget111111111111111111111111111111";

class W {
  constructor() { this.b = []; }
  u8(v) { this.b.push(v & 255); return this; }
  u16(v) { return this.u8(v).u8(v >> 8); }
  u32(v) { for (let i = 0; i < 4; i++) this.b.push((v >>> (8 * i)) & 255); return this; }
  u64(v) { let x = BigInt.asUintN(64, BigInt(v)); for (let i = 0; i < 8; i++) { this.b.push(Number(x & 255n)); x >>= 8n; } return this; }
  i128(v) { const x = BigInt.asUintN(128, BigInt(v)); return this.u64(x & ((1n << 64n) - 1n)).u64(x >> 64n); }
  key(k) { return this.bytes(b58decode(k)); }
  bytes(a) { for (const x of a) this.b.push(x); return this; }
  zeros(n) { for (let i = 0; i < n; i++) this.b.push(0); return this; }
  done() { return Buffer.from(this.b); }
}

/** The Guard account bytes, in the layout decodeGuard reads (dashboard/guard-view.js). */
function encodeGuard(s, a) {
  const w = new W().bytes(Buffer.from("36bb5489c00f4af8", "hex")).key(s.owner).key(a.velocityUser).key(s.agent).u8(s.paused ? 1 : 0);
  w.u64(s.limits.maxOrderBase).u16(0).u64(s.limits.exposure);
  for (let i = 1; i < 8; i++) w.u16(0).u64(0);
  w.u8(18).u64(1_200_000_000n).u32(20_000).u32(200).u64(100_000_000n).u64(100_000_000n).u64(0);
  w.u64(s.day).u64(s.dayNotional).u8(255).u64(s.accepted);
  for (const k of ["G1", "G2", "G3", "G4", "G5", "G6", "G7"]) w.u64(s.refused[k]);
  const lr = s.lastRefusal;
  w.u8(lr.rule).u32(lr.reason).i128(lr.value).i128(lr.cap).u64(lr.slot);
  for (let i = 0; i < 32; i++) w.u32(s.placed[i] ?? 0);
  w.u8(0).u64(s.cancels).u64(0).zeros(8 * 45);
  w.u64(50_000_000n).u64(s.day).u64(0).u64(0).u64(0).zeros(45 + 8 + 8 + 1).key(s.owner);
  return w.done();
}

/** The Velocity user: zeros except the open orders (id at +80, market at +84, open flag at +86, side at +91). */
function encodeUser(s) {
  const d = Buffer.alloc(4496);
  s.orders.forEach((o, i) => {
    const at = 1064 + i * 104;
    d.writeBigUInt64LE(o.price, at + 8); d.writeBigUInt64LE(o.size, at + 16);
    d.writeUInt32LE(o.id, at + 80); d.writeUInt16LE(0, at + 84); d[at + 86] = 1; d[at + 91] = 0;
  });
  // Open bids on SOL-PERP so the position slot reads as active, as Velocity keeps it.
  const bids = s.orders.reduce((n, o) => n + o.size, 0n);
  if (bids) { d.writeBigInt64LE(bids, 424 + 40); d.writeUInt16LE(0, 424 + 76); }
  return d;
}

const market = (oracle, at, len) => { const d = Buffer.alloc(len); d.set(b58decode(oracle), at); return d; };
function oracleAccount(price) { const d = Buffer.alloc(64); d.writeBigInt64LE(price, 8); d.writeBigUInt64LE(1n, 24); d.writeInt32LE(-6, 32); return d; }

function event(guard, accepted, rule, size, value, cap, reason) {
  return new W().bytes(Buffer.from("5e423129c86171fa", "hex")).key(guard).u8(accepted ? 1 : 0).u8(rule).u16(0).u8(0).u64(size).u8(0).i128(value).i128(cap).u32(reason).done().toString("base64");
}

/** Reads a legacy wire transaction: signatures, the signed message, account keys and instructions. */
function parseTx(buf) {
  let o = 0;
  const cu16 = () => { let v = 0, s = 0, b; do { b = buf[o++]; v |= (b & 0x7f) << s; s += 7; } while (b & 0x80); return v; };
  const nSig = cu16();
  const sigs = []; for (let i = 0; i < nSig; i++) { sigs.push(buf.subarray(o, o + 64)); o += 64; }
  const message = buf.subarray(o);
  const nReq = buf[o]; o += 3;
  const nKeys = cu16();
  const keys = []; for (let i = 0; i < nKeys; i++) { keys.push(b58encode(buf.subarray(o, o + 32))); o += 32; }
  o += 32; // blockhash
  const nIx = cu16();
  const ixs = [];
  for (let i = 0; i < nIx; i++) {
    const programIdIndex = buf[o++];
    const accounts = []; const na = cu16(); for (let j = 0; j < na; j++) accounts.push(buf[o++]);
    const nd = cu16(); const data = buf.subarray(o, o + nd); o += nd;
    ixs.push({ programIdIndex, accounts, data });
  }
  return { sigs, message, nReq, keys, ixs };
}

const sigOk = (message, sig, key) => verify(null, message, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(b58decode(key)).toString("base64url") }, format: "jwk" }), sig);

/**
 * fakeDevnet({ owner, agent, clock }) -> { fetchImpl, state, calls, sent }.
 * `clock.t` is the test's time in ms (the handler's `now`); block times follow it.
 * state.fail: { down, http429: n, sendError, hold: { reached(), until }, cancelNoop, txErr, noEvent, mismatch, noLogs, statusNever, sigsError, genesis, failIf(tx) }.
 */
export async function fakeDevnet({ owner, agent, clock, oraclePrice = 91_390_000n }) {
  const a = await addressesFor(owner);
  const s = {
    owner, agent, paused: false, day: BigInt(Math.floor(clock.t / 86_400_000)), dayNotional: 0n, accepted: 0n, cancels: 0n,
    limits: { maxOrderBase: 4_000_000_000n, exposure: 6_000_000_000n },
    refused: { G1: 0n, G2: 0n, G3: 0n, G4: 0n, G5: 0n, G6: 0n, G7: 0n }, lastRefusal: { rule: 0, reason: 0, value: 0n, cap: 0n, slot: 0n },
    placed: [], orders: [], nextId: 100, slot: 5000, balances: { [owner]: 300_000_000, [agent]: 50_000_000 },
    txs: new Map(), fail: {},
  };
  const calls = [];
  const sent = [];
  const accounts = () => ({
    [a.guard]: { owner: GUARD_PROGRAM_ID, data: encodeGuard(s, a) },
    [a.velocityUser]: { owner: VELOCITY_PROGRAM_ID, data: encodeUser(s) },
    [a.spot0]: { owner: VELOCITY_PROGRAM_ID, data: market(USDT_ORACLE, 40, 1064) },
    [a.perp0]: { owner: VELOCITY_PROGRAM_ID, data: market(ORACLE, 312, 1560) },
    [ORACLE]: { owner: VELOCITY_PROGRAM_ID, data: oracleAccount(oraclePrice) },
    [owner]: { owner: "11111111111111111111111111111111", data: Buffer.alloc(0) },
    [agent]: { owner: "11111111111111111111111111111111", data: Buffer.alloc(0) },
  });
  const view = (k, acc) => (acc ? { owner: acc.owner, lamports: s.balances[k] ?? 2_039_280, data: [Buffer.from(acc.data).toString("base64"), "base64"], executable: false } : null);

  function refuse(rule, value, cap, reason, msg, size, logs) {
    s.refused[`G${rule}`] += 1n;
    s.lastRefusal = { rule, reason, value, cap, slot: BigInt(s.slot) };
    logs.push(`Program log: guard REFUSED (rule ${s.fail.mismatch ? rule + 5 : rule}): ${msg} (value ${value}, cap ${cap})`);
    if (!s.fail.noEvent) logs.push(`Program data: ${event(a.guard, false, rule, size, value, cap, reason)}`);
  }

  /** Applies one transaction the way the programs would; returns its logs. Throws { preflight } for a simulation error. */
  function apply(t) {
    const logs = [];
    const signer = (i) => i < t.nReq;
    for (const ix of t.ixs) {
      const prog = t.keys[ix.programIdIndex];
      const d = Buffer.from(ix.data);
      const tg = d.subarray(0, 8).toString("hex");
      logs.push(`Program ${prog} invoke [1]`);
      if (prog === BUDGET) { logs.push(`Program ${prog} success`); continue; }
      if (prog === GUARD_PROGRAM_ID && tg === TAGS.setPaused) {
        if (t.keys[ix.accounts[0]] !== owner || !signer(ix.accounts[0]) || t.keys[ix.accounts[1]] !== a.guard) throw { preflight: "custom program error: 0x177a" };
        s.paused = d[8] === 1;
        logs.push("Program log: Instruction: SetPaused", `Program log: guard: paused = ${s.paused}`);
      } else if (prog === GUARD_PROGRAM_ID && tg === TAGS.place) {
        if (t.keys[ix.accounts[0]] !== agent || !signer(ix.accounts[0])) throw { preflight: "custom program error: 0x177b" };
        const size = d.readBigUInt64LE(12), price = d.readBigUInt64LE(20);
        logs.push("Program log: Instruction: PlacePerpOrder");
        if (s.paused) refuse(7, 1n, 0n, 6009, "G7: guard is paused", size, logs);
        else if (size > s.limits.maxOrderBase) refuse(1, size, s.limits.maxOrderBase, 6000, "G1: order size exceeds the owner's limit", size, logs);
        else {
          const id = s.nextId++;
          s.orders.push({ id, size, price }); s.placed.push(id); s.accepted += 1n;
          if (!s.fail.noEvent) logs.push(`Program data: ${event(a.guard, true, 0, size, 0n, 20_000n, 0)}`);
          logs.push(`Program log: guard: order accepted, size ${size} market 0`);
        }
      } else if (prog === GUARD_PROGRAM_ID && tg === TAGS.cancel) {
        const id = d.readUInt32LE(9);
        logs.push("Program log: Instruction: CancelOrder");
        if (s.placed.includes(id)) { s.orders = s.orders.filter((o) => o.id !== id); s.placed = s.placed.filter((x) => x !== id); s.cancels += 1n; logs.push(`Program log: guard: cancel ${id} forwarded`); }
        else logs.push(`Program log: guard REFUSED cancel Some(${id}): only orders the guard placed can be cancelled by id`);
      } else if (prog === VELOCITY_PROGRAM_ID && tg === CANCEL_BY_IDS) {
        if (t.keys[ix.accounts[2]] !== owner || !signer(ix.accounts[2])) throw { preflight: "custom program error: 0x1770" };
        const n = d.readUInt32LE(8);
        const ids = Array.from({ length: n }, (_, i) => d.readUInt32LE(12 + 4 * i));
        if (!s.fail.cancelNoop) s.orders = s.orders.filter((o) => !ids.includes(o.id));
        logs.push("Program log: Instruction: CancelOrdersByIds");
      } else throw { preflight: `unknown instruction for ${prog}` };
      logs.push(`Program ${prog} consumed 32022 of 799848 compute units`, `Program ${prog} success`);
    }
    return logs;
  }

  async function handle(method, params) {
    const f = s.fail;
    switch (method) {
      case "getGenesisHash": return f.genesis ?? DEVNET_GENESIS;
      case "getMultipleAccounts": {
        if (params[1]?.minContextSlot > s.slot) throw { code: -32016, message: "Minimum context slot has not been reached" };
        const all = accounts();
        return { context: { slot: s.slot }, value: params[0].map((k) => view(k, all[k])) };
      }
      case "getLatestBlockhash": return { context: { slot: s.slot }, value: { blockhash: b58encode(randomBytes(32)), lastValidBlockHeight: s.slot + 150 } };
      case "sendTransaction": {
        // A held send: the test learns it got this far (reached) and decides when it goes on (until, or never).
        if (f.hold) { const h = f.hold; f.hold = null; h.reached(); await h.until; }
        const t = parseTx(Buffer.from(params[0], "base64"));
        if (!t.sigs.every((sg, i) => sigOk(t.message, sg, t.keys[i]))) throw { code: -32003, message: "Transaction signature verification failure" };
        if (f.sendError) throw { code: -32002, message: "Transaction simulation failed: Error processing Instruction 1: custom program error: 0x1", data: { logs: ["Program log: simulated failure"] } };
        if (f.failIf?.(t)) throw { code: -32002, message: "Transaction simulation failed: Error processing Instruction 1: custom program error: 0x1774", data: { logs: [] } };
        const signature = b58encode(t.sigs[0]);
        let logs;
        try { logs = apply(t); } catch (e) { if (e.preflight) throw { code: -32002, message: `Transaction simulation failed: ${e.preflight}`, data: { logs: [] } }; throw e; }
        s.slot += 2;
        const rec = { slot: s.slot, blockTime: Math.floor(clock.t / 1000), logs, err: f.txErr ? { InstructionError: [1, { Custom: 1 }] } : null, keys: t.keys, ixs: t.ixs, signature };
        s.txs.set(signature, rec);
        sent.push({ signature, keys: t.keys, accounts: t.ixs.map((ix) => ix.accounts.map((i) => t.keys[i])), programs: t.ixs.map((ix) => t.keys[ix.programIdIndex]), tags: t.ixs.map((ix) => Buffer.from(ix.data).subarray(0, 8).toString("hex")), data: t.ixs.map((ix) => Buffer.from(ix.data)), signer: t.keys[0], logs });
        return signature;
      }
      case "getSignatureStatuses": {
        const rec = s.txs.get(params[0][0]);
        return { context: { slot: s.slot }, value: [rec && !f.statusNever ? { slot: rec.slot, confirmations: 1, err: rec.err, confirmationStatus: "confirmed" } : null] };
      }
      case "getTransaction": {
        const rec = s.txs.get(params[0]);
        if (!rec || f.noLogs) return null;
        return {
          slot: rec.slot, blockTime: rec.blockTime,
          meta: { err: rec.err, fee: 5000, logMessages: rec.logs },
          transaction: { signatures: [rec.signature], message: { accountKeys: rec.keys, instructions: rec.ixs.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: ix.accounts, data: b58encode(ix.data) })) } },
        };
      }
      case "getSignaturesForAddress": {
        if (f.sigsError) throw { code: -32005, message: "Node is behind" };
        return [...s.txs.values()].filter((r) => r.keys.includes(params[0])).sort((x, y) => y.slot - x.slot).slice(0, params[1]?.limit ?? 1000)
          .map((r) => ({ signature: r.signature, slot: r.slot, blockTime: r.blockTime, err: r.err, confirmationStatus: "confirmed" }));
      }
      default: throw { code: -32601, message: `Method not found: ${method}` };
    }
  }

  async function fetchImpl(url, init) {
    const req = JSON.parse(init.body);
    calls.push(req.method);
    if (s.fail.down) throw new TypeError("fetch failed");
    if (s.fail.http429 > 0) { s.fail.http429 -= 1; return { status: 429, ok: false, json: async () => ({}) }; }
    let result;
    try { result = await handle(req.method, req.params); }
    catch (e) { if (e && e.code) return { status: 200, ok: true, json: async () => ({ jsonrpc: "2.0", id: req.id, error: e }) }; throw e; }
    return { status: 200, ok: true, json: async () => ({ jsonrpc: "2.0", id: req.id, result }) };
  }

  /** Adds a pause the owner signed `agoMs` before now (a past transaction in the owner's history). */
  function pastPause(agoMs, paused = true) {
    s.paused = paused;
    const signature = b58encode(randomBytes(64));
    s.slot += 2;
    const data = Buffer.from(TAGS.setPaused + (paused ? "01" : "00"), "hex");
    s.txs.set(signature, { slot: s.slot, blockTime: Math.floor((clock.t - agoMs) / 1000), logs: [`Program ${GUARD_PROGRAM_ID} invoke [1]`, `Program log: guard: paused = ${paused}`, `Program ${GUARD_PROGRAM_ID} success`], err: null, keys: [owner, a.guard, GUARD_PROGRAM_ID], ixs: [{ programIdIndex: 2, accounts: [0, 1], data }], signature });
    return signature;
  }

  return { fetchImpl, state: s, calls, sent, guard: a.guard, address: a, pastPause };
}
