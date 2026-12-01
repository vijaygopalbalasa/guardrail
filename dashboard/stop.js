// One-tap pause/resume for a guard's owner, opened from a Guardrail Watch alert on a phone.
// Reads the guard on devnet, connects a Wallet Standard wallet (Phantom, Solflare, Backpack, including their in-app
// browsers), checks it is the guard's owner, and sends set_paused. Rendering uses DOM APIs and textContent only.
import { checkedGuard, REASONS } from "./guard-view.js?v=36";
import { measure } from "./render.js?v=36";
import { themeToggle } from "./theme.js?v=4";
import { parseKey, setupRpc, setPausedIx, unsignedTransaction, firstSignature } from "./setup-tx.js?v=37";
import { stopPlan, walletDeepLinks } from "./stop-logic.js?v=1";

const $ = (id) => document.getElementById(id);
themeToggle($("theme"));
const params = new URLSearchParams(location.search);
const RPC = setupRpc(params.get("rpc"));
const GUARD = params.get("guard");
const CLUSTER_Q = RPC === "https://api.devnet.solana.com" ? "?cluster=devnet" : `?cluster=custom&customUrl=${encodeURIComponent(RPC ?? "")}`;
const state = { guard: null, wallet: null, account: null, owner: null, busy: false };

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

async function readGuard() {
  const r = await rpc("getAccountInfo", [GUARD, { encoding: "base64", commitment: "confirmed" }]);
  state.guard = checkedGuard(r.value ? { owner: r.value.owner, data: fromB64(r.value.data[0]) } : null);
  render();
}

function render() {
  const g = state.guard;
  $("guard-box").hidden = false;
  $("state").textContent = g.paused ? "Agent PAUSED" : "Agent trading";
  $("state").className = `state ${g.paused ? "off" : "on"}`;
  $("state-note").textContent = g.paused ? "New orders are refused on chain until you resume." : "Orders pass only inside your limits.";
  const lr = g.lastRefusal;
  const refusedTotal = Object.values(g.refused).reduce((a, b) => a + Number(b), 0);
  const rows = [
    ["Guard", GUARD],
    ["Owner", g.owner],
    ["Orders accepted", String(g.acceptedCount)],
    ["Orders refused", String(refusedTotal)],
    ["Last refusal", Number(lr.rule) ? measure(Number(lr.rule), lr.value, lr.cap, Number(lr.reason)) || REASONS[Number(lr.reason)] || "" : "none"],
  ];
  $("facts").replaceChildren(...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));
  renderAction();
}

function renderAction() {
  const plan = stopPlan({ guard: state.guard, connected: state.owner, walletsFound: wallets.length, busy: state.busy });
  const box = $("wallets");
  if (plan.kind === "connect") {
    box.replaceChildren(...(wallets.length < 2 ? [wallets[0] ?? null] : wallets).map((w) => {
      const b = el("button", { className: "button big", type: "button" }, w ? `Connect ${String(w.name).slice(0, 30)} to ${state.guard.paused ? "resume" : "pause"}` : "Connect wallet");
      b.addEventListener("click", () => (w ? connect(w) : showNoWallet()));
      return b;
    }));
  } else if (plan.kind === "not-owner") {
    box.replaceChildren();
    say(`This wallet (${state.owner}) is not this guard's owner, so it cannot pause it. Connect the owner wallet ${state.guard.owner}.`);
  } else if (plan.kind === "act") {
    const b = el("button", { className: "button big", type: "button" }, plan.label);
    b.disabled = state.busy;
    b.addEventListener("click", () => setPaused(plan.paused));
    box.replaceChildren(b);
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

async function setPaused(paused) {
  state.busy = true; renderAction();
  try {
    say("Sign in your wallet...");
    const { value } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
    const unsigned = unsignedTransaction(state.owner, [setPausedIx(state.owner, GUARD, paused)], value.blockhash);
    const chain = state.wallet.chains.includes("solana:devnet") ? "solana:devnet" : undefined;
    const [out] = await state.wallet.features["solana:signTransaction"].signTransaction({ account: state.account, transaction: unsigned, ...(chain ? { chain } : {}) });
    const sig = await rpc("sendTransaction", [toB64(out.signedTransaction), { encoding: "base64", preflightCommitment: "confirmed" }]);
    say("Sent. Waiting for devnet to confirm...");
    for (let i = 0; i < 60; i++) {
      const s = (await rpc("getSignatureStatuses", [[sig]])).value[0];
      if (s?.err) throw new Error(`failed on chain: ${JSON.stringify(s.err)}`);
      if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) break;
      if (i === 59) throw new Error(`not confirmed after 90 s (${firstSignature(out.signedTransaction)})`);
      await new Promise((r) => setTimeout(r, 1500));
    }
    await readGuard();
    $("status").replaceChildren(paused ? "Paused. " : "Resumed. ", el("a", { href: `https://explorer.solana.com/tx/${sig}${CLUSTER_Q}`, target: "_blank", rel: "noopener noreferrer" }, "See the transaction"));
  } catch (e) {
    say(/reject|declin|cancel/i.test(e.message) ? "You declined in the wallet. Nothing was sent." : /insufficient|0x1\b/.test(e.message) ? "The owner wallet needs a little devnet SOL for the fee (faucet.solana.com)." : e.message);
  } finally { state.busy = false; renderAction(); }
}

if (!RPC) { $("bad-link").textContent = "This page only talks to Solana devnet or a local validator."; $("bad-link").hidden = false; }
else if (!GUARD || !parseKey(GUARD)) { $("bad-link").textContent = "This link has no valid guard address. Open it from a Guardrail Watch alert, or add ?guard=<address>."; $("bad-link").hidden = false; }
else readGuard().catch((e) => { $("bad-link").textContent = `Could not read the guard: ${e.message}`; $("bad-link").hidden = false; });
