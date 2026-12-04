// Offline: the sandbox server's dependency-free transactions (sandbox/tx.mjs) must be exactly what @guardrail/client and
// @solana/web3.js build: the agent's order and cancel through the guard, the compute-unit limit, and a signature web3.js
// verifies. The server has no npm install, so these are its only builders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, Transaction } from "@solana/web3.js";
import { GuardrailClient, perpMarketAddress as clientPerp, spotMarketAddress, toBase } from "../dist/index.js";
import * as page from "../../dashboard/setup-tx.js";
import { b58encode } from "../../dashboard/guard-view.js";
import * as sb from "../../sandbox/tx.mjs";

const norm = (ix) => ({
  programId: ix.programId.toString(),
  keys: ix.keys.map((k) => ({ pubkey: k.pubkey.toString(), isSigner: k.isSigner, isWritable: k.isWritable })),
  data: Buffer.from(ix.data).toString("hex"),
});

/** A Velocity account with a SOL-PERP position and an open bid on market 2, and the market accounts with their oracles. */
function chain() {
  const user = Buffer.alloc(4496);
  user.writeBigInt64LE(3_000_000_000n, 424 + 8); user.writeUInt16LE(0, 424 + 76);
  user.writeBigInt64LE(1_000_000n, 504 + 40); user.writeUInt16LE(2, 504 + 76);
  const data = new Map();
  const market = (oracle, at, len) => { const d = Buffer.alloc(len); oracle.toBuffer().copy(d, at); return d; };
  data.set(spotMarketAddress(0).toBase58(), market(Keypair.generate().publicKey, 40, 1064));
  data.set(clientPerp(0).toBase58(), market(Keypair.generate().publicKey, 312, 1560));
  data.set(clientPerp(2).toBase58(), market(Keypair.generate().publicKey, 312, 1560));
  const conn = {
    getAccountInfo: async () => ({ data: user }),
    getMultipleAccountsInfo: async (keys) => keys.map((k) => ({ data: data.get(k.toBase58()) })),
  };
  return { user, data, conn };
}

async function pricing(a, user, data, market = 0) {
  const perps = await Promise.all(page.activeMarkets(new Uint8Array(user), market).map(async (m) => { const address = await page.perpMarketAddress(m); return { address, data: data.get(address) }; }));
  return page.pricingAccounts(a.spot0, data.get(a.spot0), perps);
}

function recordingClient(conn) {
  const c = new GuardrailClient(conn);
  const seen = [];
  c.send = async (ixs) => { seen.push(...ixs); return { signature: "x", logs: [] }; };
  return { c, seen };
}

test("the agent's order through the guard: same instruction as the client, for each order shape the sandbox sends", async () => {
  const { user, data, conn } = chain();
  const owner = Keypair.generate().publicKey;
  const agent = Keypair.generate();
  const a = await page.addressesFor(owner.toBase58());
  const orders = [
    { side: "long", size: toBase(8), orderType: "limit", price: 91_390_000n, reduceOnly: false, maxTs: 1_796_200_000n },
    { side: "long", size: toBase(0.1), orderType: "limit", price: 90_930_000n, reduceOnly: false, maxTs: 1_796_200_600n },
    { side: "short", size: toBase(1.5), orderType: "oracle", oracleOffset: -2_500_000n, reduceOnly: true, postOnly: false },
    { side: "short", size: toBase(0.25), orderType: "market", price: 88_000_000n, reduceOnly: false, postOnly: true, marketIndex: 2, userOrderId: 7 },
  ];
  for (const order of orders) {
    const { c, seen } = recordingClient(conn);
    // The client reads the account itself (no `ok` sentinel needed): the event decode fails on the empty logs.
    await assert.rejects(c.placeOrder({ agent, owner, order }), /no OrderChecked event/);
    const remaining = await pricing(a, user, data, order.marketIndex ?? 0);
    assert.deepEqual(norm(sb.placeOrderIx(agent.publicKey.toBase58(), a, order, remaining)), norm(seen[0]), JSON.stringify(order, (_, v) => (typeof v === "bigint" ? `${v}` : v)));
  }
});

test("the agent's cancel of one guard order: same instruction as the client", async () => {
  const { user, data, conn } = chain();
  const owner = Keypair.generate().publicKey;
  const agent = Keypair.generate();
  const a = await page.addressesFor(owner.toBase58());
  const { c, seen } = recordingClient(conn);
  await c.cancelOrder({ agent, owner, orderId: 4242 });
  assert.deepEqual(norm(sb.agentCancelIx(agent.publicKey.toBase58(), a, 4242, await pricing(a, user, data))), norm(seen[0]));
});

test("compute-unit limit: same instruction as web3.js", () => {
  for (const units of [200_000, 799_123, 1_400_000]) {
    assert.deepEqual(norm(sb.computeUnitLimitIx(units)), norm(ComputeBudgetProgram.setComputeUnitLimit({ units })));
  }
});

test("signing with Node's crypto: web3.js reads the transaction back and verifies the signature", async () => {
  const { user, data } = chain();
  const agent = Keypair.generate();
  const signer = sb.signerFromSecret(agent.secretKey);
  assert.equal(signer.publicKey, agent.publicKey.toBase58());
  const a = await page.addressesFor(Keypair.generate().publicKey.toBase58());
  const ixs = [sb.computeUnitLimitIx(799_000), sb.placeOrderIx(signer.publicKey, a, { side: "long", size: toBase(8), price: 91_000_000n, reduceOnly: false }, await pricing(a, user, data))];
  const blockhash = Keypair.generate().publicKey.toBase58();
  const { tx, signature } = sb.signedTransaction(signer, ixs, blockhash);
  const back = Transaction.from(Buffer.from(tx));
  assert.ok(back.verifySignatures());
  assert.equal(back.feePayer.toBase58(), signer.publicKey);
  assert.equal(back.recentBlockhash, blockhash);
  assert.equal(signature, b58encode(back.signature));
  assert.deepEqual(back.instructions.map((ix) => Buffer.from(ix.data).toString("hex")), ixs.map((ix) => Buffer.from(ix.data).toString("hex")));
  // The owner's pause from the stop page's builder signs the same way.
  const owner = Keypair.generate();
  const pause = sb.signedTransaction(sb.signerFromSecret(owner.secretKey), [page.setPausedIx(owner.publicKey.toBase58(), a.guard, true)], blockhash);
  assert.ok(Transaction.from(Buffer.from(pause.tx)).verifySignatures());
});

test("keys from the environment: base64 or a JSON array of 64 bytes; a secret whose halves do not match is refused", () => {
  const k = Keypair.generate();
  assert.deepEqual(sb.parseSecret(Buffer.from(k.secretKey).toString("base64")), k.secretKey);
  assert.deepEqual(sb.parseSecret(JSON.stringify([...k.secretKey])), k.secretKey);
  for (const bad of ["", "   ", "not base64 at all!", "[1,2,3]", Buffer.alloc(32).toString("base64"), "[oops"]) assert.equal(sb.parseSecret(bad), null, bad);
  const other = Keypair.generate();
  const mixed = Uint8Array.from([...k.secretKey.subarray(0, 32), ...other.publicKey.toBytes()]);
  assert.throws(() => sb.signerFromSecret(mixed), /does not match/);
  assert.throws(() => sb.signedTransaction(sb.signerFromSecret(k.secretKey), [page.setPausedIx(other.publicKey.toBase58(), other.publicKey.toBase58(), true)], k.publicKey.toBase58()), /one key per transaction/);
});
