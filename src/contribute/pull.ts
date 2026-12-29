// For the developer's own fix: the words to give a coding agent, and the pull request's text once the
// fix has been checked. From templates: only the developer can say how their fix works.
import { ME } from "../version.js";
import { stepsToText } from "./steps.js";
import type { Draft } from "./draft.js";
import type { Mark } from "./github.js";
import { sayOthers, type Row } from "./verify.js";

const table = (text: string): string => text.replace(/\|/g, "\\|");

/** What to paste into a coding agent. The app's own words in it are quoted as what they are: names. */
export function promptFor(n: number, draft: Draft): string {
  return [
    `Fix one access hole in this repo. ${draft.wrong}`,
    `A suggestion, to check against the code first: ${draft.fix}`,
    "Change as little as you can, the way the code around it is written. Whoever the record belongs to must still be able to do this. If the same mistake is in other places, tell me and leave them as they are.",
    `Then run this, and go on until it exits with 0: ${ME} contribute verify ${n}`,
  ].join("\n\n");
}

export interface PullInput {
  draft: Draft;
  mark: Mark;
  rows: Row[];
  /** What the fix changes. */
  files?: Array<{ file: string; added?: number; removed?: number }>;
  tried: { actions: number };
  /** Routes the fix took out. */
  removed?: string[];
  version: string;
  commit: string;
  firebase: boolean;
}

/** "Stop users from deleting another user's note". */
export function pullTitle(draft: Draft): string {
  const title = draft.title.replace(/\.\.\.$/, "").replace(/(, with [A-Z]+ .*|, though .*|: .*|\. .*)$/, "");
  const m = /^(Anyone, [^,]+,|Any signed-in user|An? \w+|Any \w+) (can|gets) (.*)$/.exec(title);
  if (!m) return `Fix: ${title}`;
  const who = m[1]!.startsWith("Anyone") ? "people who aren't signed in" : m[1] === "Any signed-in user" ? "users" : `${m[1]!.replace(/^\w+ /, "")}s`;
  return `Stop ${who} from ${gerund(m[2] === "gets" ? `get ${m[3]}` : m[3]!)}`;
}
/** "change and delete another user's note" → "changing and deleting another user's note". */
const gerund = (what: string): string => what.replace(/^(\w+)( and (?:change|delete|read|add|edit|list)\b)?/, (_, verb: string, more?: string) => `${ing(verb)}${more ? ` and ${ing(more.slice(5))}` : ""}`);
const ing = (verb: string): string => `${/^(get|set|put|let|stop)$/.test(verb) ? verb + verb.at(-1)! : verb.replace(/e$/, "")}ing`;

export function pullText(p: PullInput): string {
  const report = p.mark.reports.find((r) => r.open && !r.pull);
  const files = p.files ?? [];
  const changes = files.slice(0, 10).map((f) => `- \`${f.file}\`${f.added === undefined ? "" : ` (${f.added} added, ${f.removed} removed)`}`);
  return [
    p.draft.wrong,
    ...(p.mark.state === "reported" && report ? [`Fixes #${report.number}.`] : []),
    ...(changes.length ? ["## What changed", [...changes, ...(files.length > 10 ? [`- and ${files.length - 10} more`] : [])].join("\n")] : []),
    "## Before and after",
    ["| Request | Before | After |", "|---|---|---|", ...p.rows.map((r) => `| ${[r.request, r.before, r.after].map(table).join(" | ")} |`)].join("\n"),
    "## How it was tested",
    `Sentinly tried ${p.tried.actions} actions as test users before and after the fix, twice each time, ${p.firebase ? "in a fresh copy of Firebase's local emulator" : "on a fresh copy of the app"}. The hole is closed. ${sayOthers(p.removed)}.`,
    "To see it on the version before the fix:",
    stepsToText(p.draft.steps).trimEnd(),
    `Found and checked with Sentinly ${p.version}. Before is commit ${p.commit.slice(0, 12)}.${p.draft.idea ? ` An AI (${p.draft.idea}) suggested trying it.` : ""}${p.draft.ai ? ` An AI (${p.draft.ai}) helped word the first paragraph.` : ""}`,
  ].join("\n\n");
}
