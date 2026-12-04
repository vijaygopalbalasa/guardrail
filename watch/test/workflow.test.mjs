// The no-server watcher, .github/workflows/watch-my-guard.yml. There is no YAML parser here, so the properties that matter are
// pinned on the text, and the Settings step's own shell script is run with bash for each case (set up, half set up, not set
// up). The file was also checked with actionlint 1.7.12.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const wf = readFileSync(new URL("../../.github/workflows/watch-my-guard.yml", import.meta.url), "utf8");
const lines = wf.split("\n");

/** Every run: script in the file, with its step's id (null when it has none). */
function runScripts() {
  const out = [];
  let id = null;
  lines.forEach((l, i) => {
    if (/^ {6}- /.test(l)) id = null;
    const idm = /^ {8}id: (\S+)/.exec(l);
    if (idm) id = idm[1];
    const m = /^( +)run: (.*)$/.exec(l);
    if (!m) return;
    if (m[2] !== "|") { out.push({ id, script: m[2] }); return; }
    const body = [];
    for (let j = i + 1; j < lines.length && (lines[j].startsWith(`${m[1]}  `) || lines[j] === ""); j++) body.push(lines[j].slice(m[1].length + 2));
    out.push({ id, script: body.join("\n") });
  });
  return out;
}

test("runs every 5 minutes and by hand, one run at a time, never on pull requests", () => {
  assert.match(wf, /\n {2}schedule:\n {4}- cron: "\*\/5 \* \* \* \*"\n/);
  assert.match(wf, /\n {2}workflow_dispatch:\n/);
  assert.match(wf, /\nconcurrency:\n {2}group: watch-my-guard\n {2}cancel-in-progress: false\n/);
  assert.doesNotMatch(wf, /pull_request|issue_comment|repository_dispatch/);
  assert.match(wf, /\npermissions:\n {2}contents: read\n {2}actions: write /);
});

test("the notify target is a secret and no run script holds an expression, so the public log never shows it", () => {
  assert.match(wf, /\n {10}NOTIFY: \$\{\{ secrets\.GUARDRAIL_NOTIFY \}\}\n/);
  assert.doesNotMatch(wf, /\$\{\{\s*vars\.GUARDRAIL_NOTIFY\s*\}\}/, "a variable's value would be printed unmasked");
  const scripts = runScripts();
  assert.ok(scripts.length >= 4);
  for (const s of scripts) assert.doesNotMatch(s.script, /\$\{\{/, `expressions are printed expanded in the log: ${s.script.slice(0, 60)}`);
});

test("one read per run with the saved state: restored by prefix, saved under a new key even when the run failed", () => {
  const key = "guardrail-watch-${{ vars.GUARDRAIL_GUARD }}-${{ github.run_id }}-${{ github.run_attempt }}";
  assert.ok(wf.includes("uses: actions/cache/restore@v4") && wf.includes(`key: ${key}`) && wf.includes("restore-keys: guardrail-watch-${{ vars.GUARDRAIL_GUARD }}-"));
  assert.match(wf, /if: always\(\) && steps\.cfg\.outputs\.ready == 'true' && hashFiles\('\.guardrail-watch\/state\.json'\) != ''\n {8}uses: actions\/cache\/save@v4/);
  const watch = runScripts().find((s) => s.script.includes("node watch/watch.mjs"));
  assert.match(watch.script, /node watch\/watch\.mjs --guard "\$GUARD" --notify "\$NOTIFY" \$\{RPC:\+--rpc "\$RPC"\} --once --state "\$STATE"/);
  // Every step after Settings that does work waits for it (the variable warning only prints a fixed line).
  const conditioned = (wf.match(/if: (always\(\) && )?steps\.cfg\.outputs\.ready == 'true'/g) ?? []).length;
  assert.equal(conditioned, 6, "checkout, node, restore, read, save, prune");
});

test("not set up: the Settings step says so in one line and the run skips cleanly; set up: it names the guard", () => {
  const cfg = runScripts().find((s) => s.id === "cfg").script;
  const dir = mkdtempSync(join(tmpdir(), "gw-wf-"));
  const run = (env) => {
    const out = join(dir, `out-${Math.random().toString(36).slice(2)}`);
    writeFileSync(out, "");
    const log = execFileSync("bash", ["-e", "-c", cfg], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env }, encoding: "utf8" });
    return { log: log.trim(), output: readFileSync(out, "utf8").trim() };
  };
  for (const env of [{ GUARD: "", HAS_NOTIFY: "false" }, { GUARD: "G5YDwW1ZtxoJd7haRRgCeYcjxaY3XhRyzceBz6NvjEh1", HAS_NOTIFY: "false" }, { GUARD: "", HAS_NOTIFY: "true" }]) {
    const r = run(env);
    assert.equal(r.output, "ready=false");
    assert.match(r.log, /^Guardrail Watch is not set up in this repository, so this run does nothing\. To turn it on, add the variable GUARDRAIL_GUARD .* and the secret GUARDRAIL_NOTIFY/);
  }
  const ok = run({ GUARD: "G5YDwW1ZtxoJd7haRRgCeYcjxaY3XhRyzceBz6NvjEh1", HAS_NOTIFY: "true", RPC: "" });
  assert.deepEqual(ok, { log: "Watching guard G5YDwW1ZtxoJd7haRRgCeYcjxaY3XhRyzceBz6NvjEh1.", output: "ready=true" });
  assert.equal(run({ GUARD: "G5YDwW1ZtxoJd7haRRgCeYcjxaY3XhRyzceBz6NvjEh1", HAS_NOTIFY: "true", RPC: "https://api.devnet.solana.com" }).log, "Watching guard G5YDwW1ZtxoJd7haRRgCeYcjxaY3XhRyzceBz6NvjEh1 on https://api.devnet.solana.com.");
});
