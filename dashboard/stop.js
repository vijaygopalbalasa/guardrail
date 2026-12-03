// One-tap pause/resume for a guard's owner, opened from a Guardrail Watch alert on a phone.
// Reads the guard on devnet, connects a Wallet Standard wallet (Phantom, Solflare, Backpack, including their in-app
// browsers), checks it is the guard's owner, and sends set_paused. Rendering uses DOM APIs and textContent only.
import { checkedGuard, checkedVelocityUser, REASONS } from "./guard-view.js?v=36";
import { measure } from "./render.js?v=36";
import { parseKey, setupRpc, setPausedIx, cancelOrdersByIdsIx, addressesFor, activeMarkets, perpMarketAddress, pricingAccounts, unsignedTransaction, firstSignature } from "./setup-tx.js?v=39";
import { stopPlan, walletDeepLinks, agentOrderIds } from "./stop-logic.js?v=5";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const RPC = setupRpc(params.get("rpc"));
const GUARD = params.get("guard");
const CLUSTER_Q = RPC === "https://api.devnet.solana.com" ? "?cluster=devnet" : `?cluster=custom&customUrl=${encodeURIComponent(RPC ?? "")}`;
const state = { guard: null, user: null, userU8: null, wallet: null, account: null, owner: null, busy: false };

const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) if (k === "className") e.className = v; else e.setAttribute(k, v);
  for (const c of kids) if (c !== null && c !== undefined) e.append(typeof c === "string" ? document.createTextNode(c) : c);
  return e;
};
const say = (text) => { $("status").textContent = text; };
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (u8) => { let s = ""; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };

async function rpc(method, p) {
  for (let i = 1; ; i++) {
    let j = null;
    try { const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: p }) }); j = r.status === 429 ? null : await r.json(); }
    catch (e) { if (i >= 5) throw e; }
    if (!j && i < 5) { await new Promise((r) => setTimeout(r, 1200 * i)); continue; }
    if (!j) throw new Error("the devnet RPC is busy; try again in a minute");
    if (j.error) throw Object.assign(new Error(j.error.message), { logs: j.error.data?.logs ?? [] });
    return j.result;
  }
}

async function info(address) {
  const r = await rpc("getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
  return r.value ? { owner: r.value.owner, data: fromB64(r.value.data[0]) } : null;
}
async function readGuard() {
  state.guard = checkedGuard(await info(GUARD));
  const u = await info(state.guard.velocityUser);
  state.user = checkedVelocityUser(u);
  state.userU8 = u?.data ?? null;
  render();
}

const short = (k) => `${k.slice(0, 4)}...${k.slice(-4)}`;
const RULE_LABEL = { 1: "G1 order size", 2: "G2 order shape", 3: "G3 daily notional", 4: "G4 exposure", 5: "G5 leverage", 6: "G6 price band", 7: "G7 paused", 10: "G10 daily loss" };
function addrLink(kind, key) {
  return el("a", { href: `https://explorer.solana.com/${kind}/${key}${CLUSTER_Q}`, target: "_blank", rel: "noopener noreferrer", title: key }, short(key));
}
function render() {
  const g = state.guard;
  $("guard-box").hidden = false;
  document.body.classList.toggle("is-paused", g.paused);
  $("state").textContent = g.paused ? "Agent paused" : "Agent trading";
  $("state-note").textContent = g.paused ? "New orders are refused on chain until you resume. Exits and cancels still pass." : "Orders pass only inside your limits. Anything else is refused on chain.";
  const lr = g.lastRefusal;
  const refusedTotal = Object.values(g.refused).reduce((a, b) => a + Number(b), 0);
  const agentOrders = agentOrderIds(g, state.user).length;
  const ownOrders = (state.user?.orders.length ?? 0) - agentOrders;
  const stat = (n, label) => el("div", { className: "stat" }, el("span", { className: "stat-n" }, String(n)), el("span", { className: "stat-l" }, label));
  $("stats").replaceChildren(stat(refusedTotal, "refused on chain"), stat(String(g.acceptedCount), "accepted"), stat(agentOrders, "agent orders open"));
  const last = Number(lr.rule) ? [el("p", { className: "last-rule" }, RULE_LABEL[Number(lr.rule)] ?? `rule ${lr.rule}`), el("p", { className: "last-why" }, measure(Number(lr.rule), lr.value, lr.cap, Number(lr.reason)) || REASONS[Number(lr.reason)] || "")] : [el("p", { className: "last-why" }, "No refusals yet.")];
  $("last").replaceChildren(el("p", { className: "last-head" }, "Last refusal"), ...last);
  $("facts").replaceChildren(
    el("dt", {}, "Guard"), el("dd", {}, addrLink("address", GUARD)),
    el("dt", {}, "Owner"), el("dd", {}, addrLink("address", g.owner)),
    el("dt", {}, "Your own open orders"), el("dd", {}, `${ownOrders} (never cancelled here)`),
  );
  renderAction();
}

function renderAction() {
  const plan = stopPlan({ guard: state.guard, connected: state.owner, openOrders: agentOrderIds(state.guard, state.user).length });
  const box = $("wallets");
  if (plan.kind === "connect") {
    box.replaceChildren(...(wallets.length < 2 ? [wallets[0] ?? null] : wallets).map((w) => {
      const b = el("button", { className: "switch", type: "button" }, w ? `Connect ${String(w.name).slice(0, 30)}` : "Connect wallet");
      b.addEventListener("click", () => (w ? connect(w) : showNoWallet()));
      return b;
    }));
  } else if (plan.kind === "not-owner") {
    box.replaceChildren();
    say(`This wallet (${state.owner}) is not this guard's owner, so it cannot pause it. Connect the owner wallet ${state.guard.owner}.`);
  } else if (plan.kind === "act") {
    const b = el("button", { className: `switch ${plan.paused ? "is-stop" : "is-go"}`, type: "button" }, plan.label);
    b.disabled = state.busy;
    b.addEventListener("click", () => setPaused(plan.paused, plan.cancel));
    const kids = [b];
    if (plan.alt) {
      const r = el("button", { className: "switch is-quiet", type: "button" }, plan.alt.label);
      r.disabled = state.busy;
      r.addEventListener("click", () => setPaused(plan.alt.paused, false));
      kids.push(r);
    }
    box.replaceChildren(...kids);
  } else box.replaceChildren();
}

function showNoWallet() {
  const links = walletDeepLinks(location.href, location.origin);
  $("wallet-help").replaceChildren("No wallet in this browser. Open this page inside your wallet: ",
    el("a", { href: links.phantom, rel: "noopener" }, "Open in Phantom"), " or ",
    el("a", { href: links.solflare, rel: "noopener" }, "Open in Solflare"), ". Switch the wallet to devnet first.");
  $("wallet-help").hidden = false;
}

const wallets = [];
function registerWallet(...ws) {
  for (const w of ws) {
    const ok = w?.features?.["standard:connect"] && w.features["solana:signTransaction"] && (w.chains ?? []).some((c) => String(c).startsWith("solana:"));
    if (ok && !wallets.includes(w)) wallets.push(w);
  }
  if (state.guard) renderAction();
  return () => {};
}
const api = Object.freeze({ register: registerWallet });
window.addEventListener("wallet-standard:register-wallet", (e) => { try { e.detail(api); } catch { /* a broken wallet */ } });
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
setTimeout(() => { if (!wallets.length && state.guard) showNoWallet(); }, 1500);

async function connect(w) {
  try {
    say("Waiting for the wallet...");
    const res = await w.features["standard:connect"].connect();
    const acct = res?.accounts?.[0] ?? w.accounts?.[0];
    if (!acct) throw new Error("the wallet returned no account");
    state.wallet = w; state.account = acct;
    state.owner = parseKey(acct.address) ? acct.address : null;
    say("");
    renderAction();
  } catch (e) { say(/reject|declin|cancel/i.test(e.message) ? "You declined in the wallet." : e.message); }
}

/** set_paused, plus (when asked) Velocity's cancel_orders for every open order, in one owner transaction. */
async function ownerIxs(paused, cancel) {
  const ixs = [setPausedIx(state.owner, GUARD, paused)];
  if (!cancel) return ixs;
  const a = await addressesFor(state.owner);
  if (a.velocityUser !== state.guard.velocityUser) throw new Error("this guard's Velocity account is not the owner's main account; cancel the orders in Velocity directly");
  const perps = await Promise.all(activeMarkets(state.userU8, 0).map(async (i) => { const ad = await perpMarketAddress(i); return { address: ad, data: (await info(ad)).data }; }));
  const ids = agentOrderIds(state.guard, state.user);
  if (ids.length) ixs.push(cancelOrdersByIdsIx(state.owner, a, ids, pricingAccounts(a.spot0, (await info(a.spot0)).data, perps)));
  return ixs;
}

/** Signs (one wallet approval) and sends one owner transaction; waits for devnet confirmation. Returns the signature. */
async function sendOwnerTx(ixs) {
  const { value } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
  const unsigned = unsignedTransaction(state.owner, ixs, value.blockhash);
  const chain = state.wallet.chains.includes("solana:devnet") ? "solana:devnet" : undefined;
  const [out] = await state.wallet.features["solana:signTransaction"].signTransaction({ account: state.account, transaction: unsigned, ...(chain ? { chain } : {}) });
  const sig = await rpc("sendTransaction", [toB64(out.signedTransaction), { encoding: "base64", preflightCommitment: "confirmed" }]);
  say("Sent. Waiting for devnet to confirm...");
  for (let i = 0; i < 60; i++) {
    const st = (await rpc("getSignatureStatuses", [[sig]])).value[0];
    if (st?.err) throw Object.assign(new Error(`failed on chain: ${JSON.stringify(st.err)}`), { onChain: true });
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`not confirmed after 90 s (${firstSignature(out.signedTransaction)})`);
}

const declined = (e) => /reject|declin|cancel/i.test(e.message) && !e.onChain && !/custom program error|failed on chain/i.test(e.message);
const noFee = (e) => /insufficient|0x1\b/.test(e.message);
const txLink = (sig) => el("a", { href: `https://explorer.solana.com/tx/${sig}${CLUSTER_Q}`, target: "_blank", rel: "noopener noreferrer" }, "See the transaction");

async function setPaused(paused, cancel) {
  state.busy = true; renderAction();
  try {
    await readGuard(); // the latest orders, right before building the transaction
    say("Sign in your wallet...");
    let sig, note;
    try {
      sig = await sendOwnerTx(await ownerIxs(paused, cancel));
      note = paused ? (cancel ? "Paused, the agent's open orders cancelled. " : "Paused. ") : "Resumed. ";
    } catch (e) {
      // A stop button must not fail open: if the combined pause + cancel failed (an order filled or vanished in
      // between, say), pause on its own at once, then offer the cancel again.
      if (!(paused && cancel) || declined(e) || noFee(e)) throw e;
      say("The cancel part failed; pausing on its own. Approve once more in your wallet...");
      sig = await sendOwnerTx(await ownerIxs(true, false));
      note = "Paused (the cancel failed; any orders still open are listed above). ";
    }
    await readGuard();
    const left = agentOrderIds(state.guard, state.user).length;
    $("status").replaceChildren(note, left && paused ? `${left} agent order${left === 1 ? " is" : "s are"} still open: cancel ${left === 1 ? "it" : "them"} below. ` : "", txLink(sig));
  } catch (e) {
    say(declined(e) ? "You declined in the wallet. Nothing was sent." : noFee(e) ? "The owner wallet needs a little devnet SOL for the fee (faucet.solana.com)." : e.message);
  } finally { state.busy = false; renderAction(); }
}

if (!RPC) { $("bad-link").textContent = "This page only talks to Solana devnet or a local validator."; $("bad-link").hidden = false; }
else if (!GUARD || !parseKey(GUARD)) { $("bad-link").textContent = "This link has no valid guard address. Open it from a Guardrail Watch alert, or add ?guard=<address>."; $("bad-link").hidden = false; }
else readGuard().catch((e) => { $("bad-link").textContent = `Could not read the guard: ${e.message}`; $("bad-link").hidden = false; });
