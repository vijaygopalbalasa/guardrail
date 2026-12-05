// Devnet reads and writes for the sandbox server, with no npm dependencies. Every write is confirmed and its logs are read
// back before anything is said about it; a read that fails is reported as failed, never guessed.
import { b58encode, checkedGuard, checkedVelocityUser, decodeEvents, GUARD_PROGRAM_ID, VELOCITY_PROGRAM_ID } from "../dashboard/guard-view.js";
import { activeMarkets, addressesFor, perpMarketAddress, pricingAccounts, setPausedIx } from "../dashboard/setup-tx.js";
import { signedTransaction } from "./tx.mjs";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MIN_CONTEXT_SLOT_NOT_REACHED = -32016;

export class ChainError extends Error {
  constructor(message, extra = {}) { super(message); this.name = "ChainError"; Object.assign(this, extra); }
}

/** JSON-RPC over fetch. Retries rate limits, 5xx and network errors; a JSON-RPC error is returned at once (with its logs). */
export function rpcClient(url, { fetchImpl = fetch, sleep, attempts = 4, timeoutMs = 12_000 } = {}) {
  let id = 0;
  return async function rpc(method, params) {
    let last = "";
    for (let i = 1; i <= attempts; i++) {
      if (i > 1) await sleep(600 * (i - 1));
      let res;
      try {
        res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(timeoutMs) });
      } catch (e) { last = e?.name === "TimeoutError" ? "timed out" : "network error"; continue; }
      if (res.status === 429 || res.status >= 500) { last = res.status === 429 ? "rate limited" : `HTTP ${res.status}`; continue; }
      let body;
      try { body = await res.json(); } catch { last = `unreadable reply (HTTP ${res.status})`; continue; }
      if (body?.error) throw new ChainError(`${method}: ${body.error.message}`, { rpcCode: body.error.code, logs: body.error.data?.logs ?? [] });
      return body?.result;
    }
    throw new ChainError(`Solana devnet did not answer ${method} (${last})`, { unreachable: true });
  };
}

/** Log lines from one program's own frames that start with `prefix` (after "Program log: "), the frames tracked by depth. */
function programWords(logs, programId, prefix) {
  const out = [];
  const stack = [];
  for (const l of logs ?? []) {
    const inv = /^Program (\w+) invoke \[(\d+)\]$/.exec(l);
    if (inv) { stack.length = Number(inv[2]) - 1; stack.push(inv[1]); continue; }
    const end = /^Program (\w+) (success|failed)/.exec(l);
    if (end) { if (stack[stack.length - 1] === end[1]) stack.pop(); continue; }
    if (stack[stack.length - 1] === programId && l.startsWith(`Program log: ${prefix}`)) out.push(l.slice("Program log: ".length));
  }
  return out;
}

/** The guard program's own log lines ("guard REFUSED (rule 1): ..."), from the guard program's frames only. */
export const guardWords = (logs, programId = GUARD_PROGRAM_ID) => programWords(logs, programId, "guard");

/** Velocity's own instruction lines ("Instruction: CancelOrdersByIds"), from Velocity's frames only. */
export const velocityWords = (logs) => programWords(logs, VELOCITY_PROGRAM_ID, "Instruction:");

/**
 * The guard's verdict on one order, read from the transaction's logs: exactly one OrderChecked event for this guard, from
 * the guard program's own frame, agreeing with the guard's own log line. Anything else is an error, never a verdict.
 */
export function orderVerdict(logs, guard) {
  const events = decodeEvents(logs, guard);
  if (events.length !== 1) throw new ChainError(`expected the guard's verdict (one OrderChecked event) in the transaction's logs, found ${events.length}`, { logs });
  const e = events[0];
  const words = guardWords(logs);
  const said = e.accepted ? words.some((w) => w.startsWith("guard: order accepted")) : words.some((w) => w.startsWith(`guard REFUSED (rule ${e.rule})`));
  if (!said) throw new ChainError("the guard's event and its own log line disagree", { logs });
  return e;
}

/** The pause state the transaction's logs say the guard set, or an error if the guard did not say it. */
export function pausedSaid(logs, paused) {
  if (!guardWords(logs).includes(`guard: paused = ${paused}`)) throw new ChainError(`the transaction's logs do not show the guard saying "paused = ${paused}"`, { logs });
}

const fromB64 = (s) => Uint8Array.from(Buffer.from(s, "base64"));
const toInfo = (v) => (v ? { owner: v.owner, lamports: v.lamports, data: fromB64(v.data[0]) } : null);
// set_paused(true) and set_paused(false) instruction data, base58 as getTransaction returns it.
const PAUSE_DATA = { true: b58encode(setPausedIx(GUARD_PROGRAM_ID, GUARD_PROGRAM_ID, true).data), false: b58encode(setPausedIx(GUARD_PROGRAM_ID, GUARD_PROGRAM_ID, false).data) };

/** Reads and writes for one owner's guard on devnet. `rpc` from rpcClient. */
export function devnetChain({ rpc, sleep }) {
  async function multiple(addresses, minContextSlot) {
    const cfg = { encoding: "base64", commitment: "confirmed" };
    if (minContextSlot) cfg.minContextSlot = minContextSlot;
    for (let i = 0; ; i++) {
      try { return (await rpc("getMultipleAccounts", [addresses, cfg])).value.map(toInfo); }
      catch (e) { if (e.rpcCode !== MIN_CONTEXT_SLOT_NOT_REACHED || i >= 10) throw e; await sleep(400); }
    }
  }

  /**
   * Everything an action needs: the guard (checked: owned by the guard program, this owner's, this agent's), the Velocity
   * account, the pricing accounts every guard call must carry, the SOL oracle price (1e6) and the two fee balances.
   * `minContextSlot`: read at or after this slot (after a transaction, so the read includes it).
   */
  async function load(owner, agent, minContextSlot) {
    const a = await addressesFor(owner);
    const [gi, ui, si, pi, oi, ai] = await multiple([a.guard, a.velocityUser, a.spot0, a.perp0, owner, agent], minContextSlot);
    let guard, user;
    try { guard = checkedGuard(gi); user = checkedVelocityUser(ui); } catch (e) { throw new ChainError(`the sandbox guard could not be read (${e.message})`); }
    if (guard.owner !== owner || guard.agent !== agent || guard.velocityUser !== a.velocityUser) throw new ChainError("the sandbox guard on devnet does not match this server's keys", { misconfigured: true });
    if (!si || si.owner !== VELOCITY_PROGRAM_ID || !pi || pi.owner !== VELOCITY_PROGRAM_ID) throw new ChainError("Velocity's market accounts could not be read");
    const perps = [{ address: a.perp0, data: pi.data }];
    for (const m of activeMarkets(ui?.data ?? null, 0).slice(1)) {
      const address = await perpMarketAddress(m);
      const [mi] = await multiple([address]);
      if (!mi || mi.owner !== VELOCITY_PROGRAM_ID) throw new ChainError(`Velocity's market ${m} could not be read`);
      perps.push({ address, data: mi.data });
    }
    const [o] = await multiple([b58encode(pi.data.subarray(312, 344))]);
    if (!o || o.owner !== VELOCITY_PROGRAM_ID || o.data.length < 48) throw new ChainError("the SOL oracle could not be read");
    const v = new DataView(o.data.buffer, o.data.byteOffset, o.data.byteLength);
    const raw = v.getBigInt64(8, true), shift = v.getInt32(32, true) + 6;
    const oracle = shift >= 0 ? raw * 10n ** BigInt(shift) : raw / 10n ** BigInt(-shift);
    if (oracle <= 0n) throw new ChainError("the SOL oracle has no price");
    return { a, guard, user, remaining: pricingAccounts(a.spot0, si.data, perps), oracle, balances: { owner: oi?.lamports ?? 0, agent: ai?.lamports ?? 0 } };
  }

  /**
   * Signs and sends one transaction, waits for devnet to confirm it, and reads its logs back.
   * Throws a ChainError (with the signature when one exists) unless the transaction is confirmed, succeeded and its logs
   * were read. Returns { signature, slot, blockTime, logs }.
   */
  async function send(ixs, signer) {
    const { value: bh } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
    const { tx, signature } = signedTransaction(signer, ixs, bh.blockhash);
    try {
      await rpc("sendTransaction", [Buffer.from(tx).toString("base64"), { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 5 }]);
    } catch (e) {
      if (e.unreachable) throw new ChainError(`${e.message}; the transaction may not have been sent`, { signature, maybeSent: true });
      throw new ChainError(`devnet refused the transaction before it landed: ${e.message}`, { logs: e.logs ?? [] });
    }
    let status = null, got = null;
    try {
      for (let i = 0; i < 40 && !status; i++) {
        await sleep(i === 0 ? 400 : 750);
        const st = (await rpc("getSignatureStatuses", [[signature]])).value[0];
        if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) status = st;
      }
      if (!status) throw new ChainError("sent, but devnet has not confirmed it yet; check the explorer before trusting it", { signature, maybeSent: true });
      for (let i = 0; i < 12 && !got; i++) {
        got = await rpc("getTransaction", [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
        if (!got) await sleep(500);
      }
    } catch (e) {
      if (e.signature) throw e;
      throw new ChainError(`sent, but then ${e.message}; check the explorer before trusting it`, { signature, maybeSent: true });
    }
    if (!got) throw new ChainError("confirmed, but its logs could not be read back from devnet", { signature });
    const logs = got.meta?.logMessages ?? [];
    if (status.err || got.meta?.err) throw new ChainError("the transaction failed on devnet", { signature, logs });
    return { signature, slot: got.slot, blockTime: got.blockTime ?? null, logs };
  }

  /**
   * The owner's latest set_paused for this guard among its last 25 transactions: { paused, at (ms), signature }, or null
   * when none is found (then nobody can say when the guard was paused). Only the owner can pause, so its own
   * transactions hold every pause and resume.
   */
  async function lastPause(owner, guard) {
    const sigs = await rpc("getSignaturesForAddress", [owner, { limit: 25, commitment: "confirmed" }]);
    for (const s of sigs) {
      if (s.err) continue;
      const tx = await rpc("getTransaction", [s.signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
      if (!tx || tx.meta?.err) continue;
      const keys = tx.transaction.message.accountKeys;
      for (const ix of tx.transaction.message.instructions) {
        if (keys[ix.programIdIndex] !== GUARD_PROGRAM_ID || keys[ix.accounts[0]] !== owner || keys[ix.accounts[1]] !== guard) continue;
        const paused = ix.data === PAUSE_DATA.true ? true : ix.data === PAUSE_DATA.false ? false : null;
        if (paused === null) continue;
        const t = s.blockTime ?? tx.blockTime;
        return { paused, at: t ? t * 1000 : null, signature: s.signature };
      }
    }
    return null;
  }

  return { load, send, lastPause, rpc };
}
