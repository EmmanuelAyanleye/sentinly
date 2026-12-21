// The PRD's "Version 1 is accepted when" list, item by item. Runs the demo checks
// (e2e/demo-checks.mjs) and the real app checks (e2e/realapp-checks.mjs), adds the few
// checks no section owns, and shows which checks prove each item.
// Needs every demo running, the real app running (e2e/realapp/app.sh start) and `npm run build`.
// Usage: node e2e/acceptance.mjs
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { commentBody } from "../action/comment.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = join(root, "dist", "cli.js");
const scratch = mkdtempSync(join(tmpdir(), "sentinly-acceptance-"));
const env = {
  ...process.env,
  DEMO_ADMIN_EMAIL: process.env.DEMO_ADMIN_EMAIL ?? "admin@demo.local",
  DEMO_ADMIN_PASSWORD: process.env.DEMO_ADMIN_PASSWORD ?? ["admin", "pass"].join("-"),
};

// 1. The demo checks and the real app checks, each writing its results as JSON.
function runChecks(script) {
  const out = join(scratch, `${script}.json`);
  console.log(`Running ${script}…`);
  const run = spawnSync(process.execPath, [join(here, script), "--json", out], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "inherit", "inherit"] });
  try {
    return JSON.parse(readFileSync(out, "utf8")).results;
  } catch {
    return [{ section: 0, demo: script, name: `${script} ran and wrote its results`, ok: false, detail: `exit ${run.status}` }];
  }
}
const results = [...runChecks("demo-checks.mjs"), ...runChecks("realapp-checks.mjs")];
const own = [];
const check = (item, name, ok, detail = "") => own.push({ item, demo: "acceptance", name, ok: Boolean(ok), detail });

function sentinly(cwd, args) {
  const run = spawnSync(process.execPath, [cli, ...args, "--json", "--yes"], { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let json;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    json = undefined;
  }
  return { code: run.status, json, stderr: run.stderr };
}

// 2. A non-local address stops before any request. A listener on every interface counts
//    connections: on Linux 127.0.0.2 reaches it, so a request sent there would show up.
{
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise((r) => server.listen(0, "0.0.0.0", r));
  const port = server.address().port;
  const express = join(here, "express");
  const remoteConfig = join(express, "remote.yml");
  writeFileSync(remoteConfig, readFileSync(join(express, "sentinly.yml"), "utf8").replace(/^(\s*url:\s*).*$/m, `$1"http://203.0.113.10:${port}"`));
  const tries = [
    ["map --url with a non-local address", ["map", "--url", `http://127.0.0.2:${port}`, "--no-open"]],
    ["check --url with a non-local address", ["check", "--url", `http://127.0.0.2:${port}`]],
    ["doctor --url with a non-local address", ["doctor", "--url", `http://127.0.0.2:${port}`]],
    ["map with a non-local app.url in sentinly.yml", ["map", "--config", "remote.yml", "--no-open"]],
  ];
  for (const [what, args] of tries) {
    const { code, json, stderr } = sentinly(express, args);
    const said = `${JSON.stringify(json ?? {})} ${stderr}`;
    check(13, `${what} stops with exit 2 and says why`, code === 2 && /only runs against your own machine/.test(said), `exit ${code}`);
  }
  await new Promise((r) => setTimeout(r, 200));
  server.close();
  rmSync(remoteConfig, { force: true });
  check(13, "and not one connection reached the address", connections === 0, `${connections} connections`);
}

// 3. The GitHub Action. Its live run is the action-test workflow, which runs ./action on
//    pull requests that touch it (proven on the throwaway PR #17). Here: the example workflow
//    only uses inputs the Action has, and a real check's changes become the comment.
{
  const action = parse(readFileSync(join(root, "action", "action.yml"), "utf8"));
  const example = parse(readFileSync(join(root, "docs", "example-workflow.yml"), "utf8"));
  const step = Object.values(example.jobs ?? {}).flatMap((j) => j.steps ?? []).find((s) => /\/action@/.test(s.uses ?? ""));
  const unknown = Object.keys(step?.with ?? {}).filter((k) => !(k in (action.inputs ?? {})));
  check(18, "the example workflow uses the Action with inputs it has", step && unknown.length === 0, unknown.join(", ") || "no step uses the Action");
  const live = readFileSync(join(root, ".github", "workflows", "action-test.yml"), "utf8");
  check(18, "the action-test workflow runs ./action on pull requests and comments", /uses: \.\/action/.test(live) && /pull_request/.test(live) && /pull-requests: write/.test(live));

  // A planted change on the Express demo: the invoice is declared public.
  const express = join(here, "express");
  const planted = join(express, "planted-acceptance.yml");
  writeFileSync(planted, readFileSync(join(express, "sentinly.yml"), "utf8").replace(/^public:/m, "public:\n  - GET /api/bookings/{id}/invoice"));
  const { code, json } = sentinly(express, ["check", "--config", "planted-acceptance.yml"]);
  rmSync(planted, { force: true });
  const body = json ? commentBody(json, String(code)) : "";
  const ids = (json?.changes ?? []).map((c) => c.entry.id);
  check(
    18,
    "a planted change becomes the pull request comment: its changes with their ids, up to 50, then how many more",
    code === 1 &&
      ids.length > 0 &&
      body.startsWith("<!-- sentinly-check -->") &&
      body.includes(`${ids.length} change`) &&
      ids.filter((id) => body.includes(id)).length === Math.min(ids.length, 50) &&
      (ids.length <= 50 || body.includes(`and ${ids.length - 50} more`)),
    `exit ${code}, ${ids.length} changes`,
  );
}
rmSync(scratch, { recursive: true, force: true });

// 4. The list itself, with the checks behind each item.
const by = (sections, re = /./) => results.filter((r) => sections.includes(r.section) && r.demo !== "real app" && re.test(r.name));
const real = (re = /./) => results.filter((r) => r.demo === "real app" && re.test(r.name));
const mine = (item) => own.filter((r) => r.item === item);
const ITEMS = [
  ["The FastAPI demo is set up by its helper with no hand edits. The Express demo is set up by init plus its blanks filled by hand. Both pass doctor.", [...by([12, 13]), ...by([4], /doctor passes/)]],
  ["map finds every planted hole, one for each V1 row, and nothing that isn't a hole is red, staff and admins in can_access_others included.", [...by([6], /shows up|control/), ...by([7], /^[AB]\d|control/), ...by([8], /^[AB]\d|control/), ...by([9], / is \w+$|nothing outside/)]],
  ["Actions listed under public give no red, and neither do admins in can_access_others inside their own organisation.", by([8, 9], /^TB1|^staff in their own organisation|^staff on others/)],
  ["A redirect to the login page and a 200 with success false count as denied, and a 429 counts as skipped.", by([8], /^(TA1|TA2|TB2) /)],
  ["A red that doesn't repeat on its second run shows as flaky, not red.", [...by([8], /^TA3 |flaky/), ...by([9], /^TA3 is/)]],
  ["The summary shows how much of the app was covered.", by([10], /covered/)],
  ["Two runs on the same code give the same lock file, byte for byte.", [...by([9], /byte for byte/), ...real(/byte for byte/)]],
  ["Running map when a lock file exists writes sentinly.lock.new and leaves the lock file untouched.", by([9], /lock\.new/)],
  ["A planted change makes check exit 1 and show exactly that change, and approve makes the next check exit 0.", by([11], /planted change|approve takes|after approve/)],
  ["An entry marked wrong keeps check at exit 1 until it's fixed, then shows as fixed.", by([11], /marked wrong|shows as fixed|approving the fix/)],
  ["Every finding's replay command reproduces it.", by([11], /replay/)],
  ["A delete in one test never changes the result of a later test.", [...by([6], /destructive|lost its record/), ...real(/DELETE \/users\/me/)]],
  ["Pointing the config at a non-local address stops with a clear message before any request is sent.", mine(13)],
  ["After a run, the demo databases hold no records Sentinly made.", [...by([6], /holds only|without reset/), ...by([14, 15], /leaves no|kill -9|removes/), ...real(/leaves nothing/)]],
  ["The FastAPI, Supabase and Django helpers each set up their own demo app with no hand-written config.", by([13, 14, 15], /writes sentinly\.yml|passes doctor/)],
  ["One real open-source app, not built by you, is mapped from start to finish.", real()],
  ["A full map of a demo app, extra passes included, takes under 5 minutes.", by([7, 18], /5 minutes/)],
  ["The GitHub Action comments the changes on a test pull request, using the example workflow.", mine(18)],
];

console.log("\nVersion 1 is accepted when:\n");
let passed = 0;
ITEMS.forEach(([item, checks], i) => {
  const bad = checks.filter((c) => !c.ok);
  const ok = checks.length > 0 && bad.length === 0;
  if (ok) passed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${String(i + 1).padStart(2)}. ${item}  [${checks.length} check${checks.length === 1 ? "" : "s"}]`);
  for (const c of checks.length ? bad : [{ demo: "", name: "no check covers this item" }]) console.log(`        ✗ ${c.demo ? `${c.demo}: ` : ""}${c.name}${c.detail ? `  (${c.detail})` : ""}`);
});
const unused = results.filter((r) => !ITEMS.some(([, checks]) => checks.includes(r)) && !r.ok);
for (const r of unused) console.log(`FAIL  outside the list: ${r.demo}: ${r.name}`);
console.log(`\n${passed}/${ITEMS.length} acceptance items pass.`);
process.exit(passed === ITEMS.length && unused.length === 0 ? 0 : 1);
