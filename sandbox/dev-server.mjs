#!/usr/bin/env node
// Local run of the product page with the sandbox: serves dashboard/ and answers /api/sandbox with the same handler the
// Vercel function uses, talking to devnet. Keys are read from the files given, in this process only, never printed.
//   node sandbox/dev-server.mjs --owner keys/sandbox-owner.json --agent keys/sandbox-agent.json [--port 8790]
//   then open http://127.0.0.1:8790/watch.html, or: node sandbox/e2e.mjs http://127.0.0.1:8790
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox } from "./handler.mjs";

const arg = (name, d) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : d; };
const secret = (f) => Buffer.from(JSON.parse(readFileSync(f, "utf8"))).toString("base64");
const owner = arg("--owner"), agent = arg("--agent");
if (!owner || !agent) { console.error("usage: node sandbox/dev-server.mjs --owner <owner.json> --agent <agent.json> [--port 8790]"); process.exit(2); }
const sandbox = createSandbox({ ownerSecret: secret(owner), agentSecret: secret(agent), rpcUrl: process.env.SANDBOX_RPC_URL || undefined });
const DASH = fileURLToPath(new URL("../dashboard/", import.meta.url));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg" };

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/api/sandbox") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    headers.set("x-real-ip", req.socket.remoteAddress ?? "local");
    const r = await sandbox.handle(new Request(url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks) }));
    res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
    return;
  }
  const path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
  const file = join(DASH, path === "/" ? "watch.html" : path);
  if (!file.startsWith(DASH)) { res.writeHead(403).end(); return; }
  try { res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file)); } catch { res.writeHead(404).end(); }
});
const port = Number(arg("--port", 8790));
server.listen(port, "127.0.0.1", () => console.log(`product page with the sandbox: http://127.0.0.1:${port}/watch.html`));
