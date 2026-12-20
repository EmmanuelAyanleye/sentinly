// The main pass: make records as every account, then try every action as every
// account on its own records, other accounts' records and nothing at all.
import { collectActions, type FoundAction } from "../actions/collect.js";
import { compareActions, shapeOf } from "../actions/types.js";
import { listedAccounts, newRunId, prepareAccounts, runCommand, signInAll, type Session, type TestAccount } from "../auth/accounts.js";
import type { Credentials } from "../auth/signin.js";
import { fillPath, fillValue, readField, splitAction, type Vars } from "../auth/template.js";
import { ensureTestDatabaseConfirmed, type ConfirmOptions } from "../config/confirm.js";
import type { LoadedConfig } from "../config/load.js";
import { assertLocalAddress } from "../config/safety.js";
import type { Config } from "../config/schema.js";
import { HttpClient, joinUrl, type HttpResponse } from "../http.js";
import { signIn } from "../auth/signin.js";
import { dropLeftJournal, Journal, readLeftJournal, setLeftJournalAside, type JournalData } from "./journal.js";
import { signupPassword } from "./keys.js";
import { classify, fieldsOf, findLeaks, type Marked, type Try, type TryRequest } from "./results.js";

export const ANONYMOUS = "anonymous";
const SIGNED_OUT = "signed out";
/** How many ids seen in answers are tried per resource, at most. */
const SEEN_LIMIT = 5;

export class RunError extends Error {}

/** Thrown inside a run when Ctrl+C asked it to stop. */
class RunStopped extends Error {}

/** Set by Ctrl+C; checked before every request. */
export interface StopFlag {
  requested: boolean;
}

export interface RunOptions {
  confirm?: ConfirmOptions;
  runId?: string;
  /** Progress lines, for the terminal. */
  log?: (line: string) => void;
  /** How long to wait for app.ready, in milliseconds. */
  readyTimeoutMs?: number;
}

export interface RecordRef {
  resource: string;
  id: string | number;
  /** Label of the account that made it. */
  owner: string;
  /** Ids of the parent records, outermost first. */
  parentIds: Array<string | number>;
  /** A fresh copy made for one destructive try, or a record made by a create try. */
  copy: boolean;
}

export interface RunResult {
  version: 1;
  runId: string;
  startedAt: string;
  finishedAt: string;
  app: string;
  /** "anonymous" first, then the config's roles. */
  roles: string[];
  accounts: Array<{ label: string; role: string; tenant: 1 | 2; keyOf?: string }>;
  actions: string[];
  records: RecordRef[];
  tries: Try[];
  /** Actions not tried at all, and why. */
  skipped: Array<{ action: string; reason: string }>;
  /** Things Sentinly made and couldn't remove. */
  leftovers: string[];
  reset: { before: boolean; after: boolean };
}

type Caller = Session | undefined;

const labelOf = (caller: Caller): string => caller?.label ?? SIGNED_OUT;
const roleOf = (caller: Caller): string => caller?.role ?? ANONYMOUS;
const scalar = (v: unknown): v is string | number => typeof v === "string" || typeof v === "number";

/** "bookings" -> "booking", "categories" -> "category". */
function singular(word: string): string {
  if (word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ses")) return word.slice(0, -2);
  return word.endsWith("s") ? word.slice(0, -1) : word;
}

/** Resources with parents after their parents. */
function resourceOrder(config: Config): string[] {
  const depth = (name: string): number => {
    let d = 0;
    for (let p = config.resources[name]?.parent; p !== undefined; p = config.resources[p]?.parent) d++;
    return d;
  };
  return Object.keys(config.resources).sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Pair placeholders with values from the end, so the last placeholder gets the last value. */
function alignFromEnd(params: string[], values: Array<string | number>): Vars {
  const vars: Vars = {};
  const offset = values.length - params.length;
  params.forEach((p, i) => {
    const v = values[i + offset];
    if (v !== undefined) vars[p] = v;
  });
  return vars;
}

class MainPass {
  private readonly config: Config;
  private readonly sessions = new Map<string, Session>();
  private readonly accounts: TestAccount[];
  private readonly marked: Marked[] = [];
  private readonly markers = new Map<string, string>();
  private readonly main = new Map<string, RecordRef>();
  readonly records: RecordRef[] = [];
  readonly tries: Try[] = [];
  readonly skipped: Array<{ action: string; reason: string }> = [];
  private readonly profiles = new Map<string, Record<string, string | number>>();
  /** Ids seen in answers, per resource, with who saw them first. */
  private readonly seen = new Map<string, Map<string, string>>();
  private readonly ownerStatus = new Map<string, number | undefined>();
  private cleaning = false;

  constructor(
    private readonly loaded: LoadedConfig,
    private readonly http: HttpClient,
    private readonly runId: string,
    sessions: Session[],
    private readonly actions: FoundAction[],
    private readonly log: (line: string) => void,
    private readonly stop: StopFlag = { requested: false },
    private readonly journal?: Journal,
  ) {
    this.config = loaded.config;
    this.accounts = sessions;
    for (const s of sessions) {
      this.sessions.set(s.label, s);
      if (s.keyOf) continue;
      const marker = `sn-mark-${runId}-${s.role}-${s.index}`;
      this.markers.set(s.label, marker);
      this.marked.push({ label: s.label, marks: [marker, ...(s.email ? [s.email] : [])] });
    }
  }

  // ---------- accounts and their records ----------

  /** Callers: signed out, then the first account of every role. */
  callers(): Caller[] {
    const out: Caller[] = [undefined];
    for (const role of this.config.roles) {
      const first = this.accounts.find((a) => a.role === role && a.tenant === 1);
      if (first) out.push(this.sessions.get(first.label));
    }
    return out;
  }

  /** The account whose records an account works on: itself, or the owner of its API key. */
  private recordOwner(account: TestAccount): TestAccount {
    return account.keyOf ? (this.accounts.find((a) => a.label === account.keyOf) ?? account) : account;
  }

  private markerFor(label: string): string {
    return this.markers.get(label) ?? `sn-mark-${this.runId}-${ANONYMOUS}`;
  }

  private mainRecord(resource: string, owner: string): RecordRef | undefined {
    return this.main.get(`${resource}|${owner}`);
  }

  /** Make one record of a resource as its owner. */
  async createRecord(resource: string, owner: Session, copy: boolean): Promise<RecordRef | undefined> {
    const res = this.config.resources[resource]!;
    let parentIds: Array<string | number> = [];
    if (res.parent) {
      const parent = this.mainRecord(res.parent, owner.label);
      if (!parent) return undefined;
      parentIds = [...parent.parentIds, parent.id];
    }
    const { method, path } = splitAction(res.create);
    const params = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
    const filledPath = fillPath(path, alignFromEnd(params, parentIds));
    const body = fillValue(res.body, { marker: this.markerFor(owner.label) });
    const answer = await this.send(owner, method, filledPath, body);
    if (!answer || answer.status < 200 || answer.status > 299) {
      this.log(`  couldn't create ${resource} as ${owner.label}: ${answer ? answer.status : "no answer"}`);
      return undefined;
    }
    const id = readField(answer.json, res.id_field);
    if (!scalar(id)) {
      this.log(`  ${res.create} answered without "${res.id_field}"`);
      return undefined;
    }
    const ref: RecordRef = { resource, id, owner: owner.label, parentIds, copy };
    this.records.push(ref);
    this.note(ref);
    if (!copy) this.main.set(`${resource}|${owner.label}`, ref);
    return ref;
  }

  async createAll(): Promise<void> {
    for (const resource of resourceOrder(this.config)) {
      for (const account of this.accounts) {
        if (account.keyOf) continue;
        await this.createRecord(resource, this.sessions.get(account.label)!, false);
      }
    }
  }

  // ---------- requests ----------

  private async send(caller: Caller, method: string, path: string, body?: unknown): Promise<HttpResponse | undefined> {
    if (this.stop.requested && !this.cleaning) throw new RunStopped();
    try {
      return await this.http.request(method, joinUrl(this.config.app.url, path), {
        headers: caller?.headers ?? {},
        ...(body === undefined ? {} : { body }),
      });
    } catch {
      return undefined;
    }
  }

  /** Remember ids and profile values that came back to an account. */
  private learn(caller: Caller, action: FoundAction, answer: HttpResponse): void {
    if (answer.json === undefined) return;
    const who = labelOf(caller);
    // Ids of each resource: from <singular>_id fields anywhere, and from the
    // items of a list that lives at the resource's create path.
    for (const [name, res] of Object.entries(this.config.resources)) {
      const idKey = `${singular(name)}_id`;
      const ids = new Set<string>();
      const walk = (v: unknown, depth: number): void => {
        if (depth > 6 || v === null || typeof v !== "object") return;
        if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
        for (const [k, x] of Object.entries(v)) {
          if (k === idKey && scalar(x)) ids.add(String(x));
          walk(x, depth + 1);
        }
      };
      walk(answer.json, 0);
      const create = splitAction(res.create);
      if (action.method === "GET" && shapeOf("GET", action.path) === shapeOf("GET", create.path)) {
        const items = Array.isArray(answer.json) ? answer.json : (readField(answer.json, "items") ?? readField(answer.json, "data"));
        if (Array.isArray(items)) {
          for (const item of items) {
            const id = readField(item, res.id_field);
            if (scalar(id)) ids.add(String(id));
          }
        }
      }
      if (ids.size === 0) continue;
      const known = this.seen.get(name) ?? new Map<string, string>();
      for (const id of ids) if (!known.has(id)) known.set(id, who);
      this.seen.set(name, known);
    }
  }

  private async attempt(
    action: FoundAction,
    caller: Caller,
    target: string,
    targetOwner: string | undefined,
    request: TryRequest,
    ownerStatus?: number,
  ): Promise<HttpResponse | undefined> {
    const answer = await this.send(caller, request.method, request.path, request.body);
    const exclude = new Set<string>([labelOf(caller)]);
    if (caller?.keyOf) exclude.add(caller.keyOf);
    const entry: Try = {
      action: action.key,
      role: roleOf(caller),
      caller: labelOf(caller),
      target,
      ...(targetOwner ? { targetOwner } : {}),
      request,
      result: "error",
      ...(ownerStatus !== undefined ? { ownerStatus } : {}),
      fields: [],
      leaks: [],
    };
    if (!answer) {
      entry.reason = "no answer within 10 seconds";
    } else {
      entry.status = answer.status;
      entry.result = classify(answer.status);
      entry.fields = fieldsOf(answer.json);
      entry.leaks = findLeaks(answer.text, this.marked, exclude);
      this.learn(caller, action, answer);
    }
    this.tries.push(entry);
    return answer;
  }

  private skip(action: FoundAction, caller: Caller, target: string, reason: string, targetOwner?: string): void {
    this.tries.push({
      action: action.key,
      role: roleOf(caller),
      caller: labelOf(caller),
      target,
      ...(targetOwner ? { targetOwner } : {}),
      request: { method: action.method, path: action.path },
      result: "skipped",
      fields: [],
      leaks: [],
      reason,
    });
  }

  private withQuery(action: FoundAction, path: string, value: string): string {
    if (!action.requiredQuery?.length) return path;
    const q = new URLSearchParams(action.requiredQuery.map((name): [string, string] => [name, value]));
    return `${path}${path.includes("?") ? "&" : "?"}${q.toString()}`;
  }

  // ---------- targets ----------

  /**
   * Whose record each caller aims at. Owners are always accounts that make
   * records, never API key roles.
   */
  targetsFor(caller: Caller): Array<{ target: string; owner: TestAccount }> {
    const out: Array<{ target: string; owner: TestAccount }> = [];
    const makers = this.accounts.filter((a) => !a.keyOf);
    const mine = caller ? this.recordOwner(caller) : undefined;
    const pick = (role: string, tenant: 1 | 2): TestAccount | undefined => {
      const pool = this.accounts.filter((a) => a.role === role && a.tenant === tenant).map((a) => this.recordOwner(a));
      return pool.find((a) => a.label !== mine?.label);
    };
    if (mine) out.push({ target: "own", owner: mine });
    if (caller) {
      const other = pick(caller.role, 1);
      if (other) out.push({ target: "other", owner: other });
    }
    const otherRoles = this.config.roles.filter((r) => r !== caller?.role && makers.some((a) => a.role === r));
    for (const role of otherRoles) {
      const owner = pick(role, 1);
      if (owner) out.push({ target: `other:${role}`, owner });
    }
    if (this.config.tenants && caller) {
      const same = pick(caller.role, 2);
      if (same) out.push({ target: "other_tenant", owner: same });
      for (const role of otherRoles) {
        const owner = pick(role, 2);
        if (owner) out.push({ target: `other_tenant:${role}`, owner });
      }
    }
    return out;
  }

  // ---------- one action ----------

  private bodyFor(action: FoundAction, marker: string): unknown {
    return action.body === undefined ? undefined : fillValue(action.body, { marker });
  }

  private isDestructive(action: FoundAction): boolean {
    if (action.method === "DELETE") return true;
    const res = action.resource ? this.config.resources[action.resource] : undefined;
    const shape = shapeOf(action.method, action.path);
    return (res?.destructive ?? []).some((t) => {
      const { method, path } = splitAction(t);
      return shapeOf(method, path) === shape;
    });
  }

  private recordPath(action: FoundAction, rec: RecordRef, parentIds = rec.parentIds): string {
    const vars: Vars = { ...alignFromEnd(action.parentParams ?? [], parentIds), [action.idParam!]: rec.id };
    return this.withQuery(action, fillPath(action.path, vars), this.markerFor(rec.owner));
  }

  /** What the request gets when the record's owner sends it. Asked once per record, or once per owner for destructive actions. */
  private async baseline(action: FoundAction, owner: TestAccount, rec: RecordRef, destructive: boolean): Promise<number | undefined> {
    const key = destructive ? `${action.key}|${owner.label}` : `${action.key}|${rec.resource}|${rec.id}`;
    if (this.ownerStatus.has(key)) return this.ownerStatus.get(key);
    let target: RecordRef | undefined = rec;
    if (destructive) target = await this.createRecord(rec.resource, this.sessions.get(owner.label)!, true);
    let status: number | undefined;
    if (target) {
      const answer = await this.send(this.sessions.get(owner.label), action.method, this.recordPath(action, target), this.bodyFor(action, this.markerFor(owner.label)));
      status = answer?.status;
    }
    this.ownerStatus.set(key, status);
    return status;
  }

  async tryRecordAction(action: FoundAction): Promise<void> {
    const destructive = this.isDestructive(action);
    for (const caller of this.callers()) {
      for (const { target, owner } of this.targetsFor(caller)) {
        const rec = this.mainRecord(action.resource!, owner.label);
        if (!rec) {
          this.skip(action, caller, target, `no ${action.resource} record of ${owner.label}`, owner.label);
          continue;
        }
        const ownerStatus = await this.baseline(action, owner, rec, destructive);
        let aimed: RecordRef | undefined = rec;
        if (destructive) aimed = await this.createRecord(rec.resource, this.sessions.get(owner.label)!, true);
        if (!aimed) {
          this.skip(action, caller, target, `couldn't make a fresh ${action.resource} record for ${owner.label}`, owner.label);
          continue;
        }
        const body = this.bodyFor(action, this.markerFor(owner.label));
        await this.attempt(action, caller, target, owner.label, { method: action.method, path: this.recordPath(action, aimed), ...(body === undefined ? {} : { body }) }, ownerStatus);
      }
      await this.tryMixed(action, caller, destructive);
    }
  }

  /** For nested records: the caller's own parent with another account's child. */
  private async tryMixed(action: FoundAction, caller: Caller, destructive: boolean): Promise<void> {
    if (!caller || !action.parentParams?.length) return;
    const mine = this.recordOwner(caller);
    const ownChild = this.mainRecord(action.resource!, mine.label);
    const other = this.targetsFor(caller).find((t) => t.target === "other")?.owner;
    if (!ownChild || !other) return;
    let theirs = this.mainRecord(action.resource!, other.label);
    if (!theirs) return;
    if (destructive) theirs = await this.createRecord(theirs.resource, this.sessions.get(other.label)!, true);
    if (!theirs) return;
    const body = this.bodyFor(action, this.markerFor(other.label));
    const path = this.recordPath(action, theirs, ownChild.parentIds);
    await this.attempt(action, caller, "mixed", other.label, { method: action.method, path, ...(body === undefined ? {} : { body }) });
  }

  async tryCreateAction(action: FoundAction): Promise<void> {
    const res = this.config.resources[action.resource!]!;
    for (const caller of this.callers()) {
      const owner = caller ? this.recordOwner(caller) : this.accounts.find((a) => !a.keyOf);
      let parentIds: Array<string | number> = [];
      if (res.parent) {
        const parent = owner ? this.mainRecord(res.parent, owner.label) : undefined;
        if (!parent) {
          this.skip(action, caller, "none", `no ${res.parent} record to create under`);
          continue;
        }
        parentIds = [...parent.parentIds, parent.id];
      }
      const path = fillPath(action.path, alignFromEnd(action.parentParams ?? [], parentIds));
      const body = fillValue(res.body, { marker: this.markerFor(labelOf(caller)) });
      const answer = await this.attempt(action, caller, parentIds.length && caller ? "own" : "none", undefined, { method: action.method, path, body });
      // Keep what it made, so it can be cleaned up.
      const id = answer && answer.status >= 200 && answer.status <= 299 ? readField(answer.json, res.id_field) : undefined;
      if (scalar(id)) {
        const ref: RecordRef = { resource: action.resource!, id, owner: labelOf(caller), parentIds, copy: true };
        this.records.push(ref);
        this.note(ref);
      }
    }
  }

  async tryPlainAction(action: FoundAction): Promise<void> {
    for (const caller of this.callers()) {
      const marker = this.markerFor(caller ? this.recordOwner(caller).label : SIGNED_OUT);
      const body = this.bodyFor(action, marker);
      const path = this.withQuery(action, action.path, marker);
      await this.attempt(action, caller, "none", undefined, { method: action.method, path, ...(body === undefined ? {} : { body }) });
    }
  }

  /** Profile values for every account, from answers to plain reads like GET /api/me. */
  async learnProfiles(): Promise<void> {
    const reads = this.actions.filter((a) => a.kind === "plain" && a.method === "GET" && !a.requiredQuery?.length && !a.path.includes("?"));
    for (const account of this.accounts) {
      if (account.keyOf) continue;
      const profile: Record<string, string | number> = {};
      if (scalar(account.userId)) profile.user_id = account.userId;
      if (account.email) profile.email = account.email;
      for (const action of reads) {
        const answer = await this.send(this.sessions.get(account.label), "GET", action.path);
        const json = answer?.json;
        if (!answer || answer.status > 299 || json === null || typeof json !== "object" || Array.isArray(json)) continue;
        for (const [k, v] of Object.entries(json)) if (scalar(v) && profile[k] === undefined) profile[k] = v;
      }
      this.profiles.set(account.label, profile);
    }
  }

  /** A value for a placeholder that names something about an account, like {user_id} or {username}. */
  private valueFor(owner: TestAccount, param: string): string | number | undefined {
    const profile = this.profiles.get(owner.label) ?? {};
    if (profile[param] !== undefined) return profile[param];
    if (/^(id|user|account|member|profile)(_?id|Id)?$/.test(param)) return profile.user_id ?? profile.id;
    const base = param.replace(/(_id|Id)$/, "");
    for (const name of Object.keys(this.config.resources)) {
      if (singular(name) === base) return this.mainRecord(name, owner.label)?.id;
    }
    return undefined;
  }

  async tryUnmatchedAction(action: FoundAction): Promise<void> {
    if (action.method !== "GET") {
      this.skipped.push({ action: action.key, reason: "changes a record Sentinly didn't make and can't put back" });
      return;
    }
    for (const caller of this.callers()) {
      for (const { target, owner } of this.targetsFor(caller)) {
        const vars: Vars = {};
        const missing = action.params.filter((p) => {
          const v = this.valueFor(owner, p);
          if (v !== undefined) vars[p] = v;
          return v === undefined;
        });
        if (missing.length) {
          this.skip(action, caller, target, `no value for {${missing.join("}, {")}} of ${owner.label}`, owner.label);
          continue;
        }
        const path = this.withQuery(action, fillPath(action.path, vars), this.markerFor(owner.label));
        const key = `${action.key}|${owner.label}`;
        if (!this.ownerStatus.has(key)) {
          this.ownerStatus.set(key, (await this.send(this.sessions.get(owner.label), "GET", path))?.status);
        }
        await this.attempt(action, caller, target, owner.label, { method: "GET", path }, this.ownerStatus.get(key));
      }
    }
  }

  /** Ids seen in answers that aren't Sentinly's records: read them as every caller. Reads only, never writes. */
  async trySeen(): Promise<void> {
    for (const [resource, ids] of [...this.seen].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const ours = new Set(this.records.filter((r) => r.resource === resource).map((r) => String(r.id)));
      const strangers = [...ids.keys()].filter((id) => !ours.has(id)).slice(0, SEEN_LIMIT);
      if (strangers.length === 0) continue;
      const reads = this.actions.filter((a) => a.kind === "record" && a.resource === resource && a.method === "GET" && !a.parentParams?.length);
      for (const action of reads) {
        for (const caller of this.callers()) {
          for (const id of strangers) {
            const path = this.withQuery(action, fillPath(action.path, { [action.idParam!]: id }), this.markerFor(labelOf(caller)));
            await this.attempt(action, caller, "seen", undefined, { method: "GET", path });
          }
        }
      }
    }
  }

  // ---------- clean-up ----------

  private deleters?: Map<string, FoundAction>;

  /** The action that deletes one record of a resource, if the app has one. */
  private deleterFor(resource: string): FoundAction | undefined {
    if (!this.deleters) {
      this.deleters = new Map();
      for (const a of this.actions) {
        if (a.kind === "record" && a.method === "DELETE" && a.resource && !this.deleters.has(a.resource)) this.deleters.set(a.resource, a);
      }
    }
    return this.deleters.get(resource);
  }

  /** Write a new record to the journal, with how and as whom to delete it. */
  private note(ref: RecordRef): void {
    if (!this.journal) return;
    const del = this.deleterFor(ref.resource);
    const owner = this.sessions.get(ref.owner);
    this.journal.add({
      resource: ref.resource,
      id: ref.id,
      ...(del ? { deletePath: this.recordPath(del, ref) } : {}),
      ...(owner ? { owner: { label: owner.label, ...(owner.email ? { email: owner.email } : {}) } } : {}),
    });
  }

  async cleanUp(): Promise<string[]> {
    this.cleaning = true;
    const leftovers: string[] = [];
    // Children before parents, newest first.
    const order = resourceOrder(this.config).reverse();
    for (const resource of order) {
      const del = this.deleterFor(resource);
      for (const rec of [...this.records].reverse().filter((r) => r.resource === resource)) {
        const owner = this.sessions.get(rec.owner);
        if (!del || !owner) {
          leftovers.push(`${resource} ${rec.id} (made ${owner ? "by " + rec.owner : "signed out"}${del ? "" : ", no delete action"})`);
          continue;
        }
        const answer = await this.send(owner, "DELETE", this.recordPath(del, rec));
        // 404: already gone, often because a test deleted it.
        if (!answer || ((answer.status < 200 || answer.status > 299) && answer.status !== 404)) {
          leftovers.push(`${resource} ${rec.id} (delete as ${rec.owner} answered ${answer?.status ?? "nothing"})`);
        } else {
          this.journal?.remove(resource, rec.id);
        }
      }
    }
    return leftovers;
  }
}

/** Wait until app.ready answers 2xx. */
async function waitReady(config: Config, http: HttpClient, timeoutMs: number): Promise<void> {
  if (!config.app.ready) return;
  const url = joinUrl(config.app.url, config.app.ready);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await http.request("GET", url, { timeoutMs: 2_000 });
      if (res.status >= 200 && res.status <= 299) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new RunError(`${url} didn't answer with 2xx within ${Math.round(timeoutMs / 1000)} seconds`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

const KIND_ORDER = { plain: 0, create: 1, record: 2, unmatched: 3 } as const;

/** Reset if set, otherwise delete what this run made. Returns what's left. */
async function finishCleanUp(loaded: LoadedConfig, pass: MainPass | undefined, journal: Journal | undefined, log: (line: string) => void): Promise<string[]> {
  if (loaded.config.reset) {
    log(`Resetting: ${loaded.config.reset}`);
    await runCommand(loaded.config.reset, loaded.dir);
    return [];
  }
  const left = pass ? await pass.cleanUp() : [];
  journal?.close();
  return left;
}

/** Delete what an interrupted earlier run noted, as each record's owner. Returns what couldn't be removed. */
async function cleanUpEarlierRun(loaded: LoadedConfig, http: HttpClient, left: JournalData, log: (line: string) => void): Promise<string[]> {
  const { config } = loaded;
  // A journal from another app is never acted on: set it aside and say so.
  if (left.app !== config.app.url) {
    const kept = setLeftJournalAside(loaded.dir, left.runId);
    log(`An unfinished run's journal is for ${left.app}, not ${config.app.url}. Nothing was deleted; it's kept as ${kept}`);
    return [`an unfinished run (${left.runId}) for another app, ${left.app}: its journal is kept as ${kept} and nothing was deleted`];
  }
  log(`Cleaning up after an earlier run that didn't finish (${left.runId}): ${left.records.length} records`);
  const listed = new Map(listedAccounts(config).map((a) => [a.label, a]));
  const loginFor = (owner: { label: string; email?: string }): Credentials | undefined => {
    if (config.accounts.method === "signup") {
      return owner.email ? { email: owner.email, password: signupPassword(loaded.dir, left.runId, owner.email) } : undefined;
    }
    return listed.get(owner.label);
  };
  const out: string[] = [];
  const signedIn = new Map<string, Record<string, string> | undefined>();
  for (const rec of [...left.records].reverse()) {
    const what = `${rec.resource} ${rec.id} from run ${left.runId}`;
    if (!rec.deletePath || !rec.owner) {
      out.push(`${what} (${rec.owner ? "no delete action" : "made signed out"})`);
      continue;
    }
    if (!signedIn.has(rec.owner.label)) {
      const login = loginFor(rec.owner);
      signedIn.set(rec.owner.label, login ? await signIn(http, config.app.url, config.auth, login).catch(() => undefined) : undefined);
    }
    const headers = signedIn.get(rec.owner.label);
    const answer = headers ? await http.request("DELETE", joinUrl(config.app.url, rec.deletePath), { headers }).catch(() => undefined) : undefined;
    if (!answer || ((answer.status < 200 || answer.status > 299) && answer.status !== 404)) {
      out.push(`${what} (delete as ${rec.owner.label} answered ${answer?.status ?? (headers ? "nothing" : "no sign-in")})`);
    }
  }
  const made = [...(left.accounts ? [`${left.accounts} test accounts`] : []), ...(left.orgs ? [`${left.orgs} test organisations`] : [])];
  if (made.length) out.push(`${made.join(" and ")} from run ${left.runId} (set reset to remove them)`);
  dropLeftJournal(loaded.dir);
  return out;
}

/** Run the main pass from start to finish. */
export async function runMainPass(loaded: LoadedConfig, http: HttpClient, options: RunOptions = {}): Promise<RunResult> {
  const { config } = loaded;
  const log = options.log ?? (() => {});
  const runId = options.runId ?? newRunId();
  const startedAt = new Date().toISOString();

  // 1. Local only, a test database, the app is up, and a clean start.
  assertLocalAddress(config.app.url);
  await ensureTestDatabaseConfirmed(loaded.dir, config.app.url, options.confirm ?? {});
  await waitReady(config, http, options.readyTimeoutMs ?? 30_000);
  if (config.reset) {
    log(`Resetting: ${config.reset}`);
    await runCommand(config.reset, loaded.dir);
    await waitReady(config, http, options.readyTimeoutMs ?? 30_000);
  }

  // 2. Actions.
  const map = await collectActions(loaded, http);
  log(`${map.actions.length} actions to try, ${map.skipped.length} skipped`);

  // Without reset, finish what an interrupted earlier run left, then note
  // everything this run makes as it goes.
  const earlier: string[] = [];
  let journal: Journal | undefined;
  if (!config.reset) {
    const left = readLeftJournal(loaded.dir);
    if (left) earlier.push(...(await cleanUpEarlierRun(loaded, http, left, log)));
    journal = new Journal(loaded.dir, { runId, startedAt, app: config.app.url, orgs: 0, records: [] });
  }

  const stop: StopFlag = { requested: false };
  const onSignal = () => {
    if (stop.requested) process.exit(130);
    stop.requested = true;
    log("Stopping: cleaning up what this run made. Press Ctrl+C again to quit at once.");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let pass: MainPass | undefined;
  let accounts: TestAccount[] = [];
  let sessions: Session[] = [];
  const madeByRun = () => {
    const made = config.accounts.method === "signup" ? accounts.filter((a) => !a.keyOf).length : 0;
    const orgs = config.accounts.method === "signup" && config.tenants?.create ? 2 : 0;
    const parts = [...(made ? [`${made} test accounts`] : []), ...(orgs ? [`${orgs} test organisations`] : [])];
    return parts.length ? [`${parts.join(" and ")} (set reset to remove them)`] : [];
  };
  let leftovers: string[] = [];
  try {
    // 3. Accounts.
    accounts = await prepareAccounts(loaded, http, runId);
    if (journal && config.accounts.method === "signup") {
      journal.setMade(accounts.filter((a) => !a.keyOf).length, config.tenants?.create ? 2 : 0);
    }
    if (stop.requested) throw new RunStopped();
    const signedIn = await signInAll(loaded, http, accounts);
    sessions = signedIn.sessions;
    if (signedIn.failures.length) {
      throw new RunError(
        `These accounts couldn't sign in: ${signedIn.failures.map((f) => `${f.account.label}: ${f.reason}`).join("; ")}. Run sentinly doctor`,
      );
    }
    log(`${sessions.length} accounts signed in`);

    // 4. Records, then every action.
    pass = new MainPass(loaded, http, runId, sessions, map.actions, log, stop, journal);
    await pass.createAll();
    await pass.learnProfiles();

    const ordered = [...map.actions].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || compareActions(a, b));
    for (const action of ordered) {
      if (action.needsBody) {
        pass.skipped.push({ action: action.key, reason: "no body for this edit (see sentinly doctor)" });
        continue;
      }
      // Without reset, a write that isn't aimed at a record Sentinly made can't be undone.
      if (!config.reset && action.kind === "plain" && action.method !== "GET") {
        pass.skipped.push({ action: action.key, reason: "a write Sentinly can't undo without reset: set reset to have it tried" });
        continue;
      }
      if (action.kind === "plain") await pass.tryPlainAction(action);
      else if (action.kind === "create") await pass.tryCreateAction(action);
      else if (action.kind === "record") await pass.tryRecordAction(action);
      else await pass.tryUnmatchedAction(action);
    }
    await pass.trySeen();
    log(`${pass.tries.length} tries`);
  } catch (err) {
    if (!(err instanceof RunStopped)) {
      await finishCleanUp(loaded, pass, journal, log).catch(() => []);
      throw err;
    }
    const left = await finishCleanUp(loaded, pass, journal, log);
    const all = [...left, ...madeByRun()];
    throw new RunError(`Stopped before the end. ${all.length ? `Still in the app: ${all.join("; ")}` : "Everything this run made was removed."}`);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  // 5. Clean up.
  leftovers = [...earlier, ...(await finishCleanUp(loaded, pass, journal, log))];
  if (!config.reset) leftovers.push(...madeByRun());

  const roleRank = new Map([ANONYMOUS, ...config.roles].map((r, i) => [r, i]));
  const tries = [...pass.tries].sort((a, b) => {
    const [ma, pa] = [a.action.slice(0, a.action.indexOf(" ")), a.action.slice(a.action.indexOf(" ") + 1)];
    const [mb, pb] = [b.action.slice(0, b.action.indexOf(" ")), b.action.slice(b.action.indexOf(" ") + 1)];
    return (
      compareActions({ method: ma, path: pa }, { method: mb, path: pb }) ||
      roleRank.get(a.role)! - roleRank.get(b.role)! ||
      (a.target < b.target ? -1 : a.target > b.target ? 1 : 0) ||
      (a.request.path < b.request.path ? -1 : a.request.path > b.request.path ? 1 : 0)
    );
  });

  return {
    version: 1,
    runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    app: config.app.url,
    roles: [ANONYMOUS, ...config.roles],
    accounts: sessions.map((s) => ({ label: s.label, role: s.role, tenant: s.tenant, ...(s.keyOf ? { keyOf: s.keyOf } : {}) })),
    actions: map.actions.map((a) => a.key),
    records: pass.records,
    tries,
    skipped: [...map.skipped.map((s) => ({ action: s.key, reason: s.reason })), ...pass.skipped].sort((a, b) =>
      a.action < b.action ? -1 : a.action > b.action ? 1 : 0,
    ),
    leftovers,
    reset: { before: Boolean(config.reset), after: Boolean(config.reset) },
  };
}
