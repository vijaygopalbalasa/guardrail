#!/usr/bin/env node
// Copies the product page and the sandbox function into the deployed site folder (a static Vercel project, no install):
// the page files to the site root; the function and only the repo files it imports to api/_sandbox/, keeping the repo's
// relative paths, so the code that runs on Vercel is byte for byte the code in this repo; api/sandbox.mjs, which re-exports
// it; and the function's settings in vercel.json. It then loads the copied function once, without keys, to prove every
// import resolves (it must answer 503, not set up).
//   node sandbox/copy-to-site.mjs ../guardrail-site
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const site = process.argv[2] ? resolve(process.argv[2]) : null;
if (!site || !existsSync(join(site, ".vercel", "project.json"))) {
  console.error("usage: node sandbox/copy-to-site.mjs <the site folder linked to Vercel>");
  process.exit(2);
}
const PAGE = ["watch.html", "watch.js", "watch.css", "sandbox.js", "sandbox-view.js", "setup.html", "setup.js", "stop-logic.js"];
const FUNCTION = [
  "sandbox/vercel.mjs", "sandbox/handler.mjs", "sandbox/chain.mjs", "sandbox/tx.mjs",
  "dashboard/guard-view.js", "dashboard/render.js", "dashboard/setup-tx.js", "dashboard/stop-logic.js",
  "watch/alerts.mjs", "watch/watch.mjs",
];
const copy = (from, to) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); console.log(`  ${to.slice(site.length + 1)}`); };

console.log(`page -> ${site}`);
for (const f of PAGE) copy(join(ROOT, "dashboard", f), join(site, f));
console.log("function");
for (const f of FUNCTION) copy(join(ROOT, f), join(site, "api", "_sandbox", f));
writeFileSync(join(site, "api", "_sandbox", "package.json"), `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`);
writeFileSync(join(site, "api", "sandbox.mjs"), "// Copied by sandbox/copy-to-site.mjs from the guardrail repo; the code is in api/_sandbox/ (the repo's sandbox/vercel.mjs).\nexport { GET, POST } from \"./_sandbox/sandbox/vercel.mjs\";\n");
const cfgPath = join(site, "vercel.json");
const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
cfg.functions = { ...(cfg.functions ?? {}), "api/sandbox.mjs": { maxDuration: 90, includeFiles: "api/_sandbox/**" } };
writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
console.log("  api/sandbox.mjs, api/_sandbox/package.json, vercel.json");

// Load the copied function without keys: every import must resolve, and it must refuse to act (503).
for (const k of ["SANDBOX_OWNER_SECRET", "SANDBOX_AGENT_SECRET"]) delete process.env[k];
const fn = await import(pathToFileURL(join(site, "api", "sandbox.mjs")).href);
const r = await fn.GET(new Request("https://site.test/api/sandbox"));
const body = await r.json();
if (r.status !== 503 || !/not set up/.test(body.error)) { console.error(`the copied function did not answer as expected: ${r.status} ${JSON.stringify(body)}`); process.exit(1); }
console.log(`copied function loads and, without keys, answers ${r.status}: "${body.error}"`);
