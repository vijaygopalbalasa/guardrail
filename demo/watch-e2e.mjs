// Guardrail Watch end to end on devnet, with no wallet UI: the watcher reads a real guard while the owner pauses it,
// the agent tries an order (refused on chain, G7), and the owner resumes. Every alert the owner would get is printed.
//   node demo/watch-e2e.mjs <GUARD> <OWNER_KEYPAIR_FILE> <AGENT_KEYPAIR_FILE>   -> notes/watch-e2e-devnet.txt
// Costs three devnet fees. Keys are read by the client from the files given; nothing is printed from them.
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GuardrailClient, toBase } from "@guardrail/client";
import { tick, parseArgs } from "../watch/watch.mjs";

const [guardAddr, ownerFile, agentFile] = process.argv.slice(2);
if (!guardAddr || !ownerFile || !agentFile) { console.error("usage: node demo/watch-e2e.mjs <GUARD> <OWNER_KEYPAIR_FILE> <AGENT_KEYPAIR_FILE>"); process.exit(1); }
const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(f, "utf8"))));
const owner = load(ownerFile), agent = load(agentFile);
const conn = new Connection(RPC, "confirmed");
const client = new GuardrailClient(conn);
const o = parseArgs(["--guard", guardAddr, "--rpc", RPC]);
const lines = [];
const log = (s) => { const l = `[${new Date().toISOString()}] ${s}`; lines.push(l); console.log(l); };
const send = async (a) => log(`ALERT ${a.kind}${a.rule ? ` ${a.rule}` : ""}: ${a.text}${a.action ? ` | ${a.action.label}: ${a.action.url}` : ""}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async (s) => { await sleep(4000); return tick(o, s, send); };

let s = await tick(o, null, send);
if (s.owner !== owner.publicKey.toBase58()) throw new Error("the owner key file does not own this guard");
if (s.agent !== agent.publicKey.toBase58()) throw new Error("the agent key file is not this guard's agent");
log(`watching ${guardAddr}; agent ${s.paused ? "PAUSED" : "trading"}; refused so far ${Object.values(s.refused).reduce((x, y) => x + Number(y), 0)}`);
if (s.paused) { log("guard starts paused: resuming first"); await client.setPaused(owner, false); s = await settle(s); }

const p = await client.setPaused(owner, true);
log(`owner paused: tx ${p.signature}`);
s = await settle(s);

const v = await client.placeOrder({ agent, owner: owner.publicKey, order: { side: "long", size: toBase(0.1), orderType: "limit", price: 150_000_000n, maxTs: BigInt(Math.floor(Date.now() / 1000) + 600) } });
log(`agent order while paused: ${v.accepted ? "ACCEPTED (unexpected)" : `refused by ${v.ruleName}`}${v.signature ? `, tx ${v.signature}` : ""}`);
s = await settle(s);

const r = await client.setPaused(owner, false);
log(`owner resumed: tx ${r.signature}`);
s = await settle(s);

const out = fileURLToPath(new URL(RPC === "https://api.devnet.solana.com" ? "../notes/watch-e2e-devnet.txt" : "../out/watch-e2e-local.txt", import.meta.url));
writeFileSync(out, `Guardrail Watch end to end on ${RPC === "https://api.devnet.solana.com" ? "devnet" : RPC} (${new Date().toISOString()}), guard ${guardAddr}\n\n${lines.join("\n")}\n`);
log(`written ${out}`);
if (v.accepted) process.exit(2);
