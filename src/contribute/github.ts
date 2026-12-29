// What GitHub knows about the project: whether a hole was already reported, whether it takes private
// reports, and whether this clone is behind. Only reads. Without GitHub everything else still works,
// and then nothing is ever called new.
import { splitAction } from "../auth/template.js";
import { partsOf } from "../report/hints.js";
import { plain } from "../said.js";
import { rememberSecret } from "../secrets.js";
import type { Finding } from "./prove.js";
import { contactIn } from "./rules.js";

export interface Report {
  number: number;
  title: string;
  url: string;
  pull: boolean;
  open: boolean;
}

export interface Mark {
  /**
   * reported: somebody described this hole. related: read it first. none: nothing like it was found.
   * unchecked: GitHub couldn't be asked, or not about everything.
   */
  state: "reported" | "related" | "none" | "unchecked";
  /** The reports behind it, closest first. For none: the ones that come nearest. */
  reports: Report[];
}

export interface Looked {
  /** By the finding's number. */
  marks: Map<number, Mark>;
  /** Why duplicates weren't checked, or not all of them. */
  problem?: string;
  /** Is GitHub's private report form on? Undefined when that couldn't be asked. */
  privateReports?: boolean;
  /** A security contact in the owner's own .github repo, which counts for all their repos. */
  contact?: { to: string; file: string; line: number };
  /** How many commits the project has that this clone doesn't. */
  behind?: number;
  archived?: boolean;
  noIssues?: boolean;
}

export interface GitHubOptions {
  api?: string;
  token?: string;
  fetch?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

interface Item {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: string;
  pull_request?: unknown;
}

class NoAnswer extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** A project this small is read whole, instead of searched. */
const PAGES = 3;
const WAITS = 3;

class GitHub {
  private waits = 0;
  constructor(private readonly o: Required<Omit<GitHubOptions, "token">> & { token?: string }) {}

  async get<T>(path: string, accept = "application/vnd.github+json"): Promise<T> {
    let res: Response;
    try {
      res = await this.o.fetch(`${this.o.api.replace(/\/+$/, "")}${path}`, {
        headers: { Accept: accept, "User-Agent": "sentinly", "X-GitHub-Api-Version": "2022-11-28", ...(this.o.token ? { Authorization: `Bearer ${this.o.token}` } : {}) },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new NoAnswer("GitHub couldn't be reached");
    }
    if (res.status === 401 && this.o.token) {
      // An old token shouldn't stop what needs none.
      this.o.token = undefined;
      return this.get(path, accept);
    }
    if (res.status === 403 || res.status === 429) {
      const seconds = Number(res.headers.get("retry-after")) || Number(res.headers.get("x-ratelimit-reset")) - Date.now() / 1000;
      if (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after")) {
        // Searches are counted by the minute. The other limit is by the hour, which nobody waits for.
        if (seconds <= 65 && this.waits++ < WAITS) {
          this.o.log("GitHub only takes a few searches a minute, so this waits for the next one");
          await this.o.wait(Math.max(1, seconds + 1) * 1000);
          return this.get(path, accept);
        }
        throw new NoAnswer(`GitHub's limit for ${this.o.token ? "your token" : "requests without a token"} is used up${this.o.token ? "" : ". With GITHUB_TOKEN set it's higher"}`, res.status);
      }
    }
    if (!res.ok) throw new NoAnswer(`GitHub answered ${res.status}`, res.status);
    return (accept.includes("raw") ? await res.text() : await res.json()) as T;
  }
}

/** The path without what differs by record, for finding it in somebody's text: /api/notes/{}. */
const bare = (path: string) => path.split("?")[0]!.replace(/\/+$/, "").toLowerCase();
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const OTHERS = /\b(idor|bola|un-?authori[sz]ed|authori[sz]ation|permissions?|access control|owner(ship)?s?|(an)?other('s)? (users?|accounts?|people|persons?|members?|customers?)|any(one|body)|any (\w+[- ])?(user|member|customer|account)s?|someone else|somebody else|not (the|their) own|privileges?|security|vulnerab\w+|escalat\w+)\b/i;
const ROLE = /\b(roles?|admins?|administrators?|privileges?|escalat\w+|mass[- ]assign\w+|is_?admin|promot\w+)\b/i;
const OUT = /\b(unauthenticated|without (being )?(sign|log)(ing|ged)?[- ]?in|signed[- ]out|logged[- ]out|anonymous(ly)?|no (auth\w*|login|sign-?in)|not (signed|logged) in|public(ly)?|missing auth\w*)\b/i;
const VERBS = {
  read: /\b(reads?|views?|see[ns]?|fetch\w*|gets?|access\w*|leak\w*|expos\w*|disclos\w*|download\w*|list\w*)\b/i,
  delete: /\b(delet\w*|remov\w*|destroy\w*)\b/i,
  change: /\b(edit\w*|updat\w*|chang\w*|modif\w*|overwrit\w*|replac\w*|tamper\w*|set(s|ting)?|promot\w*|escalat\w*|giv(e|es|ing)|becom\w*|creat\w*|add\w*)\b/i,
};

/** What people call a job that stopped, and something in a name that isn't theirs. */
const STOPS = /\b(crash\w*|fail\w*|stop(s|ped|ping)?|stuck|block\w*|break(s|ing)?|broken?|hang(s|ing)?|throw\w*|exceptions?|errors?|denial[- ]of[- ]service|dos)\b/i;
const BAD_ONE = /\b(missing|undefined|null|empty|without|invalid|malformed|bad|one (record|document|item|entry))\b/i;
const FAKES = /\b(impersonat\w*|forg(e[sd]?|ing|ery)|fak(e[sd]?|ing)|spoof\w*|on behalf|(some|any)(one|body)( else)?'s name|(an)?other \w+'s name|as (another|somebody|someone|any)\b|mass[- ]assign\w+)/i;

interface Wanted {
  /** With one of the project's functions: what it works on. The noun is the function then. */
  around?: RegExp;
  /** Without this it's only related: a function fails for more than one reason. */
  needs?: RegExp;
  noun: string;
  nounRe: RegExp;
  path: string;
  pathRe: RegExp;
  method: string;
  verb: RegExp;
  kind: RegExp;
}

const nounOf = (noun: string): RegExp => new RegExp(`\\b${escaped(noun.toLowerCase()).split(/[\s_-]+/).join("[\\s_-]?").replace(/y$/, "(?:y|ie)")}(?:s|es)?\\b`, "i");

/** What somebody who reported this would have written about. */
export function wantedFor(f: Pick<Finding, "action" | "entries">): Wanted {
  const e = f.entries[0]!;
  const { method, path } = splitAction(f.action);
  const { noun } = partsOf(f.action);
  const [, job, fn] = /^(fakes|stops|breaks):(.+)$/.exec(e.pass) ?? [];
  if (fn) {
    const last = fn.split(/[-.]/).at(-1)!;
    const fields = (e.stuck ?? []).map(escaped).join("|");
    const about = new RegExp(`\\b${escaped(last).replace(/(?<=[a-z\d])(?=[A-Z])/g, "[\\s_-]?")}\\b`, "i");
    const kind = job === "fakes" ? FAKES : STOPS;
    return { noun: last, nounRe: about, around: nounOf(noun), path: "", pathRe: /(?!)/, method, verb: kind, kind, ...(job === "fakes" ? {} : { needs: fields ? new RegExp(`${BAD_ONE.source}|\\b(${fields})\\b`, "i") : BAD_ONE }) };
  }
  const parts = bare(path).split("/").map((s) => (/^[{:]/.test(s) ? "[^/\\s\"'`)]+" : escaped(s)));
  const does = e.op ? { get: "read", list: "read", create: "change", update: "change", delete: "delete" }[e.op] : { GET: "read", HEAD: "read", DELETE: "delete" }[method] ?? "change";
  const fixed = bare(path).split("/").filter((s) => s && !/^[{:]/.test(s));
  return {
    noun,
    nounRe: nounOf(noun),
    path: `/${fixed.join("/")}`,
    // /api/notes/12 is the same action as /api/notes/{id}, and not as /api/notes or /api/notes/12/files.
    pathRe: new RegExp(`${parts.join("/")}(?![\\w/{:-])`, "i"),
    method,
    verb: VERBS[does as keyof typeof VERBS],
    kind: e.stuck?.length ? (e.stuck.some((s) => /role|admin|type|level|plan|perm/i.test(s)) || e.pass.startsWith("new_role") ? ROLE : new RegExp(`\\b(mass[- ]assign\\w+|${e.stuck.map(escaped).join("|")})\\b`, "i")) : e.role === "anonymous" ? OUT : OTHERS,
  };
}

/** How close somebody's words come to a finding. 0 is nothing to do with it. */
export function closeness(w: Wanted, title: string, body: string): { state: "reported" | "related" | "near" | "no"; score: number } {
  const all = `${title}\n${body.slice(0, 20_000)}`;
  const at = w.pathRe.exec(all);
  // DELETE /api/notes/1 in it, when this is about reading one.
  const before = at ? /\b(GET|HEAD|POST|PUT|PATCH|DELETE)\s+(?:https?:\/\/[^\s/]+)?$/i.exec(all.slice(Math.max(0, at.index - 60), at.index))?.[1]?.toUpperCase() : undefined;
  const samePath = Boolean(at) && (!before || before === w.method);
  const [named, titled] = [w.nounRe.test(all), w.nounRe.test(title)];
  const wrong = w.kind.test(all);
  const wrongTitled = w.kind.test(title);
  const same = w.verb.test(all);
  const score = (samePath ? 4 : at ? 1 : 0) + (titled ? 2 : named ? 1 : 0) + (wrongTitled ? 3 : wrong ? 2 : 0) + (w.verb.test(title) ? 1 : 0);
  if (samePath && wrong && (w.verb.test(title) || before === w.method || (same && wrongTitled))) return { state: "reported", score };
  if (titled && wrongTitled && w.verb.test(title) && (!w.needs || w.needs.test(all))) return { state: "reported", score };
  if (w.around?.test(title) && wrongTitled) return { state: "related", score: score + 1 };
  if (wrong && (at || titled || (named && wrongTitled))) return { state: "related", score };
  if (at || titled) return { state: "near", score };
  return { state: "no", score: 0 };
}

const reportOf = (i: Item): Report => ({ number: i.number, title: plain(i.title).slice(0, 140), url: i.html_url, pull: Boolean(i.pull_request), open: i.state === "open" });

function markFrom(f: Finding, items: Item[]): Mark {
  const wanted = wantedFor(f);
  const all = items.map((i) => ({ i, ...closeness(wanted, i.title ?? "", i.body ?? "") })).filter((x) => x.state !== "no").sort((a, b) => b.score - a.score || Number(b.i.state === "open") - Number(a.i.state === "open") || b.i.number - a.i.number);
  for (const state of ["reported", "related"] as const) {
    const hits = all.filter((x) => x.state === state);
    // One that's still open comes first: it says more than how close the words are.
    if (hits.length) return { state, reports: [...hits.filter((x) => x.i.state === "open"), ...hits.filter((x) => x.i.state !== "open")].slice(0, 3).map((x) => reportOf(x.i)) };
  }
  return { state: "none", reports: all.slice(0, 3).map((x) => reportOf(x.i)) };
}

/** Search words that GitHub takes as they are. */
const forSearch = (text: string) => text.replace(/["\\]/g, " ").trim();

export async function lookOnGitHub(repo: { owner: string; repo: string }, commit: string, findings: Array<Finding & { n: number }>, options: GitHubOptions & { ownContact?: boolean } = {}): Promise<Looked> {
  if (options.token) rememberSecret(options.token);
  const hub = new GitHub({ api: options.api ?? "https://api.github.com", ...(options.token ? { token: options.token } : {}), fetch: options.fetch ?? fetch, wait: options.wait ?? ((ms) => new Promise((ok) => setTimeout(ok, ms))), log: options.log ?? (() => {}) });
  const at = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
  const looked: Looked = { marks: new Map() };
  const orNothing = <T>(p: Promise<T>): Promise<T | undefined> => p.catch((err: unknown) => {
    if (err instanceof NoAnswer) return undefined;
    throw err;
  });

  const [about, priv, ahead] = await Promise.all([
    orNothing(hub.get<{ archived?: boolean; has_issues?: boolean }>(at)),
    orNothing(hub.get<{ enabled?: boolean }>(`${at}/private-vulnerability-reporting`)),
    orNothing(hub.get<{ ahead_by?: number }>(`${at}/compare/${commit}...HEAD`)),
  ]);
  if (about?.archived) looked.archived = true;
  if (about?.has_issues === false) looked.noIssues = true;
  if (typeof priv?.enabled === "boolean") looked.privateReports = priv.enabled;
  if (ahead?.ahead_by) looked.behind = ahead.ahead_by;
  if (looked.privateReports === false && !options.ownContact) {
    for (const file of ["SECURITY.md", ".github/SECURITY.md"]) {
      const text = await orNothing(hub.get<string>(`/repos/${encodeURIComponent(repo.owner)}/.github/contents/${file}`, "application/vnd.github.raw+json"));
      const contact = text === undefined ? undefined : contactIn(text);
      if (contact) {
        looked.contact = { ...contact, file: `${file} in ${repo.owner}/.github` };
        break;
      }
    }
  }

  if (!findings.length) return looked;
  const items = new Map<number, Item>();
  let whole = false;
  try {
    for (let page = 1; page <= PAGES && !whole; page++) {
      const list = await hub.get<Item[]>(`${at}/issues?state=all&per_page=100&page=${page}`);
      for (const i of list) items.set(i.number, i);
      whole = list.length < 100;
    }
  } catch (err) {
    if (!(err instanceof NoAnswer)) throw err;
    looked.problem = err.message;
  }
  const asked = new Set<string>();
  for (const f of findings) {
    let done = whole;
    if (!whole && !looked.problem) {
      const w = wantedFor(f);
      try {
        for (const words of [forSearch(w.noun), ...(w.around ? [forSearch(partsOf(f.action).noun)] : []), ...(w.path.length > 4 ? [`"${forSearch(w.path)}"`] : [])]) {
          for (const kind of ["issue", "pull-request"]) {
            const q = `repo:${repo.owner}/${repo.repo} is:${kind} ${words}`;
            if (asked.has(q)) continue;
            const answer = await hub.get<{ items: Item[] }>(`/search/issues?per_page=100&q=${encodeURIComponent(q)}`);
            for (const i of answer.items) items.set(i.number, i);
            asked.add(q);
          }
        }
        done = true;
      } catch (err) {
        if (!(err instanceof NoAnswer)) throw err;
        looked.problem = err.message;
      }
    }
    const mark = markFrom(f, [...items.values()]);
    // Something that was found still counts. That nothing was found doesn't.
    looked.marks.set(f.n, mark.state === "none" && !done ? { ...mark, state: "unchecked" } : mark);
  }
  return looked;
}

/** "#98", "#98 (closed)". */
export const sayReport = (r: Report): string => `#${r.number}${r.open ? "" : " (closed)"}`;
/** Somebody described it, and that report is still open: nothing to add. */
export const isTaken = (m: Mark | undefined): boolean => m?.state === "reported" && m.reports.some((r) => r.open);
