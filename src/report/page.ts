// report.html: one self-contained page with the results built in. No server,
// no outside scripts or fonts, readable on a phone (build spec, "Report page").
import { WHOSE_NO_VERDICT, WHOSE_NOT_SAID } from "../auth/whose.js";
import { sayGone, sayKept, sayUnanswered } from "../copy/run.js";
import { isUnplaced } from "../actions/types.js";
import type { ProjectName } from "./project.js";
import type { Assumption } from "../config/assumptions.js";
import { NO_EFFECT, showedNothing, type LockEntry } from "../lock/entries.js";
import type { Lock } from "../lock/file.js";
import type { RunResult } from "../run/engine.js";
import { withoutTheirId, type Try } from "../run/results.js";
import { groupFindings, together, withNothingShown, withoutEffect, withTooDeep } from "./findings.js";
import { listed, checkedText, hint, ruleAt, ruleSentence, sentence } from "./hints.js";
import { ME } from "../version.js";

export const FEEDBACK_URL = "https://github.com/EmmanuelAyanleye/sentinly/issues/new";

/** What the general mode can't see, from the PRD. Shown on every report. */
export const BLIND_SPOTS = [
  "Actions nobody listed: an action that isn't in the API description, the recording or the config is never tried.",
  "The browser talking straight to the database (often Supabase): only a helper can check that.",
  "Things that happen out of sight: background jobs, scheduled tasks, emails and webhooks.",
  "Rules that need a special setup, like \"only before an order ships\", unless the config or a helper sets it up.",
  "Records Sentinly didn't make: it's sure who owns a record only when it made it itself.",
  "Writes with no reset: without a reset command, writes it can't undo are skipped and listed below.",
];

/** The same for a run of Firestore rules. */
export const FIREBASE_BLIND_SPOTS = [
  "Cloud Storage, Realtime Database and Cloud Functions. Only Firestore's rules are tested so far.",
  "Your own servers and functions: the Admin SDK goes around the rules, so what they let people do isn't in here.",
  "Collections that neither your rules nor your code name. Firestore refuses those, unless a rule is for every collection.",
  "Which fields somebody sees: rules can't hide a field, so whoever may read a record reads all of it.",
  "Roles inside one record or team, like an admin of one team: whether a viewer there can make themselves its admin.",
  "How the app is set up in the Firebase console, like App Check, sign-up and quotas.",
];

const RANK: Record<LockEntry["colour"], number> = { red: 0, yellow: 1, expected: 2, green: 3, grey: 4 };
const CROSS = /^(other.*|mixed|seen)$/;

/** Escape text for HTML. Everything from the app goes through this. */
export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** JSON that is safe inside a <script> element. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function passOf(t: Try): string {
  if (t.pass !== "broken_token") return t.pass;
  const m = /\(([^)]+)\)/.exec(t.caller);
  return m ? `broken_token:${m[1]}` : t.pass;
}

function worst(entries: LockEntry[]): LockEntry["colour"] | undefined {
  return entries.reduce<LockEntry["colour"] | undefined>((acc, e) => (acc === undefined || RANK[e.colour] < RANK[acc] ? e.colour : acc), undefined);
}

export interface ReportInput {
  run: RunResult;
  lock: Lock;
  /** The project it is about. */
  project?: ProjectName;
  /** The command that starts Sentinly, for replay lines. */
  command?: string;
  /** For `sentinly review`: adds Expected and Wrong buttons that save through the local server. */
  review?: { token: string };
  /** The app's framework, for fix hints in its own terms. */
  framework?: string;
  /** What Sentinly worked out by itself about who may do what. */
  assumptions?: Assumption[];
}

/** What came back, or what became of the record when nothing did. */
export const answerText = (e: Pick<LockEntry, "result" | "status" | "readBack">): string =>
  e.status !== undefined ? `${e.status} (${e.result})` : e.result === "allowed" && e.readBack ? `none, and reading the record back showed it was ${e.readBack}` : e.result;

/** A try's request as sent: the line, a variant's own headers, then the body. */
export function requestText(t: Try): string {
  const headers = Object.entries(t.request.headers ?? {}).map(([k, v]) => `${k}: ${v}`);
  const body = t.request.body !== undefined ? [JSON.stringify(t.request.body, null, 2)] : [];
  return [`${t.request.method} ${t.request.path}`, ...headers, ...(body.length && headers.length ? [""] : []), ...body].join("\n");
}

/** A fix in words, with the rules in it as code, a line each. */
const sayFix = (fix: string): string =>
  fix
    .split(/(allow [a-z, ]+: if [^;]+;)/)
    .map((part, i) => (i % 2 ? `<code class="write">${esc(part)}</code>` : esc(part)))
    .join("");

export function renderReport({ run, lock, project, command = ME, review, framework, assumptions = [] }: ReportInput): string {
  const entries = lock.entries;
  const firebase = entries.some((e) => e.op);
  // One request per entry, for the details: the try the entry was made from.
  const requestOf = new Map<string, Try>();
  for (const t of run.tries) {
    const key = `${t.action}\n${t.role}\n${t.target}\n${passOf(t)}`;
    const e = entries.find((x) => `${x.action}\n${x.role}\n${x.target}\n${x.pass}` === key);
    if (!e) continue;
    const had = requestOf.get(e.id);
    if (!had || (t.result === e.result && had.result !== e.result)) requestOf.set(e.id, t);
  }

  const roles = [...lock.roles, ...(entries.some((e) => e.role === "broken_token") ? ["broken_token"] : [])];
  const actions = [...new Set(entries.map((e) => e.action))];
  const red = entries.filter((e) => e.colour === "red");
  const yellow = entries.filter((e) => e.colour === "yellow");
  const wrong = entries.filter((e) => e.verdict === "wrong");
  const findings = [...wrong, ...red.filter((e) => e.verdict !== "wrong" && e.verdict !== "expected")];
  const groups = groupFindings(findings);
  const looks = groupFindings(yellow);
  const tried = run.tries.filter((t) => t.result !== "skipped").length;
  // One that the run stopped in the middle of wasn't tried, whatever came before.
  const halfway = new Set(run.gone ? run.tries.filter((t) => t.result === "skipped" && t.status === undefined).map((t) => t.action) : []);
  const triedActions = new Set(run.tries.filter((t) => t.result !== "skipped" && !halfway.has(t.action)).map((t) => t.action));
  const allActions = new Set([...run.actions, ...run.skipped.map((s) => s.action)]);
  const coverage = allActions.size ? Math.round((100 * [...allActions].filter((a) => triedActions.has(a)).length) / allActions.size) : 0;

  const details: Record<string, unknown> = {};
  for (const e of entries) {
    const t = requestOf.get(e.id);
    details[e.id] = {
      id: e.id,
      action: e.action,
      role: e.role,
      target: e.target,
      pass: e.pass,
      colour: e.colour,
      why: e.why,
      answer: answerText(e),
      fields: e.fields,
      leaks: e.leaks,
      notes: e.notes ?? [],
      stuck: e.stuck ?? [],
      verdict: e.verdict,
      request: t ? requestText(t) : "",
      sentence: sentence(e),
      hint: e.colour === "red" || e.colour === "yellow" || e.why === NO_EFFECT ? hint(e, framework) : "",
      rule: e.rule ? `${ruleAt(e)}, in match ${e.rule.match}\n${e.rule.allow}` : "",
      checked: checkedText(e),
      theirs: (e.theirs ?? []).filter((f) => f.field).map((f) => `${f.of}: ${f.field}${f.public ? ` (public, at ${f.at!.join(", ")})` : ""}`),
      replay: `${command} replay ${e.id}`,
    };
  }

  const counts = { red: red.length, yellow: yellow.length, expected: 0, green: 0, grey: 0 };
  for (const e of entries) if (e.colour === "expected" || e.colour === "green" || e.colour === "grey") counts[e.colour]++;
  const total = entries.length || 1;
  const roleName = (r: string) => (r === "anonymous" ? "Signed out" : r === "broken_token" ? "Tampered sign-in" : r.replace(/_/g, " "));
  const guesses = assumptions.filter((a) => a.by === "guess");
  const unsure = guesses.filter((a) => a.confidence === "low").length;
  // Clean only because of a guess isn't clean yet.
  const leaning = guesses.some((a) => a.hides > 0);
  // Nor is a run that didn't get to everything.
  const short = run.gone ? "the app stopped answering before the end" : run.unanswered?.length ? `${run.unanswered.length} request${run.unanswered.length === 1 ? "" : "s"} got no answer` : "";
  const verdictLine = groups.length
    ? `${groups.length} finding${groups.length === 1 ? "" : "s"} to fix${short ? `, and ${short}` : ""}`
    : run.whoseUnknown
      ? WHOSE_NO_VERDICT
    : short
      ? `Nothing looks risky so far, but ${short}`
    : leaning
      ? "Nothing looks risky, if Sentinly's guesses are right"
      : "Nothing looks risky";
  const unplaced = run.skipped.filter((s) => isUnplaced(s.reason)).length;
  const noId = withoutTheirId(run.tries);
  const assumptionRows = assumptions.map((a) => {
    const results = (n: number) => `${n} result${n === 1 ? "" : "s"}`;
    const decided = a.kind === "public" ? (a.decided ? "Public on purpose" : "Not public") : a.kind === "shared" ? (a.decided ? "For everyone signed in" : "Not for everyone signed in") : a.decided ? "May see and change other people's things" : "Only their own things";
    const stake = a.hides ? `If this is wrong, ${results(a.hides)} ${a.hides === 1 ? "is" : "are"} risky.` : !a.decided && a.risky && a.kind !== "role" ? `If it's meant to be ${a.kind === "shared" ? "for everyone signed in" : "public"}, ${results(a.risky)} in the findings ${a.risky === 1 ? "is" : "are"} fine.` : "";
    const sure = a.by === "you" ? ["you", "You said so"] : a.confidence === "low" ? ["low", "Unsure"] : ["high", "High confidence"];
    return `<li class="assume ${sure[0]}" data-id="${esc(a.id)}">
  <div class="awhat"><code class="act">${esc(a.kind === "role" ? roleName(a.about) : a.about)}</code><b class="${a.decided ? "open" : "shut"}">${esc(decided)}</b><span class="sure ${sure[0]}">${sure[1]}</span></div>
  <p>${a.by === "you" ? "" : esc(`${a.reason[0]?.toUpperCase() ?? ""}${a.reason.slice(1)}. `)}${stake ? `<span class="stake">${esc(stake)}</span>` : ""}</p>
  <div class="judge" role="group" aria-label="${esc(`Is this right? ${a.about}`)}"><button class="markbtn right" data-say="right" aria-pressed="false">Right</button><button class="markbtn wrong" data-say="fix" aria-pressed="false">Wrong</button></div>
</li>`;
  });
  // What the closed list says about itself: folding it away must not hide that something in it needs a look.
  const hiding = guesses.filter((a) => a.hides > 0).length;
  const settled = assumptions.length - guesses.length;
  const assumptionChips = [
    unsure ? `<span class="sure low">${unsure} unsure</span>` : "",
    hiding ? `<span class="sure stakes">${hiding} could hide a risk if wrong</span>` : "",
    settled ? `<span class="sure">${settled} you settled</span>` : "",
  ].join("");
  const mapped = new Date(run.finishedAt);

  const cell = (action: string, role: string, side: "own" | "other") => {
    const list = entries
      .filter((e) => e.action === action && e.role === role && (side === "other" ? CROSS.test(e.target) : !CROSS.test(e.target)))
      .sort((a, b) => RANK[a.colour] - RANK[b.colour]);
    const seen = worst(list);
    // Refused spellings around it don't make up for an action nobody could judge.
    const c = seen === "green" && list.some((e) => e.why === NO_EFFECT || showedNothing(e)) ? "grey" : seen;
    if (!c) return `<td class="cell none"><span title="nothing tried"></span></td>`;
    const label = `${action}, ${roleName(role)}, ${side === "own" ? "their own records" : "others' records"}: ${c}`;
    return `<td class="cell ${c}"><button data-ids="${esc(list.map((e) => e.id).join(" "))}" aria-label="${esc(label)}" title="${esc(label)}">${c === "red" ? "!" : c === "yellow" ? "?" : ""}</button></td>`;
  };

  const rowColour = (a: string) => worst(entries.filter((e) => e.action === a)) ?? "grey";

  const notTried = [
    ...(run.rolesNotTried ?? []).map((r) => `<li>Everything as <code>${esc(r)}</code>: your code names this kind of user, but Sentinly couldn't make one to test with</li>`),
    ...(run.gone ? [`<li>${esc(sayGone(run.gone))}</li>`] : []),
    ...(run.kept ? [`<li>${esc(sayKept(run.kept))}</li>`] : []),
    ...(run.unanswered ?? []).map((u) => `<li>No answer to ${esc(sayUnanswered(u))}</li>`),
    ...(run.warnings ?? []).map((s) => `<li>Firebase warns about your rules, ${esc(s)}</li>`),
    ...(run.whoseUnknown ? [`<li>${esc(WHOSE_NOT_SAID)}</li>`] : []),
    ...(run.notTested ?? []).map((s) => `<li>${esc(s)}</li>`),
    ...run.skipped.map((s) => `<li><code>${esc(s.action)}</code>: ${esc(s.reason)}</li>`),
    ...(run.refused ?? []).map((s) => `<li>Anything that needs <code>${esc(s)}</code>: Sentinly's copy of the app isn't allowed to reach other services, so your real ones aren't used</li>`),
    ...(run.blocked ?? []).map((s) => `<li>Anything that needs <code>${esc(s)}</code>: it's outside Sentinly's copy of the app, so the copy was kept from it</li>`),
    ...(run.unwatched ?? []).map((s) => `<li>What <code>${esc(s)}</code> does: your app ran it, and Sentinly only watches Node.js code</li>`),
    ...(run.partly ?? []).map((s) => `<li><code>${esc(s.action)}</code>, only in part: ${esc(s.reason)}</li>`),
    ...withTooDeep(entries).map((e) => `<li><code>${esc(e.action)}</code>: the JSON it answers with is nested too deep to read, so who else gets something from it couldn't be told. Try it by hand.</li>`),
    ...withNothingShown(entries).map((e) => `<li><code>${esc(e.action)}</code>: a new record had nothing in it to see, not even for its owner, so who else can read it wasn't checked. Try it by hand on a record that has some.</li>`),
    ...withoutEffect(entries).map((e) => `<li><code>${esc(e.action)}</code>: no effect to check. ${esc(checkedText(e))} ${esc(hint(e, framework))}</li>`),
    ...[...new Map(run.tries.filter((t) => t.result === "skipped").map((t) => [`${t.action}|${t.reason}`, t])).values()].map(
      (t) => `<li><code>${esc(t.action)}</code> as ${esc(roleName(t.role))}: ${esc(t.reason ?? "skipped")}</li>`,
    ),
  ];

  const findingCards = groups.map((list, i) => {
    const e = together(list);
    const actions = [...new Set(list.map((x) => x.action))];
    const many = actions.length > 1;
    const title = e.rule
      ? ruleSentence(list)
      : !many
      ? sentence(e)
      : e.pass.startsWith("broken_token")
        ? `A request with a tampered sign-in (${e.pass.split(":")[1]?.replace(/_/g, " ") ?? "tampered"}) was accepted on ${actions.length} actions.`
        : `Any website may call ${actions.length} actions with the signed-in user's credentials.`;
    const roles = [...new Set(list.map((x) => roleName(x.role)))];
    const reasons = [...new Set(list.flatMap((x) => x.why.split("; ")))].map((w) => `<span class="chip">${esc(w)}</span>`).join("");
    const seen = list
      .map(
        (x) =>
          `<li>${many ? `<code>${esc(x.action)}</code>` : ""}<span class="who">${esc(roleName(x.role))} → ${esc(x.target)}${x.pass === "main" ? "" : ` (${esc(x.pass.replace(/^(variant|broken_token):/, "").replace(/_/g, " "))})`}</span>${review ? `<span class="marks" data-id="${esc(x.id)}"></span>` : ""}<span class="copy"><code>${esc(command)} replay ${esc(x.id)}</code><button class="copybtn" data-copy="${esc(`${command} replay ${x.id}`)}" aria-label="Copy the replay command">Copy</button></span></li>`,
      )
      .join("");
    const search = `${title} ${e.why} ${actions.join(" ")} ${roles.join(" ")}`.toLowerCase();
    return `<li class="finding ${e.verdict === "wrong" ? "wrong" : "red"}" data-roles="${esc(roles.join("|"))}" data-search="${esc(search)}">
  <div class="fhead"><span class="num">${i + 1}</span><span class="sev">${e.verdict === "wrong" ? "Marked wrong" : "Risky"}</span>${e.rule ? `<code class="act">${esc(ruleAt(e))}</code>` : many ? `<span class="scope">whole app</span>` : `<code class="act">${esc(e.action)}</code>`}</div>
  <h3>${esc(title)}</h3>${e.verdict === "wrong" ? '<span class="marked">marked wrong</span>' : ""}
  <div class="chips">${reasons}</div>
${e.rule ? `  <div class="rule"><span class="fixlabel">The rule that lets it through, in match ${esc(e.rule.match)}</span><code>${esc(e.rule.allow)}</code></div>
` : ""}  <div class="fix"><span class="fixlabel">Suggested fix</span>${e.rule ? sayFix(hint(e, framework)) : esc(hint(e, framework))}</div>
  <details><summary>Seen ${list.length} time${list.length === 1 ? "" : "s"}${many ? `, on ${actions.length} actions` : ""}, as ${esc(roles.join(", "))}</summary><ul class="seen">${seen}</ul></details>
</li>`;
  });

  const bar = (["red", "yellow", "expected", "green", "grey"] as const)
    .filter((c) => counts[c] > 0)
    .map((c) => `<span class="seg ${c}" style="width:${((100 * counts[c]) / total).toFixed(2)}%" title="${counts[c]} ${c}"></span>`)
    .join("");
  const ring = (pct: number) =>
    `<svg viewBox="0 0 36 36" class="ring" aria-hidden="true"><circle cx="18" cy="18" r="15.9" class="track"/><circle cx="18" cy="18" r="15.9" class="fill" stroke-dasharray="${pct} ${100 - pct}" transform="rotate(-90 18 18)"/></svg>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(project?.name ?? lock.app)} · Sentinly report</title>
<style>
:root {
  --bg: #f6f7fb; --card: #ffffff; --ink: #111827; --soft: #5b6472; --faint: #8a93a3; --line: #e6e8ef; --code: #f1f3f8;
  --red: #e5484d; --red-bg: #fdecec; --yellow: #f5a524; --yellow-bg: #fff6e5; --expected: #4f8ff7; --expected-bg: #eaf2ff;
  --green: #30a46c; --green-bg: #e7f6ee; --grey: #c1c7d0; --grey-bg: #f1f3f6; --accent: #6d5efc; --hero1: #141a33; --hero2: #2b1f5c;
  --shadow: 0 1px 2px rgba(16,24,40,.06), 0 4px 16px rgba(16,24,40,.06); --radius: 14px;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #0c0f17; --card: #141925; --ink: #e8ebf2; --soft: #a3acbd; --faint: #7b8496; --line: #252c3b; --code: #1b2130;
    --red-bg: #3a1618; --yellow-bg: #3a2c10; --expected-bg: #13233f; --green-bg: #11291d; --grey-bg: #1b2130; --shadow: 0 1px 2px rgba(0,0,0,.4); }
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body { margin: 0; font: 15px/1.55 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; color: var(--ink); background: var(--bg); -webkit-font-smoothing: antialiased; }
code, pre { font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; }
a { color: var(--accent); }
.wrap { max-width: 1180px; margin: 0 auto; padding: 0 20px; }

/* hero */
.hero { background: radial-gradient(1200px 400px at 80% -10%, rgba(109,94,252,.45), transparent 60%), linear-gradient(135deg, var(--hero1), var(--hero2)); color: #fff; padding: 22px 0 28px; }
.brand { display: flex; align-items: center; gap: 10px; font-weight: 650; letter-spacing: .2px; }
.brand svg { width: 26px; height: 26px; }
.brand .app { margin-left: auto; font-weight: 500; opacity: .8; font-size: 13px; text-align: right; }
.headline { display: grid; grid-template-columns: 1.3fr 1fr; gap: 24px; align-items: end; margin-top: 26px; }
.headline h1 { font-size: 34px; line-height: 1.15; margin: 0 0 6px; letter-spacing: -.5px; }
.headline .project { color: #b9b0ff; overflow-wrap: anywhere; }
.headline p { margin: 0; opacity: .8; }
.verdict { display: inline-flex; align-items: center; gap: 8px; padding: 6px 12px; border-radius: 99px; font-weight: 600; font-size: 13px; margin-bottom: 12px; }
.verdict.bad { background: rgba(229,72,77,.18); color: #ffb4b6; } .verdict.ok { background: rgba(48,164,108,.2); color: #9ee6be; } .verdict.part { background: rgba(245,165,36,.18); color: #ffd38a; }
.verdict i { width: 8px; height: 8px; border-radius: 50%; background: currentColor; box-shadow: 0 0 0 4px rgba(255,255,255,.08); }
.meter { background: rgba(255,255,255,.08); border-radius: 12px; padding: 14px; backdrop-filter: blur(4px); }
.meter .label { display: flex; justify-content: space-between; font-size: 12px; opacity: .8; margin-bottom: 8px; }
.bar { display: flex; height: 12px; border-radius: 99px; overflow: hidden; background: rgba(255,255,255,.12); }
.seg.red { background: var(--red); } .seg.yellow { background: var(--yellow); } .seg.expected { background: var(--expected); } .seg.green { background: var(--green); } .seg.grey { background: #8f97a6; }
.keys { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 10px; font-size: 12px; }
.keys span { display: inline-flex; align-items: center; gap: 6px; } .keys i { width: 9px; height: 9px; border-radius: 3px; display: inline-block; }
.stats { display: grid; grid-template-columns: repeat(5, 1fr); gap: 12px; margin-top: 22px; }
.stat { background: rgba(255,255,255,.07); border: 1px solid rgba(255,255,255,.1); border-radius: 12px; padding: 12px 14px; display: flex; align-items: center; gap: 12px; }
.stat b { display: block; font-size: 24px; line-height: 1.1; font-weight: 700; }
.stat span { font-size: 12.5px; opacity: .8; }
.stat.red b { color: #ff9ea1; } .stat.yellow b { color: #ffd38a; }
.ring { width: 40px; height: 40px; flex: none; } .ring .track { fill: none; stroke: rgba(255,255,255,.15); stroke-width: 4; } .ring .fill { fill: none; stroke: #9ee6be; stroke-width: 4; stroke-linecap: round; }

/* nav */
nav.tabs { position: sticky; top: 0; z-index: 5; background: color-mix(in srgb, var(--bg) 85%, transparent); backdrop-filter: blur(8px); border-bottom: 1px solid var(--line); }
nav.tabs .wrap { display: flex; gap: 4px; overflow-x: auto; }
nav.tabs a { padding: 12px 14px; color: var(--soft); text-decoration: none; font-weight: 600; font-size: 14px; border-bottom: 2px solid transparent; white-space: nowrap; }
nav.tabs a:hover { color: var(--ink); border-bottom-color: var(--accent); }
nav.tabs .count { background: var(--red-bg); color: var(--red); border-radius: 99px; padding: 1px 8px; margin-left: 6px; font-size: 12px; }

section { padding: 28px 0 8px; scroll-margin-top: 50px; }
section > .wrap > h2 { font-size: 20px; margin: 0 0 4px; letter-spacing: -.2px; }
.lead { color: var(--soft); margin: 0 0 16px; }

/* toolbar */
.toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 14px; }
.search { flex: 1 1 240px; display: flex; align-items: center; gap: 8px; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 8px 12px; box-shadow: var(--shadow); }
.search input { border: 0; outline: 0; background: transparent; color: var(--ink); font: inherit; width: 100%; }
.pillbtn { border: 1px solid var(--line); background: var(--card); color: var(--soft); border-radius: 99px; padding: 6px 12px; font: inherit; font-size: 13px; cursor: pointer; }
.pillbtn.on { background: var(--ink); color: var(--card); border-color: var(--ink); }

/* findings */
ol.findings { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
.finding { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); padding: 16px 18px 14px; box-shadow: var(--shadow); position: relative; overflow: hidden; }
.finding::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 4px; background: var(--red); }
.finding.wrong::before { background: #a855f7; }
.fhead { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--faint); }
.num { width: 22px; height: 22px; border-radius: 7px; background: var(--red-bg); color: var(--red); display: grid; place-items: center; font-weight: 700; font-size: 12px; }
.sev { font-weight: 700; color: var(--red); text-transform: uppercase; letter-spacing: .6px; font-size: 11px; }
.finding.wrong .num { background: #f3e8ff; color: #9333ea; } .finding.wrong .sev { color: #9333ea; }
.scope { background: var(--expected-bg); color: var(--expected); padding: 1px 8px; border-radius: 99px; font-weight: 600; }
.act { background: var(--code); padding: 2px 8px; border-radius: 6px; color: var(--soft); }
.finding h3 { font-size: 16px; line-height: 1.4; margin: 8px 0 8px; }
.marked { display: inline-block; background: #f3e8ff; color: #9333ea; border-radius: 99px; padding: 1px 8px; font-size: 12px; font-weight: 600; margin-bottom: 6px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { background: var(--red-bg); color: var(--red); border-radius: 99px; padding: 2px 10px; font-size: 12.5px; font-weight: 500; }
.fix { margin-top: 12px; background: var(--green-bg); border-radius: 10px; padding: 10px 12px; font-size: 14px; }
.fixlabel { display: block; font-size: 11px; font-weight: 700; letter-spacing: .6px; text-transform: uppercase; color: var(--green); margin-bottom: 2px; }
.rule { margin-top: 12px; background: var(--code); border-radius: 10px; padding: 10px 12px; overflow-wrap: anywhere; }
.fix .write { display: block; margin-top: 6px; overflow-wrap: anywhere; }
.rule .fixlabel { color: var(--soft); text-transform: none; letter-spacing: 0; font-size: 12px; }
details summary { cursor: pointer; color: var(--soft); font-size: 13px; margin-top: 10px; }
ul.seen { list-style: none; padding: 0; margin: 8px 0 0; display: grid; gap: 6px; }
ul.seen li { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; background: var(--code); border-radius: 8px; padding: 6px 8px; font-size: 13px; }
ul.seen .who { color: var(--soft); }
.copy { margin-left: auto; display: inline-flex; gap: 6px; align-items: center; }
.copybtn { border: 1px solid var(--line); background: var(--card); color: var(--soft); border-radius: 6px; padding: 2px 8px; font-size: 12px; cursor: pointer; }
.empty { background: var(--card); border: 1px dashed var(--line); border-radius: var(--radius); padding: 28px; text-align: center; color: var(--soft); }

/* map */
.legend { display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 13px; color: var(--soft); margin-bottom: 12px; }
.legend span { display: inline-flex; align-items: center; gap: 6px; } .legend i { width: 14px; height: 14px; border-radius: 4px; display: inline-block; }
.legend .red, .cell.red button { background: var(--red); } .legend .yellow, .cell.yellow button { background: var(--yellow); }
.legend .expected, .cell.expected button { background: var(--expected); } .legend .green, .cell.green button { background: var(--green); }
.legend .grey, .cell.grey button { background: var(--grey); }
.mapcard { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); overflow: auto; max-height: 75vh; }
table.grid { border-collapse: separate; border-spacing: 0; font-size: 13px; min-width: 100%; }
.grid th, .grid td { padding: 3px 4px; border-bottom: 1px solid var(--line); }
.grid thead th { position: sticky; top: 0; background: var(--card); z-index: 2; font-size: 12px; }
.grid thead tr:nth-child(2) th { top: 30px; color: var(--faint); font-weight: 500; font-size: 11px; }
.grid th.role { text-align: center; border-left: 1px solid var(--line); padding: 8px 6px 4px; white-space: nowrap; }
.grid tbody th { position: sticky; left: 0; background: var(--card); z-index: 1; text-align: left; font-weight: 500; padding: 6px 12px; min-width: 210px; max-width: 320px; }
.grid tbody th code { white-space: normal; word-break: normal; overflow-wrap: normal; }
.grid tbody th .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 8px; vertical-align: middle; }
.grid tbody tr:hover th, .grid tbody tr:hover td { background: var(--grey-bg); }
.cell { width: 34px; text-align: center; } .cell.sideown { border-left: 1px solid var(--line); }
.cell button { width: 28px; height: 24px; border: 0; border-radius: 6px; cursor: pointer; color: #fff; font-weight: 800; font-size: 13px; transition: transform .08s ease; }
.cell button:hover { transform: scale(1.15); } .cell.yellow button { color: #3a2a00; }
.cell.none span { display: inline-block; width: 28px; height: 24px; border-radius: 6px; background: repeating-linear-gradient(45deg, var(--grey-bg), var(--grey-bg) 4px, transparent 4px, transparent 8px); }
tr.calm.hidden { display: none; }

/* assumptions */
.fold { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
.fold > summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin: 0; padding: 14px 16px; color: var(--ink); font-size: 14px; list-style: none; user-select: none; }
.fold > summary::-webkit-details-marker { display: none; }
.fold > summary:hover { background: var(--code); }
.fold > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; border-radius: var(--radius); }
.foldname { font-size: 16px; font-weight: 650; }
.foldbtn { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; background: var(--accent); color: #fff; border-radius: 99px; padding: 6px 12px 6px 16px; font-size: 13.5px; font-weight: 600; }
.foldbtn svg { transition: transform .15s ease; }
.fold[open] .foldbtn svg { transform: rotate(180deg); }
.fold[open] .whenshut, .fold:not([open]) .whenopen { display: none; }
@media (prefers-reduced-motion: reduce) { .foldbtn svg { transition: none; } }
ul.assumptions { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--line); }
.assume { display: grid; grid-template-columns: 1fr auto; gap: 2px 16px; padding: 12px 16px; border-top: 1px solid var(--line); }
.assume:first-child { border-top: 0; }
.assume.low { background: color-mix(in srgb, var(--yellow-bg) 55%, var(--card)); }
.awhat { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: 14px; min-width: 0; }
.awhat code { overflow-wrap: anywhere; }
.assume p { grid-column: 1; margin: 0; color: var(--soft); font-size: 13.5px; overflow-wrap: anywhere; }
.assume .stake { color: var(--ink); font-weight: 500; }
.sure { font-size: 12px; border-radius: 99px; padding: 1px 9px; background: var(--grey-bg); color: var(--soft); }
.sure.low { background: var(--yellow); color: #3a2a00; font-weight: 600; }
.sure.stakes { background: var(--yellow-bg); color: var(--ink); }
.judge { grid-column: 2; grid-row: 1 / span 2; align-self: center; display: flex; gap: 6px; }
.judge .markbtn { padding: 5px 14px; font-size: 13px; }
.markbtn.right[aria-pressed="true"] { background: var(--green); border-color: var(--green); color: #fff; }
.markbtn.wrong[aria-pressed="true"] { background: #a855f7; border-color: #a855f7; color: #fff; }
.fixbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-top: 12px; background: var(--card); border: 1px solid var(--accent); border-radius: var(--radius); padding: 12px 16px; box-shadow: var(--shadow); }
.fixbar[hidden] { display: none; }
.fixbar code { flex: 1 1 260px; background: var(--code); border-radius: 8px; padding: 8px 10px; overflow-wrap: anywhere; }
.fixbar .copybtn { padding: 6px 14px; font-size: 13px; }
a.verdict { color: #ffd38a; background: rgba(245,165,36,.18); text-decoration: none; margin-left: 8px; }
nav.tabs .count.ask { background: var(--yellow-bg); color: var(--ink); }

/* not checked */
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.panel { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); padding: 16px 18px; box-shadow: var(--shadow); }
.panel h3 { margin: 0 0 8px; font-size: 15px; } .panel ul { margin: 0; padding-left: 18px; color: var(--soft); } .panel li { margin: 4px 0; }

/* drawer */
dialog { border: 0; padding: 0; margin: 0 0 0 auto; height: 100vh; max-height: 100vh; width: min(560px, 100vw); background: var(--card); color: var(--ink); box-shadow: -10px 0 40px rgba(0,0,0,.2); }
dialog::backdrop { background: rgba(10,12,20,.45); backdrop-filter: blur(2px); }
.dhead { position: sticky; top: 0; background: var(--card); padding: 18px 20px 12px; border-bottom: 1px solid var(--line); display: flex; gap: 12px; align-items: flex-start; }
.dhead h3 { margin: 0; font-size: 16px; } .dhead p { margin: 2px 0 0; color: var(--soft); font-size: 13px; }
.close { margin-left: auto; border: 0; background: var(--grey-bg); color: var(--ink); width: 32px; height: 32px; border-radius: 8px; font-size: 18px; cursor: pointer; flex: none; }
.dbody { padding: 8px 20px 24px; }
.entry { border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; margin-top: 12px; }
.entry.red { border-color: color-mix(in srgb, var(--red) 40%, var(--line)); background: color-mix(in srgb, var(--red-bg) 50%, var(--card)); }
.entry.yellow { border-color: color-mix(in srgb, var(--yellow) 40%, var(--line)); }
.entry p { margin: 4px 0; font-size: 14px; } .entry b { font-weight: 600; }
.pill { display: inline-block; padding: 1px 9px; border-radius: 99px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .5px; color: #fff; margin-right: 6px; vertical-align: 1px; }
.pill.red { background: var(--red); } .pill.yellow { background: var(--yellow); color: #3a2a00; } .pill.expected { background: var(--expected); } .pill.green { background: var(--green); } .pill.grey { background: var(--grey); color: #222; }
.kv { display: grid; grid-template-columns: 130px 1fr; gap: 4px 10px; font-size: 13.5px; margin: 8px 0; } .kv dt { color: var(--faint); } .kv dd { margin: 0; word-break: break-word; }
pre { background: var(--code); padding: 10px 12px; border-radius: 8px; white-space: pre-wrap; word-break: break-all; margin: 6px 0; }
.dfix { background: var(--green-bg); border-radius: 8px; padding: 8px 10px; font-size: 13.5px; margin: 8px 0; }

footer { color: var(--faint); font-size: 13px; padding: 30px 0 40px; text-align: center; }
.toast { position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%) translateY(20px); background: var(--ink); color: var(--card); padding: 8px 14px; border-radius: 99px; font-size: 13px; opacity: 0; transition: all .2s ease; pointer-events: none; }
.toast.show { opacity: 1; transform: translateX(-50%); }
.marks { display: inline-flex; gap: 4px; }
.markbtn { border: 1px solid var(--line); background: var(--card); color: var(--soft); border-radius: 99px; padding: 2px 10px; font: inherit; font-size: 12px; cursor: pointer; }
.markbtn.expected.on { background: var(--green); border-color: var(--green); color: #fff; }
.markbtn.wrong.on { background: #a855f7; border-color: #a855f7; color: #fff; }
.reviewbar { background: #a855f7; color: #fff; text-align: center; padding: 8px 12px; font-size: 13px; font-weight: 600; }

@media (max-width: 860px) {
  .headline { grid-template-columns: 1fr; } .stats { grid-template-columns: repeat(2, 1fr); } .cols { grid-template-columns: 1fr; }
  .headline h1 { font-size: 26px; }
}
@media (max-width: 600px) {
  .wrap { padding: 0 14px; } .grid tbody th { min-width: 150px; max-width: 190px; font-size: 12px; }
  dialog { margin: auto 0 0 0; width: 100vw; height: auto; max-height: 85vh; border-radius: 18px 18px 0 0; }
  .kv { grid-template-columns: 1fr; } .copy { margin-left: 0; }
  .foldname { flex: 1 1 calc(100% - 130px); } .foldbtn { order: 1; } .fold > summary .sure { order: 2; }
  .assume { grid-template-columns: 1fr; } .judge { grid-column: 1; grid-row: auto; margin-top: 6px; } a.verdict { margin-left: 0; }
}
</style>
</head>
<body>
${review ? '<div class="reviewbar">Review mode: mark each entry Expected or Wrong. Every mark is saved straight into sentinly/sentinly.lock.' + (assumptions.length ? " Assumptions are corrected with the command shown under them." : "") + '</div>' : ""}
<header class="hero">
  <div class="wrap">
    <div class="brand">
      <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 2 4 7v8c0 7.2 5.1 13.4 12 15 6.9-1.6 12-7.8 12-15V7z" fill="#8b7dff"/><path d="m10.5 16 3.7 3.7 7.4-7.4" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      Sentinly
      <span class="app">${project?.folder ? `In the folder ${esc(project.folder)}<br>` : ""}${esc(lock.app)}<br>Mapped ${esc(mapped.toUTCString())}</span>
    </div>
    <div class="headline">
      <div>
        <div class="verdict ${groups.length ? "bad" : short || run.whoseUnknown ? "part" : "ok"}"><i></i>${esc(verdictLine)}</div>${guesses.length ? `<a class="verdict" href="#assumptions"><i></i>${guesses.length} guess${guesses.length === 1 ? "" : "es"} to check${unsure ? `, ${unsure} unsure` : ""}</a>` : ""}
        <h1>Who can do what in ${project ? `<span class="project">${esc(project.name)}</span>` : "your app"}</h1>
        <p>Sentinly signed in as every kind of user, ${run.gone ? "tried actions on their own and others' records until the app stopped answering" : "tried every action on their own and others' records"}, and wrote down what got through.</p>
      </div>
      <div class="meter">
        <div class="label"><span>All ${entries.length} results</span><span>${counts.red} risky · ${counts.yellow} need a look</span></div>
        <div class="bar">${bar}</div>
        <div class="keys"><span><i class="seg red"></i>risky</span><span><i class="seg yellow"></i>needs a look</span><span><i class="seg expected"></i>expected by config</span><span><i class="seg green"></i>refused or own</span><span><i class="seg grey"></i>not checked</span></div>
      </div>
    </div>
    <div class="stats">
      <div class="stat red"><div><b>${groupFindings(red).length}</b><span>look risky</span></div></div>
      <div class="stat yellow"><div><b>${looks.length}</b><span>need a look</span></div></div>
      <div class="stat"><div><b>${lock.roles.length}</b><span>roles, signed out included</span></div></div>
      <div class="stat"><div><b>${actions.length}</b><span>actions · ${tried} tries</span></div></div>
      <div class="stat">${ring(coverage)}<div><b>${coverage}%</b><span>of actions tried</span></div></div>
    </div>
  </div>
</header>

<nav class="tabs"><div class="wrap">${assumptions.length ? `<a href="#assumptions">Assumptions${guesses.length ? `<span class="count ask">${guesses.length}</span>` : ""}</a>` : ""}<a href="#findings">Findings<span class="count">${groups.length}</span></a><a href="#map">Access map</a><a href="#unchecked">Not checked</a></div></nav>

${
  assumptions.length
    ? `<section id="assumptions"><div class="wrap">
<h2>Assumptions</h2>
<p class="lead">What Sentinly worked out by itself. The findings below depend on it, so mark anything that's wrong. An unsure one counts as not allowed, so it can't hide a hole.</p>
<details class="fold" id="assumed"><summary><span class="foldname">${assumptions.length} assumption${assumptions.length === 1 ? "" : "s"}</span>${assumptionChips}<span class="foldbtn"><span class="whenshut">Show</span><span class="whenopen">Hide</span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></span></summary>
<ul class="assumptions">
${assumptionRows.join("\n")}
</ul></details>
<div class="fixbar" id="fixbar" hidden><span>Save this and run again:</span><code id="fixcmd" data-command="${esc(command)}"></code><button class="copybtn" id="fixcopy">Copy</button></div>
</div></section>

`
    : ""
}<section id="findings"><div class="wrap">
<h2>Findings</h2>
<p class="lead">What looks like a hole, grouped by ${entries.some((e) => e.rule) ? "the rule that lets it through" : "action"}. Each one says what happened, why it's risky and how to fix it. Replay any of them with the command shown.</p>
${
  groups.length
    ? `<div class="toolbar"><label class="search"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input id="q" type="search" placeholder="Search findings, actions or roles" aria-label="Search findings"></label>${[...new Set(findings.map((e) => roleName(e.role)))]
        .map((r) => `<button class="pillbtn rolefilter" data-role="${esc(r)}">${esc(r)}</button>`)
        .join("")}</div>
<ol class="findings" id="findinglist">
${findingCards.join("\n")}
</ol>`
    : run.whoseUnknown
      ? `<div class="empty">${esc(WHOSE_NO_VERDICT)}. ${esc(WHOSE_NOT_SAID)}</div>`
    : short
      ? `<div class="empty">Nothing looks risky so far, but this run isn't complete: ${esc(short)}. ${run.gone ? "What came after that wasn't tried." : "Sentinly can't tell what that did."} It's under “Not checked”.${unplaced ? ` ${unplaced} of your routes ${unplaced === 1 ? "wasn't" : "weren't"} tried either.` : ""}</div>`
      : `<div class="empty">Nothing looks risky. Every red rule passed.${unplaced ? ` But ${unplaced} of your routes ${unplaced === 1 ? "wasn't" : "weren't"} tried, as Sentinly can't tell where ${unplaced === 1 ? "it is" : "they are"}. They're under “Not tried”, with how to have them tried.` : ""}${noId.length ? ` But nobody was tried on somebody else's record with ${listed(noId.map((a) => `<code>${esc(a)}</code>`))}, as Sentinly couldn't find out which ID is whose. Try ${noId.length === 1 ? "it" : "them"} by hand.` : ""}</div>`
}
</div></section>

<section id="map"><div class="wrap">
<h2>Who can do what</h2>
<p class="lead">One row per action, two cells per role: on their own records (or no record), and on others' records. Tap any cell for the requests behind it.</p>
<div class="toolbar"><button class="pillbtn on" id="calm">Show only rows with something to look at</button></div>
<div class="legend"><span><i class="red"></i>risky</span><span><i class="yellow"></i>needs a look</span><span><i class="expected"></i>expected by config</span><span><i class="green"></i>refused, or their own</span><span><i class="grey"></i>not checked</span></div>
<div class="mapcard"><table class="grid">
<thead><tr><th></th>${roles.map((r) => `<th class="role" colspan="2">${esc(roleName(r))}</th>`).join("")}</tr>
<tr><th></th>${roles.map(() => `<th class="sub2">own</th><th class="sub2">others</th>`).join("")}</tr></thead>
<tbody>
${actions
  .map((a) => {
    const c = rowColour(a);
    const calm = c !== "red" && c !== "yellow";
    return `<tr class="${calm ? "calm hidden" : ""}"><th title="${esc(a)}"><span class="dot" style="background:var(--${c})"></span><code>${esc(a).replace(/\//g, "/<wbr>")}</code></th>${roles
      .map((r) => cell(a, r, "own").replace('class="cell ', 'class="cell sideown ') + cell(a, r, "other"))
      .join("")}</tr>`;
  })
  .join("\n")}
</tbody></table></div>
</div></section>

<section id="unchecked"><div class="wrap">
<h2>Not checked</h2>
<p class="lead">A clean report only covers what was tried. Here is what wasn't, or couldn't be checked.</p>
<div class="cols">
  <div class="panel"><h3>In this run</h3><ul>${notTried.join("\n") || "<li>Everything found was tried and could be checked.</li>"}</ul></div>
  <div class="panel"><h3>${firebase ? "What a test of your rules can't see" : "What the general mode can't see"}</h3><ul>${(firebase ? FIREBASE_BLIND_SPOTS : BLIND_SPOTS).map((b) => `<li>${esc(b)}</li>`).join("")}</ul></div>
</div>
</div></section>

<footer><div class="wrap">Made by Sentinly on your own machine. Nothing was sent anywhere else. Something wrong or unclear in this report? <a href="${FEEDBACK_URL}">Tell us</a>.</div></footer>

<dialog id="details" aria-labelledby="dtitle"><div class="dhead"><div><h3 id="dtitle"></h3><p id="dsub"></p></div><button class="close" aria-label="Close">&times;</button></div><div class="dbody" id="body"></div></dialog>
<div class="toast" id="toast">Copied</div>
<script type="application/json" id="data">${scriptJson(details)}</script>
${review ? `<script type="application/json" id="review">${scriptJson({ token: review.token })}</script>` : ""}
<script>
(function () {
  var data = JSON.parse(document.getElementById("data").textContent);
  var dialog = document.getElementById("details");
  var body = document.getElementById("body");
  var toast = document.getElementById("toast");
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; }
  function kv(dl, k, v) { dl.appendChild(el("dt", "", k)); dl.appendChild(el("dd", "", v)); }
  var reviewEl = document.getElementById("review");
  var token = reviewEl ? JSON.parse(reviewEl.textContent).token : null;
  function markButtons(id) {
    var wrap = el("span", "marks");
    [["expected", "Expected"], ["wrong", "Wrong"]].forEach(function (pair) {
      var b = el("button", "markbtn " + pair[0], pair[1]);
      b.setAttribute("data-verdict", pair[0]);
      if (data[id].verdict === pair[0]) b.classList.add("on");
      b.addEventListener("click", function () {
        var verdict = data[id].verdict === pair[0] ? "unreviewed" : pair[0];
        fetch("/api/verdict", { method: "POST", headers: { "Content-Type": "application/json", "X-Sentinly-Token": token }, body: JSON.stringify({ id: id, verdict: verdict }) })
          .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
          .then(function () {
            data[id].verdict = verdict;
            document.querySelectorAll('.marks[data-id="' + id + '"] .markbtn, .marks.for-' + id + ' .markbtn').forEach(function (x) {
              x.classList.toggle("on", x.getAttribute("data-verdict") === verdict);
            });
            toast.textContent = verdict === "unreviewed" ? "Mark cleared" : "Saved as " + verdict; toast.classList.add("show");
            setTimeout(function () { toast.classList.remove("show"); toast.textContent = "Copied"; }, 1200);
          })
          .catch(function () { toast.textContent = "Couldn't save: is sentinly review still running?"; toast.classList.add("show"); setTimeout(function () { toast.classList.remove("show"); toast.textContent = "Copied"; }, 2500); });
      });
      wrap.appendChild(b);
    });
    wrap.classList.add("for-" + id);
    return wrap;
  }
  if (token) document.querySelectorAll(".marks[data-id]").forEach(function (m) { var b = markButtons(m.getAttribute("data-id")); while (b.firstChild) m.appendChild(b.firstChild); });
  function role(r) { return r === "anonymous" ? "Signed out" : r === "broken_token" ? "Tampered sign-in" : r.replace(/_/g, " "); }
  function copy(text) {
    var done = function () { toast.classList.add("show"); setTimeout(function () { toast.classList.remove("show"); }, 1200); };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, done); else done();
  }
  function entryBox(d) {
    var box = el("div", "entry " + d.colour);
    var head = el("p"); head.appendChild(el("span", "pill " + d.colour, d.colour === "expected" ? "expected" : d.colour)); head.appendChild(document.createTextNode(d.sentence)); box.appendChild(head);
    if (d.hint) { var f = el("div", "dfix"); f.appendChild(el("b", "", "Suggested fix: ")); f.appendChild(document.createTextNode(d.hint)); box.appendChild(f); }
    var dl = el("dl", "kv");
    if (d.seen.length > 1) kv(dl, "Seen", d.seen.length + " times: " + d.seen.join(", "));
    kv(dl, "Why", d.why);
    if (d.rule) kv(dl, "Rule", d.rule);
    if (d.checked) kv(dl, "Before and after", d.checked);
    kv(dl, "Target", d.target + (d.pass !== "main" ? " (" + d.pass.replace(/_/g, " ") + ")" : ""));
    kv(dl, "Answer", d.answer);
    if (d.fields.length) kv(dl, "Fields returned", d.fields.join(", "));
    if (d.theirs.length || d.leaks.length) kv(dl, "Others' data in it", (d.theirs.length ? d.theirs : d.leaks).join(", "));
    if (d.notes.length) kv(dl, "Notes", d.notes.join(", ").replace(/_/g, " "));
    kv(dl, "Verdict", d.verdict);
    box.appendChild(dl);
    if (d.request) { box.appendChild(el("b", "", "Request")); box.appendChild(el("pre", "", d.request)); }
    if (token) box.appendChild(markButtons(d.id));
    var rp = el("pre", "", d.replay); box.appendChild(rp);
    var cb = el("button", "copybtn", "Copy replay command"); cb.addEventListener("click", function () { copy(d.replay); }); box.appendChild(cb);
    return box;
  }
  document.querySelectorAll(".cell button").forEach(function (b) {
    b.addEventListener("click", function () {
      body.textContent = "";
      var ids = b.getAttribute("data-ids").split(" ");
      var first = data[ids[0]];
      document.getElementById("dtitle").textContent = first.action;
      document.getElementById("dsub").textContent = role(first.role) + " · " + ids.length + " result" + (ids.length === 1 ? "" : "s");
      var folded = null;
      // The same thing seen in several tries is shown once, with all of them listed.
      var boxes = [];
      ids.forEach(function (id) {
        var d = Object.assign({}, data[id]);
        var tag = d.target + (d.pass !== "main" ? " (" + d.pass.replace(/_/g, " ") + ")" : "") + " " + id;
        var same = boxes.filter(function (x) { return x.colour === d.colour && x.why === d.why && x.hint === d.hint && x.verdict === d.verdict; })[0];
        if (same && !token) same.seen.push(tag); else { d.seen = [tag]; boxes.push(d); }
      });
      boxes.forEach(function (d) {
        var box = entryBox(d);
        if (d.colour === "red" || d.colour === "yellow") { body.appendChild(box); return; }
        if (!folded) { folded = el("details"); folded.appendChild(el("summary", "", "")); body.appendChild(folded); }
        folded.appendChild(box);
      });
      if (folded) folded.firstChild.textContent = (folded.children.length - 1) + " more, refused or fine";
      if (dialog.showModal) dialog.showModal(); else dialog.setAttribute("open", "");
    });
  });
  dialog.querySelector(".close").addEventListener("click", function () { dialog.close ? dialog.close() : dialog.removeAttribute("open"); });
  dialog.addEventListener("click", function (e) { if (e.target === dialog) dialog.close(); });
  document.querySelectorAll(".copybtn[data-copy]").forEach(function (b) { b.addEventListener("click", function () { copy(b.getAttribute("data-copy")); }); });

  // Assumptions: a link to them opens the list too.
  var assumed = document.getElementById("assumed");
  if (assumed) {
    document.querySelectorAll('a[href="#assumptions"]').forEach(function (a) { a.addEventListener("click", function () { assumed.open = true; }); });
    if (location.hash === "#assumptions") assumed.open = true;
  }

  // One command for everything marked.
  var fixbar = document.getElementById("fixbar");
  if (fixbar) {
    var fixcmd = document.getElementById("fixcmd");
    var said = { fix: [], right: [] };
    document.querySelectorAll(".judge button").forEach(function (b) {
      b.addEventListener("click", function () {
        var id = b.closest(".assume").getAttribute("data-id");
        var on = b.getAttribute("aria-pressed") !== "true";
        b.parentNode.querySelectorAll("button").forEach(function (x) { x.setAttribute("aria-pressed", String(x === b && on)); });
        ["fix", "right"].forEach(function (k) { said[k] = said[k].filter(function (x) { return x !== id; }); });
        if (on) said[b.getAttribute("data-say")].push(id);
        var text = ["fix", "right"].filter(function (k) { return said[k].length; }).map(function (k) { return " --" + k + " " + said[k].join(" "); }).join("");
        fixcmd.textContent = fixcmd.getAttribute("data-command") + text;
        fixbar.hidden = !text;
      });
    });
    document.getElementById("fixcopy").addEventListener("click", function () { copy(fixcmd.textContent); });
  }

  // Findings: search and role filters.
  var q = document.getElementById("q");
  var on = {};
  function filter() {
    var text = q ? q.value.trim().toLowerCase() : "";
    var roles = Object.keys(on).filter(function (k) { return on[k]; });
    document.querySelectorAll("li.finding").forEach(function (li) {
      var okText = !text || li.getAttribute("data-search").indexOf(text) >= 0;
      var okRole = !roles.length || li.getAttribute("data-roles").split("|").some(function (r) { return roles.indexOf(r) >= 0; });
      li.style.display = okText && okRole ? "" : "none";
    });
  }
  if (q) q.addEventListener("input", filter);
  document.querySelectorAll(".rolefilter").forEach(function (b) {
    b.addEventListener("click", function () { var r = b.getAttribute("data-role"); on[r] = !on[r]; b.classList.toggle("on", on[r]); filter(); });
  });

  // Map: show only rows with something to look at, or everything.
  var calm = document.getElementById("calm");
  calm.addEventListener("click", function () {
    var only = !calm.classList.contains("on");
    calm.classList.toggle("on", only);
    calm.textContent = only ? "Show only rows with something to look at" : "Showing every action";
    document.querySelectorAll("tr.calm").forEach(function (tr) { tr.classList.toggle("hidden", only); });
  });
})();
</script>
</body>
</html>
`;
}
