// Posts (or updates) one Sentinly comment on the pull request, from `sentinly check --json`.
// Uses only Node's built-ins: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_PATH and
// GITHUB_API_URL come from the Actions runner.
import { readFileSync } from "node:fs";

const MARK = "<!-- sentinly-check -->";
const env = process.env;

export function commentBody(result, exit) {
  if (exit !== "0" && exit !== "1") {
    const error = result?.gone ? `The app stopped answering before the end, so not everything was checked: ${escape(result.gone)}.` : result?.error ?? "Sentinly couldn't run. See the job's log.";
    return `${MARK}\n### Sentinly couldn't check this pull request\n\n${error}\n`;
  }
  const changes = result?.changes ?? [];
  const open = result?.open ?? [];
  const fixed = result?.fixed ?? [];
  const untried = result?.untried ?? [];
  const unsure = (result?.unsure ?? []).flatMap((said) => ["", `**Not sure:** ${escape(said)}`]);
  if (!changes.length && !open.length && !untried.length) {
    return `${MARK}\n### Sentinly: no changes in who can do what\n\nEvery role and action gives the same result as \`sentinly.lock\`.${fixed.length ? ` ${fixed.length} entr${fixed.length === 1 ? "y" : "ies"} marked wrong now behave differently: approve them once they're right.` : ""}\n${unsure.map((l) => `${l}\n`).join("")}`;
  }
  const colour = { red: "🔴 red", yellow: "🟡 yellow", green: "🟢 green", expected: "🟢 expected", grey: "⚪ not checked" };
  const what = { added: "New", changed: "Changed", removed: "Gone" };
  const row = (c) => {
    const was = c.before ? `${colour[c.before.colour] ?? c.before.colour} → ` : "";
    return `| ${what[c.kind]} | ${was}${colour[c.entry.colour] ?? c.entry.colour} | ${escape(c.sentence ?? `${c.entry.role} ${c.entry.action}`)} | \`${c.entry.id}\` |`;
  };
  const lines = [
    MARK,
    !changes.length && !open.length ? `### Sentinly: ${untried.length} new route${untried.length === 1 ? "" : "s"} not tried` : `### Sentinly: ${changes.length} change${changes.length === 1 ? "" : "s"} in who can do what`,
    "",
  ];
  if (changes.length) {
    const sorted = [...changes].sort((a, b) => rank(a.entry.colour) - rank(b.entry.colour));
    lines.push("| | Now | What happens | Id |", "|---|---|---|---|", ...sorted.slice(0, 50).map(row));
    if (sorted.length > 50) lines.push("", `…and ${sorted.length - 50} more. The full list is in \`sentinly check\`'s output.`);
  }
  if (untried.length) {
    lines.push("", `**New in the code, and not tried (${untried.length}):**`, ...untried.slice(0, 20).map((u) => `- \`${escape(u.action)}\`: ${escape(u.reason)}`));
  }
  if (open.length) {
    lines.push("", `**Still marked wrong (${open.length}):**`, ...open.slice(0, 20).map((e) => `- \`${e.id}\` ${escape(e.sentence ?? e.action)}`));
  }
  if (result?.gone) lines.push("", `**The app stopped answering before the end**, so not everything was checked: ${escape(result.gone)}.`);
  lines.push(...unsure);
  lines.push(
    "",
    "If a change is expected, approve it and commit the lock file: `npx sentinly approve <id>` (or `--all`).",
    "To see one happen: `npx sentinly replay <id>`.",
  );
  return `${lines.join("\n")}\n`;
}

const rank = (c) => ({ red: 0, yellow: 1, grey: 2, green: 3, expected: 3 })[c] ?? 4;
const escape = (s) => String(s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

async function gh(method, path, body) {
  const res = await fetch(`${env.GITHUB_API_URL ?? "https://api.github.com"}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} to ${method} ${path}: ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 ? undefined : res.json();
}

async function main() {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const number = event.pull_request?.number;
  if (!number) return console.log("Not a pull request: no comment.");
  let result;
  try {
    result = JSON.parse(readFileSync(env.SENTINLY_JSON, "utf8"));
  } catch {
    result = undefined;
  }
  const body = commentBody(result, env.SENTINLY_EXIT ?? "2");
  const repo = env.GITHUB_REPOSITORY;
  // One comment per pull request: update ours if it's there.
  let existing;
  for (let page = 1; page <= 10 && !existing; page++) {
    const comments = await gh("GET", `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    existing = comments.find((c) => c.body?.includes(MARK));
    if (comments.length < 100) break;
  }
  const quiet = (env.SENTINLY_EXIT === "0") && !existing;
  if (quiet) return console.log("No changes, and no earlier comment to update.");
  if (existing) await gh("PATCH", `/repos/${repo}/issues/comments/${existing.id}`, { body });
  else await gh("POST", `/repos/${repo}/issues/${number}/comments`, { body });
  console.log(existing ? "Updated the Sentinly comment." : "Commented on the pull request.");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    // A comment that can't be posted (like a fork's read-only token) doesn't hide the check's own result.
    console.log(`::warning title=Sentinly::Couldn't comment on the pull request: ${err.message}`);
  });
}
