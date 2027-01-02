// The main pass: make records as every account, then try every action as every
// account on its own records, other accounts' records and nothing at all.
import type { FoundAction } from "../actions/collect.js";
import { shapeOf } from "../actions/types.js";
import { helpIn, type Session, type TestAccount } from "../auth/accounts.js";
import { signIn } from "../auth/signin.js";
import { fillPath, fillValue, readField, splitAction, readId, withFreshUnique, type Vars } from "../auth/template.js";
import type { LoadedConfig } from "../config/load.js";
import type { Config } from "../config/schema.js";
import { HttpClient, joinUrl, RequestError, sayDepth, whyUnread, type HttpResponse } from "../http.js";
import type { Journal } from "./journal.js";
import { snippet } from "../secrets.js";
import { otherValues } from "../actions/other-values.js";
import { fillDays, otherDays } from "../actions/sample-date.js";
import { ANY_PAGE, NOTHING_SEEN, TOO_DEEP, WHOSE_UNKNOWN, classifyAnswer, headersText, isCacheable, isChatty, isLoginAnswer, givesBack, isPulse, madeUpAddress, pageOf, SAME_PAGE, retryAfterMs } from "./answers.js";
import { secretsIn, single, theirFields, wordsOf, WRAPPER, type Holder, type Secret } from "./owned.js";
import { AN_ID, classify, comparedFields, compareRecord, differences, fieldsOf, findLeaks, holdsOf, isObject, tookIt, topOf, unwrap, type Beside, type Marked, type ReadBack, type Try, type TryRequest, type Unanswered } from "./results.js";
import { ACCOUNT, movedToNow, Things, type GotFields } from "./things.js";

export const ANONYMOUS = "anonymous";
export const SIGNED_OUT = "signed out";
/** How many ids seen in answers are tried per resource, at most. */
export const SEEN_LIMIT = 5;
/** A 429 is retried up to this many times, waiting as long as it asks (at most 5 s each). */
const RETRIES_429 = 3;
/** The most a whole run waits on 429s. After that, a 429 is marked skipped at once. */
export const WAIT_BUDGET_MS = 60_000;

/** Thrown inside a run when Ctrl+C asked it to stop. */
export class RunStopped extends Error {}

/** Set by Ctrl+C; checked before every request. */
export interface StopFlag {
  requested: boolean;
}

export interface AttemptOptions {
  /** Which pass this try belongs to. Default: main. */
  pass?: string;
  /** Extra headers, like X-HTTP-Method-Override. */
  headers?: Record<string, string>;
  /** Send it with these headers instead of the caller's own (a broken token). */
  as?: Session;
  /** For a create under a parent: the parent records' ids, so what it makes can be deleted. */
  parentIds?: Array<string | number>;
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

export type Caller = Session | undefined;

/** A read of one thing, as whoever it belongs to. */
type Look = () => Promise<{ status: number; json: unknown } | undefined>;
/** What changes in something by itself, as far as that's known, and a way to find out more. */
interface Moves {
  fields: ReadonlySet<string>;
  more: () => Promise<boolean>;
}

export const labelOf = (caller: Caller): string => caller?.label ?? SIGNED_OUT;
export const roleOf = (caller: Caller): string => caller?.role ?? ANONYMOUS;
export const scalar = (v: unknown): v is string | number => typeof v === "string" || typeof v === "number";

/** "bookings" -> "booking", "categories" -> "category". */
export function singular(word: string): string {
  if (word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ses")) return word.slice(0, -2);
  return word.endsWith("s") ? word.slice(0, -1) : word;
}

/** Resources with parents after their parents. */
export function resourceOrder(config: Config): string[] {
  const depth = (name: string): number => {
    let d = 0;
    for (let p = config.resources[name]?.parent; p !== undefined; p = config.resources[p]?.parent) d++;
    return d;
  };
  return Object.keys(config.resources).sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** The same body with other numbers in it, and the other yes or no. Never another id: that has to be one the app knows. */
export function varied(body: unknown, by: number): unknown {
  if (!isObject(body)) return body;
  return Object.fromEntries(Object.entries(body).map(([k, v]) => [k, AN_ID.test(k) ? v : typeof v === "number" && Number.isInteger(v) ? v + by : typeof v === "boolean" && by === 1 ? !v : v]));
}

/** Pair placeholders with values from the end, so the last placeholder gets the last value. */
export function alignFromEnd(params: string[], values: Array<string | number>): Vars {
  const vars: Vars = {};
  const offset = values.length - params.length;
  params.forEach((p, i) => {
    const v = values[i + offset];
    if (v !== undefined) vars[p] = v;
  });
  return vars;
}

/**
 * An action that deletes or closes the caller's own account, like DELETE /users/me. Tried
 * last of all, once nothing else in the run needs the test accounts.
 */
export function endsOwnAccount(method: string, path: string): boolean {
  const own = /\/(me|self|account|my-account)$/i;
  const closing = /\/(me|self|account|my-account)\/(delete|deactivate|close|disable|cancel)$/i;
  return (method === "DELETE" && own.test(path)) || ((method === "POST" || method === "PATCH" || method === "PUT") && closing.test(path));
}

const PERSON = /^(users?|owners?|authors?|assign(ed|ee)s?(_?to)?|helpers?|agents?|staff|members?|customers?|clients?|employees?|managers?|drivers?|creators?|(created|updated|posted|approved)_?by|by|senders?|recipients?|contacts?|admins?|hosts?|guests?|sellers?|buyers?|reps?|reviewers?|couriers?|riders?|participants?|accounts?|profile)$/i;
/** Where an account's own id goes in an address: /users/{id}. */
const OF_PEOPLE = /^(users?|accounts?|members?|profiles?|people|persons?)$/i;
const PERSONAL = /^(email|username|user_?name|first_?name|last_?name|full_?name|display_?name|phone\w*|avatar\w*)$/i;
/** Whoever has it can act as somebody: next to a plain name, that's a person's. */
const SIGNS_IN = /(api|access|auth|refresh|session|login|bearer|id)_?(token|key)/i;

const set = (words: string) => new Set(words.split(" "));
/** Somebody who has to do with a record, as the last word of a name: last_editor, assignedAgent, watchers. */
const PEOPLE = set("assignee helper agent staff employee manager driver recipient seller rep reviewer courier rider participant editor watcher follower operator doctor nurse teacher tutor coach mentor worker contractor technician supervisor partner friend colleague teammate collaborator coworker uploader commenter moderator organizer speaker vendor supplier dispatcher viewer voter winner invitee inviter referrer approver maintainer contributor person people carer cleaner runner responder handler lead");
/** Somebody a record may well belong to. customer_token on an order is the caller's, unless what's next to it names another. */
const OWNERS = set("user owner author member customer client account creator sender buyer guest host admin contact profile patient student passenger attendee subscriber payer tenant by");
const isPersonName = (name: string) => PERSON.test(name) || PEOPLE.has(single(wordsOf(name).at(-1) ?? ""));
/** Who something belongs to, said inside it. */
const BELONGS = /^(user|owner|account|member|customer|author|creator)_?id$|^(owner|user|created_?by)$/i;
const lastWord = (path: string | undefined) => path?.split("?")[0]!.split("/").filter(Boolean).at(-1);
const OWN_ID = /^(_?id|uuid)$/i;
const idIn = (o: Record<string, unknown>, which: RegExp) => Object.entries(o).find(([k, v]) => which.test(k) && scalar(v))?.[1];

/** Does this part of an answer describe a person, and not a thing like a receipt? */
function isPerson({ under, object }: Holder, field: string): boolean {
  return isPersonName(under) || Object.keys(object).some((k) => PERSONAL.test(k)) || (typeof object.name === "string" && SIGNS_IN.test(field));
}

export class MainPass {
  protected readonly config: Config;
  protected readonly sessions = new Map<string, Session>();
  protected readonly accounts: TestAccount[];
  protected readonly marked: Marked[] = [];
  /** What signed out got back, on actions it gets a 2xx on in the main pass. */
  protected readonly signedOutAnswers = new Map<string, string>();

  /**
   * A signed-in answer that isn't private: signed out got a 2xx on the same action with the
   * very same body. A personal page that also greets guests answers differently, so it stays.
   */
  protected sameForEveryone(key: string, answer: HttpResponse): boolean {
    return this.signedOutAnswers.get(key) === answer.text;
  }
  protected readonly markers = new Map<string, string>();
  protected readonly main = new Map<string, RecordRef>();
  readonly records: RecordRef[] = [];
  readonly tries: Try[] = [];
  readonly skipped: Array<{ action: string; reason: string }> = [];
  /** Actions tried, but not in every way, and why. */
  readonly partly: Array<{ action: string; reason: string }> = [];
  protected readonly profiles = new Map<string, Record<string, string | number>>();
  /** Ids seen in answers, per resource, with who saw them first. */
  protected readonly seen = new Map<string, Map<string, string>>();
  protected readonly ownerStatus = new Map<string, number | undefined>();
  protected cleaning = false;

  constructor(
    protected readonly loaded: LoadedConfig,
    protected readonly http: HttpClient,
    protected readonly runId: string,
    sessions: Session[],
    protected readonly actions: FoundAction[],
    protected readonly log: (line: string) => void,
    protected readonly stop: StopFlag = { requested: false },
    protected readonly journal?: Journal,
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
    const only = this.onlyRoles;
    return this.allCallers().filter((c) => !only || only.has(c ? c.role : ANONYMOUS));
  }

  /** Every caller, whatever --role says: signed out, then the first account of every role. */
  allCallers(): Caller[] {
    const out: Caller[] = [undefined];
    for (const role of this.config.roles) {
      const first = this.accounts.find((a) => a.role === role && a.tenant === 1);
      if (first) out.push(this.sessions.get(first.label));
    }
    return out;
  }

  /** With --role: the roles that send requests. Every account is still made, as a target. */
  onlyRoles?: Set<string>;
  /**
   * With --action: the actions that are tried. Every action stays known, so records
   * and accounts can still be read back and deleted with the app's own actions.
   */
  onlyActions?: Set<string>;

  protected tryable(action: FoundAction): boolean {
    return !this.onlyActions || this.onlyActions.has(action.key);
  }
  /** For replay and contribute: keep the start of each answer on its try, and what was in it. */
  keepAnswers = false;
  private readonly things = new Things();

  /** The account whose records an account works on: itself, or the owner of its API key. */
  protected recordOwner(account: TestAccount): TestAccount {
    return account.keyOf ? (this.accounts.find((a) => a.label === account.keyOf) ?? account) : account;
  }

  protected markerFor(label: string): string {
    return this.markers.get(label) ?? `sn-mark-${this.runId}-${ANONYMOUS}`;
  }

  protected mainRecord(resource: string, owner: string): RecordRef | undefined {
    return this.main.get(`${resource}|${owner}`);
  }

  /** Make one record of a resource as its owner. `change` its body, for one that isn't like the others. */
  async createRecord(resource: string, owner: Session, copy: boolean, change?: (body: unknown) => unknown): Promise<RecordRef | undefined> {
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
    // A mark of its own tells this record from everything else of theirs.
    const fill = () => (change ?? ((b) => b))(fillValue(res.body, { marker: this.keepAnswers && (!copy || change) ? this.writeMarker(owner.label) : this.markerFor(owner.label) }));
    let body = fill();
    let unanswered = "";
    const send = () => this.send(owner, method, filledPath, body, undefined, (why) => (unanswered = why));
    let answer = await send();
    if (!change) answer = await this.onOtherDays(res, answer, () => ((body = fill()), send()));
    if (!answer || answer.status >= 500) this.lose(resource, owner.label);
    if (!answer || answer.status < 200 || answer.status > 299) {
      this.log(`  couldn't create ${resource} as ${owner.label}: ${answer ? `${answer.status} ${snippet(answer.text)}`.trim() : `${res.create} got no answer, ${unanswered}`}`);
      return undefined;
    }
    const id = readId(answer.json, res.id_field, [resource]);
    if (!scalar(id)) {
      this.log(`  ${res.create} answered without "${res.id_field}"${whyUnread(answer) || `; set resources.${resource}.id_field to where its id is`}`);
      return undefined;
    }
    const ref: RecordRef = { resource, id, owner: owner.label, parentIds, copy };
    this.records.push(ref);
    this.note(ref);
    this.noteMade(answer, owner.label, resource);
    if (this.keepAnswers) {
      this.things.note(owner.label, `${resource}/${id}`, answer.json);
      this.things.note(owner.label, `${resource}/${id}`, body, true);
    }
    if (!copy) this.main.set(`${resource}|${owner.label}`, ref);
    return ref;
  }

  /** A day the app took, as how many ahead it is. */
  private dayTaken?: number;
  private readonly daysRefused = new WeakSet<object>();

  /**
   * An app that refused a body with a day in it may only take ones nearer by, or further off. So it's sent again
   * with others, and what the app takes stays in `of` for the rest of the run. Once for each body.
   */
  private async onOtherDays(of: { body?: unknown }, refused: HttpResponse | undefined, again: () => Promise<HttpResponse | undefined>): Promise<HttpResponse | undefined> {
    // 409 is for a duplicate, and for a day that's closed or full. Which one it is, only another day can tell.
    const maybeTheDay = (a: HttpResponse | undefined) => a?.status === 400 || a?.status === 409 || a?.status === 422;
    if (!maybeTheDay(refused) || this.daysRefused.has(of)) return refused;
    const was = of.body;
    let [told, toldFor] = [refused, was];
    for (const other of otherDays(was, this.dayTaken)) {
      of.body = other.body;
      const answer = await again();
      if (maybeTheDay(answer)) {
        // The first day was refused for what it is, and this one got as far as a conflict: that's the reason.
        if (answer!.status === 409 && told!.status !== 409) [told, toldFor] = [answer, other.body];
        continue;
      }
      if (answer && answer.status >= 200 && answer.status <= 299) this.dayTaken = other.days;
      else of.body = was;
      return answer;
    }
    of.body = toldFor;
    this.daysRefused.add(of);
    return told;
  }

  async createAll(): Promise<void> {
    for (const resource of resourceOrder(this.config)) {
      for (const account of this.accounts) {
        if (account.keyOf) continue;
        await this.createRecord(resource, this.sessions.get(account.label)!, false);
      }
    }
  }

  /** What each account got from its reads of its own records right after they were made, by action and account. */
  private readonly fresh = new Map<string, Array<GotFields | null>>();

  /**
   * Before anything else is tried: every caller makes two more of each record and reads all three. The one in the
   * middle is neither their first nor their newest, so an app that goes by whose it is and not by its id shows here.
   * Numbers and yes or no aren't the same in all of them, where the app takes that: then they tell them apart too.
   */
  async readOwn(): Promise<void> {
    const signedIn = this.callers().filter((c): c is Session => c !== undefined);
    const owners = [...new Set(signedIn.map((c) => this.recordOwner(c).label))];
    for (const resource of resourceOrder(this.config)) {
      const reads = this.actions.filter((a) => a.kind === "record" && a.resource === resource && a.method === "GET" && this.tryable(a));
      if (!reads.length) continue;
      for (const label of owners) {
        const first = this.mainRecord(resource, label);
        const owner = this.sessions.get(label);
        if (!first || !owner) continue;
        const own = [first];
        for (const by of [1, 2]) {
          const made = await this.createUnlike(resource, owner, by);
          if (!made) break;
          own.push(made);
        }
        for (const caller of signedIn.filter((c) => this.recordOwner(c).label === label)) {
          for (const action of reads) {
            const got: Array<GotFields | null> = [];
            for (const rec of own) {
              const path = this.recordPath(action, rec);
              const answer = await this.send(caller, "GET", path);
              if (!answer || answer.tooDeep || answer.status === 429 || answer.status >= 500) break;
              got.push(classifyAnswer(answer, this.config.denied_when) === "allowed" ? this.things.in(answer, path, label, `${resource}/${rec.id}`, this.marksOf(label)) : null);
            }
            if (got.some(Boolean)) this.fresh.set(`${action.key}|${caller.label}`, got);
          }
        }
      }
    }
  }

  /** One more record of theirs, with its own mark and other numbers than the rest. The usual ones where the app doesn't take those. */
  private async createUnlike(resource: string, owner: Session, by: number): Promise<RecordRef | undefined> {
    const body = this.config.resources[resource]!.body;
    const other = JSON.stringify(varied(body, by)) === JSON.stringify(body) ? undefined : await this.createRecord(resource, owner, true, (b) => varied(b, by));
    return other ?? (await this.createRecord(resource, owner, true, (b) => b));
  }

  private marksOf(label: string): string[] {
    return this.marked.find((m) => m.label === label)?.marks ?? [];
  }

  // ---------- requests ----------

  protected async send(
    caller: Caller,
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
    failed?: (why: string, down: boolean) => void,
  ): Promise<HttpResponse | undefined> {
    if (this.stop.requested && !this.cleaning) throw new RunStopped();
    for (let tries = 0; ; tries++) {
      let answer: HttpResponse;
      try {
        answer = await this.http.request(method, joinUrl(this.config.app.url, path), {
          headers: { ...(caller?.headers ?? {}), ...headers },
          ...(body === undefined ? {} : { body }),
        });
      } catch (err) {
        // Never sent again: whatever it was meant to change may have changed.
        const why = err instanceof RequestError ? err.why : `it couldn't be sent (${(err as Error).message})`;
        const down = err instanceof RequestError && err.down;
        if (down && !this.cleaning) this.gone ??= why;
        if (!down && !this.cleaning) this.unanswered.push({ action: this.actionAt(method, path), who: labelOf(caller), why });
        failed?.(why, down);
        return undefined;
      }
      // Rate limited: wait as asked and try again, within the run's waiting budget.
      if (answer.status !== 429 || tries >= RETRIES_429 || this.waitBudgetMs <= 0) return answer;
      const wait = Math.min(retryAfterMs(answer.headers) ?? 1000, 5000, this.waitBudgetMs);
      this.waitBudgetMs -= wait;
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  /** At which request the app stopped answering, once it has. */
  gone: string | undefined;

  /** Every request that got no answer, whatever it was for, and the try it was, if it was one. */
  private readonly unanswered: Array<Unanswered & { entry?: Try }> = [];

  /** The requests that got no answer, each once. */
  withoutAnswer(): Unanswered[] {
    // One that got through all the same, twice, is a finding. Those are told as that.
    const all = this.unanswered.filter(({ entry }) => entry?.result !== "allowed" || entry.flaky).map(({ entry, ...u }): Unanswered => ({
      ...u,
      // Sent another way, like with another method, it's still about that action.
      ...(entry ? { action: `${entry.action}${entry.pass === "main" ? "" : ` (${entry.pass.replace(/^\w+:/, "").replace(/_/g, " ")})`}` } : {}),
      ...(entry?.targetOwner && entry.targetOwner !== entry.caller ? { whose: entry.targetOwner } : {}),
      ...(entry?.readBack === "gone" || entry?.readBack === "changed" ? { readBack: entry.readBack } : {}),
    }));
    return [...new Map(all.map((u) => [JSON.stringify(u), u])).values()].filter((u) => u.readBack || !all.some((o) => o.readBack && o.action === u.action && o.who === u.who && o.whose === u.whose));
  }

  /** The action a request belongs to: DELETE /notes/{id} for DELETE /notes/7. */
  private actionAt(method: string, path: string): string {
    const bare = path.split("?")[0]!;
    const known = [...this.actions.map((a) => a.key), ...Object.values(this.config.resources).map((r) => r.create)];
    return known.find((key) => {
      const at = splitAction(key);
      return at.method === method && new RegExp(`^${at.path.split("?")[0]!.split(/\{[^}]*\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+")}$`).test(bare);
    }) ?? `${method} ${bare}`;
  }

  /** What's left of the run's time for waiting on 429s. */
  protected waitBudgetMs = WAIT_BUDGET_MS;

  // ---------- what's whose ----------

  /** Keys and tokens that came back to whoever made what they're for, with who that was. */
  private readonly madeFor = new Map<string, string>();
  /** Keys and tokens in answers to anything else. A create that answers with one of these didn't make it. */
  private readonly foundIn = new Set<string>();
  /** Whose records and accounts each key came with. One that two of them have is the app's, not theirs. */
  private readonly cameWith = new Map<string, Set<string>>();
  /** Tries that weren't flagged, since the key looked like the caller's own. It may turn out not to be. */
  private readonly passed = new Map<string, Array<{ entry: Try; field: string }>>();

  /** A key came with this account's own record. Once a second account has it too, nobody owns it. */
  private noteWith(value: string, owner: string): void {
    const owners = this.cameWith.get(value) ?? new Set<string>();
    this.cameWith.set(value, owners.add(owner));
    if (owners.size < 2) return;
    this.madeFor.delete(value);
    this.foundIn.add(value);
    for (const { entry, field } of this.passed.get(value) ?? []) {
      entry.exposed = [...new Set([...(entry.exposed ?? []), field])].sort();
      this.addNote(entry, "private_field");
    }
    this.passed.delete(value);
  }

  /**
   * Is this key somebody else's, inside an answer about this account's own record? Like the token of
   * a helper in { title, helper: { name, api_token } }, or helper_api_token. What the record itself
   * says is about its owner. Not so for anything in it with an id of its own.
   */
  private isSomeoneElses(secret: Secret, who: TestAccount | undefined, about: { resource?: string; path?: string }, made = false): boolean {
    const around = [...secret.around];
    const record = new Set<Holder>();
    const root = around.at(-1);
    if (root && !root.listed && this.isTheRecord(root, who, about)) {
      record.add(root);
      const next = around.at(-2);
      // { "task": { … } } is the record too.
      const named = next && (WRAPPER.test(next.under) || (about.resource && [about.resource, singular(about.resource)].includes(next.under)) || (Object.keys(root.object).length === 1 && !isPersonName(next.under)));
      if (next && named && !next.listed && this.isTheRecord(next, who, about)) record.add(next);
    } else if (root?.under === "") {
      // What /tasks/{id}/courier answers with is a courier.
      around[around.length - 1] = { ...root, under: lastWord(about.path) ?? "" };
    }
    return this.personIn({ name: secret.name, around }, who, record, made) === "other";
  }

  /** Is this the record that was asked for, and not something else that belongs to it, like the answer of /tasks/{id}/runner? */
  private isTheRecord({ object }: Holder, who: TestAccount | undefined, { path }: { path?: string }): boolean {
    const last = lastWord(path);
    if (last === undefined || last.startsWith("{") || !path!.includes("{")) return true;
    if (isPersonName(last) && Object.keys(object).some((k) => PERSONAL.test(k) || k === "name")) return false;
    const id = idIn(object, OWN_ID);
    return id === undefined || !who || this.has(who, id);
  }

  /** Is this the id of a record that this account made, of one resource or of any? */
  private has(who: TestAccount, id: unknown, resource?: string): boolean {
    return (
      this.records.some((r) => r.owner === who.label && (!resource || r.resource === resource) && String(r.id) === String(id)) ||
      [...this.madeIds].some(([key, label]) => label === who.label && (resource ? key === `${resource}|${String(id)}` : key.endsWith(`|${String(id)}`)))
    );
  }

  private userIdOf(who: TestAccount): unknown {
    return who.userId ?? this.profiles.get(who.label)?.user_id;
  }

  /** Who a key is about, going outwards from it: this account, somebody else, or undefined when it's nobody in particular. */
  private personIn({ name, around }: Pick<Secret, "name" | "around">, who: TestAccount | undefined, record: Set<Holder>, made = false): "same" | "other" | undefined {
    let as = name;
    for (const holder of around) {
      const flat = this.flatPerson(holder.object, as, who);
      if (flat) return flat;
      as = holder.under;
      if (record.has(holder)) continue;
      if (isPerson(holder, name)) return who ? (this.samePerson(holder.object, who, holder.under === "profile") ?? "other") : "other";
      const thing = this.thingOf(holder, name, who, record, made);
      if (thing) return thing;
    }
    return undefined;
  }

  /** helper_api_token, next to helper_name and helper_id: a person without an object of their own. */
  private flatPerson(object: Record<string, unknown>, name: string, who: TestAccount | undefined): "same" | "other" | undefined {
    const all = wordsOf(name).map(single);
    const at = Math.max(...all.slice(0, -1).map((w, i) => (PEOPLE.has(w) || OWNERS.has(w) ? i : -1)), -1);
    if (at === -1) return undefined;
    const person = all.slice(0, at + 1);
    const about: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(object)) {
      const words = wordsOf(k).map(single);
      if (person.every((w, i) => words[i] === w)) about[words.slice(person.length).join("_") || "id"] = v;
    }
    return (who && this.samePerson(about, who)) ?? (PEOPLE.has(person.at(-1)!) ? "other" : undefined);
  }

  /** What every account signed up with, besides what differs for each. */
  private signedUpWith(): Record<string, unknown> {
    const signup = this.config.accounts.method === "signup" ? this.config.accounts.signup_body : {};
    return Object.fromEntries(Object.entries(signup ?? {}).map(([k, v]) => [k, typeof v === "string" ? fillDays(v) : v] as const).filter(([, v]) => typeof v === "string" && !v.includes("{")));
  }

  /** Is this account the one described here? Undefined when nothing in it can be compared. */
  private samePerson(o: Record<string, unknown>, who: TestAccount, profileOnly = false): "same" | "other" | undefined {
    if (typeof o.email === "string" && who.email) return o.email === who.email ? "same" : "other";
    // What it signed up with, for an app that never answers with a whole profile.
    const profile: Record<string, unknown> = { ...this.signedUpWith(), ...this.profiles.get(who.label) };
    const id = idIn(o, /^user_?id$/i) ?? (profileOnly ? undefined : idIn(o, OWN_ID));
    const userId = this.userIdOf(who);
    const sameId = id !== undefined && userId !== undefined ? String(id) === String(userId) : undefined;
    const marker = this.markerFor(who.label);
    if (Object.values(o).some((v) => typeof v === "string" && v.includes(marker))) return "same";
    // Test accounts can share a name, so another id settles it. So does another name, for a number that happens to be the same.
    const names = Object.entries(o).filter(([k, v]) => /name$/i.test(k) && typeof v === "string" && typeof profile[k] === "string");
    if (sameId === undefined && !names.length) return undefined;
    return sameId !== false && names.every(([k, v]) => v === profile[k]) ? "same" : "other";
  }

  /**
   * Something in the record with an id of its own, that nothing says is a person. It's the caller's
   * when it says so, or when the caller made it. What a create makes along with a record, like its
   * payment, has a new id too: there only a key that signs somebody in counts.
   */
  private thingOf({ under, object: o }: Holder, name: string, who: TestAccount | undefined, record: Set<Holder>, made: boolean): "same" | "other" | undefined {
    const signsIn = SIGNS_IN.test(name);
    if (made && !signsIn) return undefined;
    const userId = who && this.userIdOf(who);
    const belongs = idIn(o, BELONGS);
    if (belongs !== undefined && userId !== undefined) return String(belongs) === String(userId) ? "same" : "other";
    const id = idIn(o, OWN_ID);
    if (id === undefined) return undefined;
    if (!who) return "other";
    if (userId !== undefined && String(id) === String(userId)) return "same";
    // Numbers run into each other: task 2, member 2 and tablet 2. So a number has to be the record's own, or be named after one.
    const another = this.accounts.some((a) => a.label !== who.label && this.userIdOf(a) !== undefined && String(this.userIdOf(a)) === String(id));
    const resources = Object.keys(this.config.resources);
    const named = resources.find((r) => [r, singular(r)].includes(under));
    if (named ? this.has(who, id, named) : !another && ([...record].some((h) => String(idIn(h.object, OWN_ID)) === String(id)) || (!/^\d+$/.test(String(id)) && this.has(who, id)))) return "same";
    // A link of the caller's task: { id, task_id, share_token }.
    if (!signsIn && resources.some((r) => scalar(o[`${singular(r)}_id`]) && this.has(who, o[`${singular(r)}_id`], r))) return "same";
    return "other";
  }
  /** Ids in answers to creates, with who made them. */
  private readonly madeIds = new Map<string, string>();

  /** Did this request make something? Going by the app's own answer, for creates the config doesn't list. */
  private makes(action: FoundAction, answer: HttpResponse): boolean {
    return answer.status >= 200 && answer.status <= 299 && (action.kind === "create" || (action.method === "POST" && answer.status === 201));
  }

  /** The keys in a create's answer belong to who sent it. One that two accounts got was never made for either. */
  private noteMade(answer: HttpResponse, label: string, resource: string | undefined): void {
    const who = this.accounts.find((a) => a.label === label);
    for (const s of secretsIn(answer.json)) {
      if (s.kind !== "owner" || this.foundIn.has(s.value) || this.isSomeoneElses(s, who, { ...(resource === undefined ? {} : { resource }) }, true)) continue;
      this.madeFor.set(s.value, this.madeFor.get(s.value) ?? label);
      this.noteWith(s.value, label);
    }
  }

  /** The resource an action's answer holds: its own, or for a list, the one made at the same path. */
  private resourceOf(action: FoundAction): string | undefined {
    return action.resource ?? Object.entries(this.config.resources).find(([, r]) => shapeOf("GET", splitAction(r.create).path) === shapeOf("GET", action.path.split("?")[0]!))?.[0];
  }

  /** Is what holds this key the caller's: a record it made in this run, or its own account? */
  private isOwn(secret: Secret, action: FoundAction, who: TestAccount): boolean {
    const resource = this.resourceOf(action);
    let as = secret.name;
    for (const holder of secret.around) {
      const o = holder.object;
      const flat = this.flatPerson(o, as, who);
      if (flat) return flat === "same";
      as = holder.under;
      // The id of a helper in a task is the helper's, even when it's the same number as the task's.
      const inside = holder.under !== "" && !WRAPPER.test(holder.under) && !(resource && [resource, singular(resource)].includes(holder.under));
      const person = isPerson(holder, secret.name);
      if (inside && !person) {
        const thing = this.thingOf(holder, secret.name, who, new Set(), false);
        if (thing) return thing === "same";
      }
      for (const [name, res] of Object.entries(this.config.resources)) {
        const id = inside && person ? undefined : (o[`${singular(name)}_id`] ?? (name === resource && !inside ? o[res.id_field] : undefined));
        if (scalar(id)) return this.records.some((r) => r.resource === name && String(r.id) === String(id) && r.owner === who.label);
      }
      if (person) return this.samePerson(o, who, holder.under === "profile") === "same";
    }
    return false;
  }

  /**
   * Fields with a password or key that this caller shouldn't be given. A password or its hash always
   * is. A key isn't when it's the caller's own: made by this request, or for a record or an account of
   * the caller's. Signed out is everyone at once, so what one visitor made is only theirs in the
   * answer that made it.
   */
  private exposedTo(caller: Caller, action: FoundAction, target: string, answer: HttpResponse, entry: Try): string[] {
    if (answer.status < 200 || answer.status > 299) return [];
    const who = caller ? this.recordOwner(caller) : undefined;
    const label = who?.label ?? SIGNED_OUT;
    const makes = this.makes(action, answer);
    if (makes) this.noteMade(answer, label, action.resource);
    const exposed = new Set<string>();
    for (const s of secretsIn(answer.json)) {
      const madeFor = this.madeFor.get(s.value);
      // Somebody described inside the caller's own record: { task, helper: { name, api_token } }.
      const inOwn = target === "own" && !this.isSomeoneElses(s, who, action);
      const own = madeFor !== undefined ? madeFor === label && (makes || who !== undefined) : !makes && who !== undefined && (inOwn || this.isOwn(s, action, who));
      if (madeFor === undefined) this.foundIn.add(s.value);
      if (own && who) this.noteWith(s.value, label);
      if (!own || s.kind === "nobody" || (this.cameWith.get(s.value)?.size ?? 0) > 1) exposed.add(s.field);
      else this.passed.set(s.value, [...(this.passed.get(s.value) ?? []), { entry, field: s.field }]);
    }
    return [...exposed].sort();
  }

  /** A key an owner got with its own record came with it, unless it's about another person in there. */
  private noteOf(s: Secret, owner: string, action: FoundAction): void {
    if (s.kind === "owner" && !this.isSomeoneElses(s, this.accounts.find((a) => a.label === owner), action)) this.noteWith(s.value, owner);
  }

  /** Creates that got no answer or a server error, by resource and account. The app may have saved those all the same. */
  private readonly lost = new Map<string, number>();
  private lose(resource: string, owner: string): void {
    this.lost.set(`${resource}|${owner}`, (this.lost.get(`${resource}|${owner}`) ?? 0) + 1);
  }

  /** Is this item of an account's list one of its own? By what it says itself, or because the app never said what became of one. */
  private isTheirs(item: unknown, resource: string, who: TestAccount): boolean {
    const marks = findLeaks(JSON.stringify(item), this.marked, new Set());
    if (marks.length) return marks.length === 1 && marks[0] === who.label;
    const [belongs, userId] = [isObject(item) ? idIn(item, BELONGS) : undefined, this.userIdOf(who)];
    if (belongs !== undefined && userId !== undefined) return String(belongs) === String(userId);
    const key = `${resource}|${who.label}`;
    const left = this.lost.get(key) ?? 0;
    if (left) this.lost.set(key, left - 1);
    return left > 0;
  }

  /** Remember ids and profile values that came back to an account. */
  protected learn(caller: Caller, action: FoundAction, answer: HttpResponse): void {
    if (answer.json === undefined) return;
    const who = labelOf(caller);
    // Ids of each resource: from <singular>_id fields anywhere, and from the
    // items of a list that lives at the resource's create path.
    for (const [name, res] of Object.entries(this.config.resources)) {
      const idKey = `${singular(name)}_id`;
      const ids = new Set<string>();
      const listed = new Map<string, unknown>();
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
            if (scalar(id)) ids.add(String(id)) && listed.set(String(id), item);
          }
        }
      }
      if (ids.size === 0) continue;
      const known = this.seen.get(name) ?? new Map<string, string>();
      for (const id of ids) {
        // The first time an id shows up is in the answer that made it: it's the caller's own.
        if (!known.has(id) && caller && this.makes(action, answer)) this.madeIds.set(`${name}|${id}`, this.recordOwner(caller).label);
        // In a list, it may say itself that it's theirs. One that Sentinly has as a record is known already.
        const mine = caller && listed.has(id) && !this.madeIds.has(`${name}|${id}`) && !this.records.some((r) => r.resource === name && String(r.id) === id);
        if (mine && this.isTheirs(listed.get(id), name, this.recordOwner(caller))) this.madeIds.set(`${name}|${id}`, this.recordOwner(caller).label);
        if (!known.has(id)) known.set(id, who);
      }
      this.seen.set(name, known);
    }
  }

  /** The pages made-up addresses get, by who asked for which. */
  private readonly unknown = new Map<string, Promise<HttpResponse | undefined>>();

  /**
   * An app with pages often sends the same one for any address it doesn't know, with a 200. A request that got
   * the page a made-up address gets never reached the action, so it wasn't let in. Asked right away, before an
   * app that limits requests stops answering. Nothing is sent along. Undefined when it can't be told.
   *
   * Only a word of the route is made up, never what's in a {placeholder}: another id still reaches the
   * action, which can answer "Deleted" to any id at all.
   */
  private async isUnknownPage(action: FoundAction, caller: Caller, request: TryRequest, headers: Record<string, string> | undefined, answer: HttpResponse): Promise<boolean | undefined> {
    if (!/html/i.test(answer.headers.get("content-type") ?? "")) return false;
    const path = madeUpAddress(action.path, request.path);
    if (path === undefined) return false;
    const key = `${labelOf(caller)} ${request.method} ${path} ${JSON.stringify(headers ?? {})}`;
    if (!this.unknown.has(key)) this.unknown.set(key, this.send(caller, request.method, path, undefined, headers));
    const other = await this.unknown.get(key);
    return other && other.status !== 429 ? pageOf(other) === pageOf(answer) : undefined;
  }

  protected async attempt(
    action: FoundAction,
    caller: Caller,
    target: string,
    targetOwner: string | undefined,
    request: TryRequest,
    ownerStatus?: number,
    options: AttemptOptions = {},
  ): Promise<{ answer: HttpResponse | undefined; entry: Try; created?: RecordRef }> {
    let [unanswered, down] = ["", false];
    const answer = await this.send(options.as ?? caller, request.method, request.path, request.body, options.headers, (why, gone) => ([unanswered, down] = [why, gone]));
    const exclude = new Set<string>([labelOf(caller)]);
    if (caller?.keyOf) exclude.add(caller.keyOf);
    const entry: Try = {
      action: action.key,
      pass: options.pass ?? "main",
      role: roleOf(caller),
      caller: labelOf(caller),
      target,
      ...(targetOwner ? { targetOwner } : {}),
      // A variant's own headers are part of what got through: keep them with the request.
      request: options.headers && Object.keys(options.headers).length ? { ...request, headers: options.headers } : request,
      result: "error",
      ...(ownerStatus !== undefined ? { ownerStatus } : {}),
      fields: [],
      leaks: [],
    };
    if (!answer) {
      entry.reason = unanswered;
      // With no app there, nothing was tried.
      if (down) entry.result = "skipped";
      else Object.assign(this.unanswered.at(-1)!, { entry });
      if (caller && action.kind === "create") this.lose(action.resource!, this.recordOwner(caller).label);
    } else {
      entry.status = answer.status;
      entry.result = classifyAnswer(answer, this.config.denied_when);
      entry.fields = fieldsOf(answer.json);
      entry.leaks = findLeaks(`${answer.text}\n${headersText(answer.headers)}`, this.marked, exclude);
      if (entry.leaks.length) entry.theirs = theirFields(answer, this.marked, exclude);
      if (answer.tooDeep && entry.result === "allowed") {
        entry.result = "unclear";
        entry.notes = [TOO_DEEP];
        entry.reason = `the answer (${answer.status}) is ${sayDepth(answer.tooDeep)}`;
      } else if (entry.result === "allowed" && !entry.leaks.length) {
        const unknown = await this.isUnknownPage(action, options.as ?? caller, request, options.headers, answer);
        if (unknown) {
          entry.result = classify(404);
          entry.reason = SAME_PAGE;
        } else if (unknown === undefined) {
          // It may have got through, so it isn't "not tried" either. A write is still read back.
          entry.result = "unclear";
          entry.notes = [ANY_PAGE];
          entry.reason = "answered with a page, and the app didn't answer when asked whether any address gets that one";
        }
      }
      if (answer.status === 429) {
        entry.result = "skipped";
        entry.reason = "still rate limited (429) after waiting and trying again";
      }
      const notes: string[] = [];
      const exposed = this.exposedTo(caller, action, target, answer, entry);
      if (exposed.length) {
        notes.push("private_field");
        entry.exposed = exposed;
      }
      if (isChatty(answer.status, answer.text)) notes.push("chatty_error");
      // An answer that's the same for everyone (like a health check) is fine to cache. One that's
      // open to signed out but different when signed in (a page that greets guests) is not.
      if (!caller && entry.pass === "main" && answer.status >= 200 && answer.status < 300) this.signedOutAnswers.set(action.key, answer.text);
      // No cache keeps the answer to a write by itself.
      const read = request.method === "GET" || request.method === "HEAD";
      if (caller && read && !action.public && isCacheable(answer) && !isLoginAnswer(answer) && !this.sameForEveryone(action.key, answer)) notes.push("cacheable");
      // A key can turn out to be nobody's own while it's being looked at.
      if (notes.length) entry.notes = [...new Set([...(entry.notes ?? []), ...notes])];
      if (this.keepAnswers && !answer.tooDeep) entry.answer = answer.text.slice(0, 4000);
      if (this.keepAnswers && caller && request.method === "GET" && entry.result === "allowed") {
        const who = this.recordOwner(caller).label;
        const marks = this.marksOf(who);
        const holds = holdsOf(answer, request.path, marks, this.signedUpWith());
        if (holds) entry.holds = holds;
        const it = action.resource ? this.mainRecord(action.resource, who) : undefined;
        entry.got = this.things.in(answer, request.path, who, target === "own" && it ? `${it.resource}/${it.id}` : undefined, marks);
        const fresh = entry.pass === "main" && target === "own" ? this.fresh.get(`${action.key}|${caller.label}`) : undefined;
        if (fresh) entry.fresh = fresh;
      }
      if (answer.status >= 500 && caller && action.kind === "create") this.lose(action.resource!, this.recordOwner(caller).label);
      this.learn(caller, action, answer);
      this.collectLinks(answer, targetOwner ?? (caller ? this.recordOwner(caller).label : undefined));
    }
    // Any one that isn't known may be any other. A broken token is nobody's, whoever it was made from.
    if (caller && caller.role !== "broken_token" && entry.pass !== "broken_token" && [...this.sessions.values()].some((s) => s.unknown)) entry.notes = [...(entry.notes ?? []), WHOSE_UNKNOWN];
    this.tries.push(entry);
    // Sent with a broken token, the app may have taken it as signed out: the record isn't the account's.
    const broken = options.as !== undefined || caller?.role === "broken_token";
    const created = answer ? this.noteCreated(action, broken ? undefined : caller, answer, options.parentIds ?? []) : undefined;
    if (!this.replays.has(entry)) {
      // A repeat sends the same request, with a new value wherever {unique} was filled in.
      this.replays.set(entry, async () => (await this.attempt(action, caller, target, targetOwner, request.body === undefined ? request : { ...request, body: withFreshUnique(request.body) }, ownerStatus, options)).entry);
    }
    return { answer, entry, ...(created ? { created } : {}) };
  }

  /**
   * Whatever pass a create came from (main, variants, broken tokens, extra fields,
   * repeats), the record it made is noted at once, in the run's records and the
   * journal, so it's deleted at the end or listed as left over.
   */
  protected noteCreated(action: FoundAction, caller: Caller, answer: HttpResponse, parentIds: Array<string | number>): RecordRef | undefined {
    if (action.kind !== "create" || answer.status < 200 || answer.status > 299) return undefined;
    const res = this.config.resources[action.resource!];
    const id = res ? readId(answer.json, res.id_field, [action.resource!]) : undefined;
    if (!scalar(id)) return undefined;
    const ref: RecordRef = { resource: action.resource!, id, owner: caller ? this.recordOwner(caller).label : labelOf(caller), parentIds, copy: true };
    this.records.push(ref);
    this.note(ref);
    return ref;
  }

  /** How to send each try again, for the repeat that tells a real hole from a flaky one. */
  readonly replays = new WeakMap<Try, () => Promise<Try | undefined>>();

  /** Add a note to a try, once. */
  protected addNote(entry: Try, note: string): void {
    entry.notes = [...new Set([...(entry.notes ?? []), note])].sort();
  }

  // ---------- file links ----------

  /** File links seen in answers, with the account whose data they belong to. */
  readonly links = new Map<string, string | undefined>();

  /** Strings in an answer that look like a link to a file on this app. */
  protected collectLinks(answer: HttpResponse, owner: string | undefined): void {
    if (answer.json === undefined) return;
    const base = new URL(this.config.app.url);
    const walk = (v: unknown, key: string, depth: number): void => {
      if (depth > 6) return;
      if (Array.isArray(v)) return v.forEach((x) => walk(x, key, depth + 1));
      if (v !== null && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1);
        return;
      }
      if (typeof v !== "string" || v.length > 500) return;
      let path: string | undefined;
      if (v.startsWith("/") && !v.startsWith("//")) path = v;
      else if (/^https?:\/\//.test(v)) {
        try {
          const u = new URL(v);
          if (u.host === base.host) path = u.pathname + u.search;
        } catch {
          return;
        }
      }
      if (!path) return;
      const looksLikeFile = /\/(files?|uploads?|attachments?|media|download)s?\//i.test(path) || /\.(pdf|png|jpe?g|gif|txt|csv|zip|docx?|xlsx?)(\?|$)/i.test(path);
      if (looksLikeFile || /^(url|href|link|file|download|file_url|download_url)$/i.test(key)) {
        if (!this.links.has(path)) this.links.set(path, owner);
      }
    };
    walk(answer.json, "", 0);
  }

  protected skip(action: FoundAction, caller: Caller, target: string, reason: string, targetOwner?: string): void {
    this.tries.push({
      action: action.key,
      pass: "main",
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

  protected withQuery(action: FoundAction, path: string, value: string): string {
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

  protected bodyFor(action: FoundAction, marker: string): unknown {
    return action.body === undefined ? undefined : fillValue(action.body, { marker });
  }

  /** Anything but a read. Every write is tried on a fresh copy of the record, then read back. */
  protected isWrite(action: FoundAction): boolean {
    return action.method !== "GET";
  }

  protected writeCount = 0;

  /** A marker for one write: the owner's marker with a suffix, so leaks still match and a read-back sees the change. */
  protected writeMarker(owner: string): string {
    return `${this.markerFor(owner)}-w${++this.writeCount}`;
  }

  /** The action that reads one record of a resource back, if the app has one. */
  protected readerFor(resource: string): FoundAction | undefined {
    const res = this.config.resources[resource];
    if (!res) return undefined;
    const createShape = shapeOf("GET", splitAction(res.create).path);
    const reads = this.actions.filter((a) => a.kind === "record" && a.resource === resource && a.method === "GET");
    return reads.find((a) => shapeOf("GET", a.path) === `${createShape}/{}`) ?? reads.find((a) => !a.resourceGuessed);
  }

  /** Read a record as its owner (or another account), for comparing before and after a write. */
  protected async readRecord(rec: RecordRef, as?: Session): Promise<{ status: number; json: unknown } | undefined> {
    const reader = this.readerFor(rec.resource);
    const who = as ?? this.sessions.get(rec.owner);
    if (!reader || !who) return undefined;
    const answer = await this.send(who, "GET", this.recordPath(reader, rec));
    return answer && !answer.tooDeep ? { status: answer.status, json: answer.json } : undefined;
  }

  /**
   * A record as its owner sees it. An app that can't show one by itself often lists them, so then it's looked
   * up in the list. One that isn't in there reads as gone.
   */
  protected async lookAt(rec: RecordRef): Promise<{ status: number; json: unknown } | undefined> {
    if (this.readerFor(rec.resource)) return this.readRecord(rec);
    const list = this.listFor(rec.resource);
    const who = this.sessions.get(rec.owner);
    if (!list || !who) return undefined;
    const answer = await this.send(who, "GET", this.withQuery(list, list.path, this.markerFor(rec.owner)));
    if (!answer || answer.status < 200 || answer.status > 299) return undefined;
    const lists = [answer.json, ...(answer.json !== null && typeof answer.json === "object" ? Object.values(answer.json) : [])].filter(Array.isArray) as unknown[][];
    if (!lists.length) return undefined;
    const field = this.config.resources[rec.resource]!.id_field.split(".").pop()!;
    const found = lists.flat().find((x) => String(readId(x, field)) === String(rec.id));
    return found === undefined ? { status: 404, json: undefined } : { status: answer.status, json: found };
  }

  /** The action that lists a resource: a read of the address it's made at. */
  private listFor(resource: string): FoundAction | undefined {
    const res = this.config.resources[resource];
    if (!res || res.parent) return undefined;
    const shape = shapeOf("GET", splitAction(res.create).path);
    return this.actions.find((a) => a.kind === "plain" && a.method === "GET" && shapeOf("GET", a.path) === shape);
  }

  /** Fields that change by themselves, by what they're in and who reads it. */
  private readonly moving = new Map<string, Set<string>>();
  private movesAllKnown = false;

  /** Read these, wait, and read them again. Nobody writes to them in between, so what's different moves by itself. */
  private async readTwice(all: Array<{ key: string; look: Look }>, wait: number): Promise<void> {
    const first: Array<Awaited<ReturnType<Look>>> = [];
    for (const { look } of all) first.push(await look());
    if (wait) await new Promise((r) => setTimeout(r, wait));
    for (const [i, { key, look }] of all.entries()) {
      const [was, now] = [first[i], await look()];
      const fields = this.moving.get(key) ?? new Set<string>();
      if ([was, now].every((x) => x && x.status >= 200 && x.status < 300)) for (const d of differences(was!.json, now!.json)) fields.add(d.field);
      this.moving.set(key, fields);
    }
  }

  /**
   * Does this change without a write? A counter of how often it was looked at, the last time it was read, or a job
   * that gets on with it. A new one is read twice in a row. If that doesn't explain it, everything there is gets
   * read over a second apart, since many times are kept in seconds. That's once in a run, so there's one wait.
   * Only done when something did change. False when there's nothing left to find out.
   */
  private async moreMoves(key: string, fresh: () => Promise<Look | undefined>): Promise<boolean> {
    if (this.movesAllKnown) return false;
    if (!this.moving.has(key)) {
      this.moving.set(key, new Set());
      const look = await fresh();
      if (look) await this.readTwice([{ key, look }], 0);
      return true;
    }
    this.movesAllKnown = true;
    const all: Array<{ key: string; look: Look }> = [];
    for (const { label } of this.accounts.filter((a) => !a.keyOf)) {
      for (const resource of resourceOrder(this.config)) {
        const look = this.mainRecord(resource, label) && (await this.freshLook({ resource, owner: label }, 4));
        if (look) all.push({ key: `${resource}\n${label}`, look });
      }
      if (this.keepAnswers) all.push({ key: `${ACCOUNT}\n${label}`, look: () => this.lookAtAccount(label) });
    }
    await this.readTwice(all, 1_100);
    return true;
  }

  /**
   * A way to read a new record like this one. What was sent before this may have changed any that's already there.
   * With other numbers in it: a value that only one of their records has is how that one is told from the rest.
   */
  private async freshLook(like: Pick<RecordRef, "resource" | "owner">, by: number): Promise<Look | undefined> {
    const owner = this.sessions.get(like.owner);
    const one = owner && (await this.createUnlike(like.resource, owner, by));
    return one && (() => this.lookAt(one));
  }

  /** The fields of these records that change by themselves. `more` finds out about others. */
  private movesOf(rec: Pick<RecordRef, "resource" | "owner">): Moves {
    const key = `${rec.resource}\n${rec.owner}`;
    return { fields: this.moving.get(key) ?? new Set(), more: () => this.moreMoves(key, () => this.freshLook(rec, 3)) };
  }

  /** What a write did to the record it was about, and not what would have changed without it. */
  private async compared(rec: RecordRef, before: { status: number; json: unknown } | undefined, after: { status: number; json: unknown } | undefined, body: unknown): Promise<ReadBack> {
    for (;;) {
      const did = compareRecord(before, after, body, this.movesOf(rec).fields);
      if (did !== "changed" || tookIt(before!.json, after!.json, body) || !(await this.movesOf(rec).more())) return did;
    }
  }

  /** After a write, read the record back and correct the result: a 2xx that changed nothing is unclear, a refusal that changed it got through. */
  protected async readBack(entry: Try, rec: RecordRef, before: { status: number; json: unknown } | undefined, body: unknown, action: FoundAction): Promise<void> {
    if (entry.result === "skipped") return;
    const after = await this.lookAt(rec);
    entry.readBack = await this.compared(rec, before, after, body);
    if (entry.status === undefined) {
      // No answer is no yes and no no. But when somebody else's record is gone or changed after it, that's what it did,
      // as long as the app didn't just lose everything: another one of that owner's is still there, or the accounts are.
      if (entry.target === "own" || !["gone", "changed"].includes(entry.readBack)) return;
      const other = this.mainRecord(rec.resource, rec.owner);
      const there = other && other.id !== rec.id ? await this.lookAt(other) : undefined;
      const kept = there && there.status >= 200 && there.status < 300;
      if (kept || (await this.canSignIn([rec.owner, entry.caller]))) entry.result = "allowed";
      return;
    }
    const reader = this.readerFor(rec.resource);
    // A list often leaves fields out. What was sent may have been saved in one of those.
    if (!reader && entry.readBack === "unchanged" && comparedFields(before?.json, body).unseen.length) entry.readBack = "unknown";
    if (entry.readBack === "changed" || entry.readBack === "gone") {
      if (entry.result !== "allowed") entry.result = "allowed";
    } else if (entry.readBack === "unchanged" && entry.result === "allowed") {
      entry.result = "unclear";
      const { fields, unseen } = comparedFields(before?.json, body);
      const children = Object.entries(this.config.resources).filter(([, r]) => r.parent === rec.resource).map(([name]) => name);
      const moving = this.movesOf(rec).fields;
      entry.checked = { read: (reader ?? this.listFor(rec.resource)!).key, fields: fields.filter((f) => !moving.has(f)), ...(unseen.length ? { unseen } : {}), ...(children.length ? { children } : {}) };
      if (this.ownerNoEffect.has(`${action.key}|${rec.owner}`)) entry.noEffect = true;
    }
  }

  /** Do these accounts still exist? An app that restarted without its data has lost them too. Who's signed out has none. */
  private async canSignIn(labels: string[]): Promise<boolean> {
    for (const label of new Set(labels)) {
      const caller = this.sessions.get(label);
      if (!caller) continue;
      const who = this.sessions.get(this.recordOwner(caller).label)!;
      if (this.config.auth.type === "header") {
        // Its token came with the config, so there's nothing to sign in with. The app has to know whose it is.
        const own = await this.lookAtAccount(who.label);
        if (!own || own.status < 200 || own.status > 299) return false;
        continue;
      }
      try {
        // Some apps end the sign-in before this one, so the rest of the run goes on with the new one.
        who.headers = await signIn(this.http, this.config.app.url, this.config.auth, who, helpIn(this.loaded));
      } catch {
        return false;
      }
    }
    return true;
  }

  /** What a write to one of somebody's records did to anything else. */
  private readonly beside = new Map<string, Beside[]>();

  /** Somebody else to look at when this account does something: like them, if there is one. */
  private another(owner: string): TestAccount | undefined {
    const me = this.accounts.find((a) => a.label === owner);
    const others = this.accounts.filter((a) => !a.keyOf && a.label !== owner);
    return others.find((a) => a.role === me?.role && a.tenant === me.tenant) ?? others.find((a) => a.tenant === me?.tenant) ?? others[0];
  }

  /** Where each account reads its own profile. null where the app has no such place. */
  private readonly profileAt = new Map<string, string | null>();
  /** An account as it sees itself: an answer with its own email or id in it, from a page like GET /me or GET /users/{user_id}. */
  private async lookAtAccount(label: string): Promise<{ status: number; json: unknown } | undefined> {
    const [who, account] = [this.sessions.get(label), this.accounts.find((a) => a.label === label)];
    if (!who || !account) return undefined;
    const read = async (path: string) => {
      const answer = await this.send(who, "GET", path);
      return answer && !answer.tooDeep ? { status: answer.status, json: answer.json } : undefined;
    };
    const known = this.profileAt.get(label);
    if (known !== undefined) return known === null ? undefined : read(known);
    for (const action of this.actions.filter((a) => a.method === "GET" && ["plain", "unmatched"].includes(a.kind) && !a.requiredQuery?.length && !a.path.includes("?"))) {
      const vars = Object.fromEntries(action.params.map((p) => [p, this.valueFor(account, p)]));
      if (Object.values(vars).some((v) => v === undefined)) continue;
      const path = fillPath(action.path, vars as Vars);
      const got = await read(path);
      const own = got && got.status < 300 ? unwrap(got.json) : undefined;
      if (!isObject(own)) continue;
      // An id in the address comes back in anything that's about that id.
      const isIt = (account.email && own.email === account.email) || (!action.params.length && account.userId !== undefined && [own.id, own._id, own.user_id].some((id) => id !== undefined && String(id) === String(account.userId)));
      if (!isIt) continue;
      this.profileAt.set(label, path);
      return got;
    }
    this.profileAt.set(label, null);
    return undefined;
  }

  /**
   * Look at what somebody has, and somebody else: the first record of every kind and their account. And then again
   * after a write that isn't about those. What changes by itself doesn't count, and neither does a time that's now.
   */
  protected async watch(owner: string): Promise<() => Promise<Beside[]>> {
    const was: Array<{ kind: string; other: boolean; look: Look; before: unknown; moves: () => Moves }> = [];
    for (const label of [owner, this.another(owner)?.label]) {
      if (label === undefined) continue;
      const add = async (kind: string, look: Look, moves: () => Moves) => {
        const before = await look();
        if (before && before.status >= 200 && before.status < 300) was.push({ kind, other: label !== owner, look, before: before.json, moves });
      };
      for (const kind of Object.keys(this.config.resources)) {
        const rec = this.mainRecord(kind, label);
        if (rec) await add(kind, () => this.lookAt(rec), () => this.movesOf(rec));
      }
      const [look, key] = [() => this.lookAtAccount(label), `${ACCOUNT}\n${label}`];
      await add(ACCOUNT, look, () => ({ fields: this.moving.get(key) ?? new Set(), more: () => this.moreMoves(key, async () => look) }));
    }
    return async () => {
      // All of it first: finding out what moves makes new records, and those can show in the rest.
      const now: Array<Awaited<ReturnType<Look>>> = [];
      for (const { look } of was) now.push(await look());
      const out: Beside[] = [];
      for (const [i, { kind, other, before, moves }] of was.entries()) {
        const after = now[i];
        const whose = other ? { other: true as const } : {};
        if (!after || after.status === 429) continue;
        if (after.status >= 400) out.push({ kind, did: "gone", ...whose });
        if (after.status < 200 || after.status > 299) continue;
        const saved = kind === ACCOUNT ? undefined : unwrap(this.config.resources[kind]!.body);
        const changed = () => differences(before, after.json).filter((d) => !moves().fields.has(d.field) && ((isObject(saved) && topOf(d.field) in saved) || !movedToNow(d.field, d.was, d.is)));
        while (changed().length && (await moves().more()));
        const fields = [...new Set(changed().map((d) => d.field))].sort();
        if (fields.length) out.push({ kind, did: "changed", ...whose, fields });
      }
      return out;
    };
  }
  /** Writes that answered 2xx to the record's own owner and changed nothing a read shows, on a fresh record. */
  private readonly ownerNoEffect = new Set<string>();

  protected isDestructive(action: FoundAction): boolean {
    if (action.method === "DELETE") return true;
    const res = action.resource ? this.config.resources[action.resource] : undefined;
    const shape = shapeOf(action.method, action.path);
    return (res?.destructive ?? []).some((t) => {
      const { method, path } = splitAction(t);
      return shapeOf(method, path) === shape;
    });
  }

  protected recordPath(action: FoundAction, rec: RecordRef, parentIds = rec.parentIds): string {
    const vars: Vars = { ...alignFromEnd(action.parentParams ?? [], parentIds), [action.idParam!]: rec.id };
    return this.withQuery(action, fillPath(action.path, vars), this.markerFor(rec.owner));
  }

  /** What the request gets when the record's owner sends it. Asked once per record, or once per owner for destructive actions. */
  protected async baseline(action: FoundAction, owner: TestAccount, rec: RecordRef, fresh: boolean): Promise<number | undefined> {
    const key = fresh ? `${action.key}|${owner.label}` : `${action.key}|${rec.resource}|${rec.id}`;
    if (this.ownerStatus.has(key)) return this.ownerStatus.get(key);
    let target: RecordRef | undefined = rec;
    if (fresh) target = await this.createRecord(rec.resource, this.sessions.get(owner.label)!, true);
    let status: number | undefined;
    if (target) {
      const [as, path] = [this.sessions.get(owner.label), this.recordPath(action, target)];
      let body = this.bodyFor(action, this.writeMarker(owner.label));
      const before = fresh ? await this.lookAt(target) : undefined;
      const others = fresh && this.keepAnswers ? await this.watch(owner.label) : undefined;
      const send = () => this.send(as, action.method, path, body);
      const answer = await this.onOtherDays(action, await send(), () => ((body = this.bodyFor(action, this.writeMarker(owner.label))), send()));
      const did = answer && (await others?.());
      if (did?.length) this.beside.set(`${action.key}|${owner.label}`, did);
      status = answer?.status;
      if (answer && status! >= 200 && status! <= 299) for (const s of secretsIn(answer.json)) this.noteOf(s, this.recordOwner(owner).label, action);
      // A delete, or a new value for a field, that did nothing isn't "nothing to change": it didn't work.
      if (answer && classifyAnswer(answer, this.config.denied_when) === "allowed" && before && action.method !== "DELETE" && (await this.compared(target, before, await this.lookAt(target), body)) === "unchanged") {
        if (!(await this.withOtherValues(action, owner.label, target, path)) && !comparedFields(before.json, body).asked) this.ownerNoEffect.add(key);
      }
    }
    this.ownerStatus.set(key, status);
    return status;
  }

  /**
   * An edit that sends what the record already has can't show that it did anything. So its owner sends it with another
   * value, and what then changes the record is what everybody sends for the rest of the run.
   */
  private async withOtherValues(action: FoundAction, owner: string, rec: RecordRef, path: string): Promise<boolean> {
    for (const other of otherValues(action.body, action.bodySchema)) {
      const before = await this.lookAt(rec);
      const body = fillValue(other, { marker: this.writeMarker(owner) });
      const answer = await this.send(this.sessions.get(owner), action.method, path, body);
      if (!answer || answer.status >= 500 || answer.status === 429) return false;
      if (classifyAnswer(answer, this.config.denied_when) !== "allowed" || (await this.compared(rec, before, await this.lookAt(rec), body)) !== "changed") continue;
      action.body = other;
      return true;
    }
    return false;
  }

  async tryRecordAction(action: FoundAction): Promise<void> {
    const fresh = this.isWrite(action);
    for (const caller of this.callers()) {
      for (const { target, owner } of this.targetsFor(caller)) {
        const rec = this.mainRecord(action.resource!, owner.label);
        if (!rec) {
          this.skip(action, caller, target, `no ${action.resource} record of ${owner.label}`, owner.label);
          continue;
        }
        const ownerStatus = await this.baseline(action, owner, rec, fresh);
        await this.tryOnRecord(action, caller, target, owner, rec, fresh, ownerStatus);
      }
      await this.tryMixed(action, caller, fresh);
    }
  }

  /**
   * Send one record action as the caller. A write goes to a fresh copy made just
   * before, which is read back as its owner before and after.
   */
  protected async tryOnRecord(
    action: FoundAction,
    caller: Caller,
    target: string,
    owner: TestAccount,
    rec: RecordRef,
    fresh: boolean,
    ownerStatus?: number,
    options: AttemptOptions & { path?: (rec: RecordRef) => string; body?: unknown; method?: string } = {},
  ): Promise<Try | undefined> {
    let aimed: RecordRef | undefined = rec;
    if (fresh) aimed = await this.createRecord(rec.resource, this.sessions.get(owner.label)!, true);
    if (!aimed) {
      this.skip(action, caller, target, `couldn't make a fresh ${action.resource} record for ${owner.label}`, owner.label);
      return undefined;
    }
    const before = fresh ? await this.lookAt(aimed) : undefined;
    const body = "body" in options ? options.body : this.bodyFor(action, fresh ? this.writeMarker(owner.label) : this.markerFor(owner.label));
    const path = options.path ? options.path(aimed) : this.recordPath(action, aimed);
    const { entry } = await this.attempt(action, caller, target, owner.label, { method: options.method ?? action.method, path, ...(body === undefined ? {} : { body }) }, ownerStatus, options);
    if (fresh) await this.readBack(entry, aimed, before, body, action);
    const beside = target === "own" && !options.pass && entry.result === "allowed" ? this.beside.get(`${action.key}|${owner.label}`) : undefined;
    if (beside) entry.beside = beside;
    // Sent again, a write needs its own fresh copy too.
    this.replays.set(entry, () => this.tryOnRecord(action, caller, target, owner, rec, fresh, ownerStatus, "body" in options ? { ...options, body: withFreshUnique(options.body) } : options));
    return entry;
  }

  /** For nested records: the caller's own parent with another account's child. */
  protected async tryMixed(action: FoundAction, caller: Caller, fresh: boolean): Promise<void> {
    if (!caller || !action.parentParams?.length) return;
    const mine = this.recordOwner(caller);
    const ownChild = this.mainRecord(action.resource!, mine.label);
    const other = this.targetsFor(caller).find((t) => t.target === "other")?.owner;
    if (!ownChild || !other) return;
    const theirs = this.mainRecord(action.resource!, other.label);
    if (!theirs) return;
    await this.tryOnRecord(action, caller, "mixed", other, theirs, fresh, undefined, {
      path: (rec) => this.recordPath(action, rec, ownChild.parentIds),
    });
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
      // attempt() notes whatever it makes, so it's cleaned up.
      await this.watched(caller, action, () => this.attempt(action, caller, parentIds.length && caller ? "own" : "none", undefined, { method: action.method, path, body }, undefined, { parentIds }));
    }
  }

  async tryPlainAction(action: FoundAction): Promise<void> {
    for (const caller of this.callers()) {
      const marker = this.markerFor(caller ? this.recordOwner(caller).label : SIGNED_OUT);
      const path = this.withQuery(action, action.path, marker);
      const send = async () => {
        const [body, at] = [this.bodyFor(action, marker), this.tries.length];
        let answer: HttpResponse | undefined;
        await this.watched(caller, action, async () => {
          const tried = await this.attempt(action, caller, "none", undefined, { method: action.method, path, ...(body === undefined ? {} : { body }) });
          answer = tried.answer;
          return tried;
        });
        return { answer, at };
      };
      const sent = [await send()];
      const counts = await this.onOtherDays(action, sent[0]!.answer, async () => {
        const next = await send();
        sent.push(next);
        return next.answer;
      });
      // Only one of them counts: the days the app refused were Sentinly's mistake.
      if (counts && sent.length > 1) {
        const [from, which] = [sent[0]!.at, sent.findIndex((s) => s.answer === counts)];
        this.tries.splice(from, this.tries.length - from, ...this.tries.slice(sent[which]!.at, sent[which + 1]?.at));
      }
    }
  }

  /** Send a write that isn't about one of the caller's records, and note what it did to anything there is. */
  private async watched(caller: Caller, action: FoundAction, send: () => Promise<{ entry: Try; answer: HttpResponse | undefined }>): Promise<void> {
    const others = caller && this.keepAnswers && this.isWrite(action) ? await this.watch(this.recordOwner(caller).label) : undefined;
    const changed = !caller && isPulse(action.method, action.path) ? await this.lookAround() : undefined;
    const { entry, answer } = await send();
    // What it says it made, it made.
    if (changed && answer && entry.result === "allowed" && entry.status !== 201 && !entry.leaks.length && !entry.exposed && !(await changed()) && !(await this.takesSomething(entry.request, answer))) this.addNote(entry, NOTHING_SEEN);
    const did = entry.result === "allowed" ? await others?.() : undefined;
    if (did?.length) entry.beside = did;
  }

  /**
   * Does a write to an address like /status need to be given something, or does it give something new back? Then it's
   * there to keep what it's sent, also when that shows nowhere. Sent again with nothing in it, to know.
   */
  private async takesSomething(sent: TryRequest, answer: HttpResponse): Promise<boolean> {
    const [path, query] = sent.path.split("?") as [string, string?];
    const empty = sent.body === undefined ? undefined : {};
    const bare = await this.send(undefined, sent.method, path, empty);
    const filledIn = query !== undefined || (isObject(sent.body) ? Object.keys(sent.body).length > 0 : sent.body !== undefined);
    if (filledIn && bare && bare.status !== 429 && classifyAnswer(bare, this.config.denied_when) !== "allowed") return true;
    return givesBack(answer, [sent.body, Object.fromEntries(new URLSearchParams(query))], bare);
  }

  /**
   * Look at all there is to see: two accounts and a record of each kind of theirs, and the pages with nothing to fill
   * in, signed in and signed out. Then again after a write, to know if it did anything. What changes by itself, like
   * a clock or a counter of requests, doesn't count. Whatever was sent before may have taken the records, so then
   * there are new ones.
   */
  private async lookAround(): Promise<() => Promise<boolean>> {
    const looks: Look[] = [];
    const ok = (a: Awaited<ReturnType<Look>>) => a !== undefined && a.status >= 200 && a.status <= 299;
    const [me] = this.accounts.filter((a) => !a.keyOf);
    for (const label of me ? [me.label, this.another(me.label)?.label] : []) {
      const who = label === undefined ? undefined : this.sessions.get(label);
      if (!who) continue;
      for (const resource of resourceOrder(this.config)) {
        const main = this.mainRecord(resource, who.label);
        const rec = main && ok(await this.lookAt(main)) ? main : await this.createRecord(resource, who, true);
        if (rec) looks.push(() => this.lookAt(rec));
      }
      looks.push(() => this.lookAtAccount(who.label));
    }
    const pages = this.actions.filter((a) => a.kind === "plain" && a.method === "GET" && !a.requiredQuery?.length && !a.path.includes("?") && !/(log|sign)-?_?(out|off)/i.test(a.path));
    for (const { path } of pages.slice(0, 15)) {
      for (const who of [undefined, me && this.sessions.get(me.label)]) {
        looks.push(async () => {
          const a = await this.send(who, "GET", path);
          return a && { status: a.status, json: a.json ?? pageOf(a) };
        });
      }
    }
    const all = async () => {
      const out: unknown[] = [];
      for (const look of looks) {
        const a = await look();
        out.push(a?.status === 429 ? undefined : a);
      }
      return out;
    };
    const fields = (was: unknown, is: unknown) => (was === undefined || is === undefined ? [] : differences(was, is).filter((d) => !movedToNow(d.field, d.was, d.is)).map((d) => d.field));
    const [first, before] = [await all(), await all()];
    return async () => {
      const after = await all();
      const did = before.map((was, i) => fields(was, after[i]).filter((f) => !fields(first[i], was).includes(f)));
      if (!did.some((d) => d.length)) return false;
      // Slower than that, like a job that gets on with its work: then it goes on changing.
      const later = await all();
      return did.some((d, i) => d.some((f) => !fields(after[i], later[i]).includes(f)));
    };
  }

  /** Profile values for every account, from answers to plain reads like GET /api/me. */
  async learnProfiles(): Promise<void> {
    const reads = this.actions.filter((a) => a.kind === "plain" && a.method === "GET" && !a.requiredQuery?.length && !a.path.includes("?"));
    for (const account of this.accounts) {
      if (account.keyOf) continue;
      const profile: Record<string, string | number> = {};
      if (scalar(account.userId)) profile.user_id = account.userId;
      if (account.email) profile.email = account.email;
      if (this.keepAnswers) this.things.note(account.label, ACCOUNT, { ...this.signedUpWith(), email: account.email });
      for (const action of reads) {
        const answer = await this.send(this.sessions.get(account.label), "GET", action.path);
        const json = answer?.json;
        if (answer && answer.status <= 299) for (const s of secretsIn(json)) {
          if (s.kind === "owner" && this.isOwn(s, action, account)) this.noteWith(s.value, account.label);
          // It was there before anything was tried, so a create that answers with it later didn't make it.
          if (!this.madeFor.has(s.value)) this.foundIn.add(s.value);
        }
        if (!answer || answer.status > 299 || json === null || typeof json !== "object" || Array.isArray(json)) continue;
        if (this.keepAnswers) this.things.note(account.label, ACCOUNT, json);
        for (const [k, v] of Object.entries(json)) if (scalar(v) && profile[k] === undefined) profile[k] = v;
      }
      this.profiles.set(account.label, profile);
    }
  }

  /** A value for a placeholder that names something about an account, like {user_id} or {username}. */
  protected valueFor(owner: TestAccount, param: string): string | number | undefined {
    const profile = this.profiles.get(owner.label) ?? {};
    if (profile[param] !== undefined) return profile[param];
    if (/^(id|user|account|member|profile)(_?id|Id)?$/.test(param)) return profile.user_id ?? profile.id;
    const base = param.replace(/(_id|Id)$/, "");
    for (const name of Object.keys(this.config.resources)) {
      if (singular(name) === base) return this.mainRecord(name, owner.label)?.id;
    }
    return undefined;
  }

  /**
   * Is this placeholder about the account itself, so that its value is surely theirs? {user_id} and {email} are, and
   * so is {id} in /users/{id}. In /reports/{id} nothing says which report it is, and the account's own id is a guess.
   */
  private surely(path: string, param: string): boolean {
    if (!/^_?(id|uuid|guid|key|slug|code|name|number|ref|type|token|hash)$/i.test(param)) return true;
    const before = path.slice(0, path.indexOf(`{${param}}`)).split("/").filter(Boolean).at(-1) ?? "";
    return OF_PEOPLE.test(before);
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
        const { answer, entry } = await this.attempt(action, caller, target, owner.label, { method: "GET", path }, this.ownerStatus.get(key));
        if (target === "own" || entry.result !== "allowed" || entry.leaks.length || !answer) continue;
        // A guessed value was a wrong one when its owner finds nothing at it, or when it leads the caller to
        // something of their own. Only what nobody else has says so: every test account signs up with the same name.
        if (action.params.every((p) => this.surely(action.path, p))) continue;
        const theirs = caller !== undefined && holdsOf(answer, path, this.marksOf(this.recordOwner(caller).label)) === "own";
        if (theirs || this.ownerStatus.get(key) === 404) {
          entry.result = "skipped";
          entry.reason = `no value for {${action.params.join("}, {")}} that's surely ${owner.label}'s`;
        }
      }
    }
  }

  /** Ids seen in answers that aren't Sentinly's records: read them as every caller. Reads only, never writes. */
  async trySeen(): Promise<void> {
    for (const [resource, ids] of [...this.seen].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const ours = new Set(this.records.filter((r) => r.resource === resource).map((r) => String(r.id)));
      const strangers = [...ids.keys()].filter((id) => !ours.has(id)).slice(0, SEEN_LIMIT);
      if (strangers.length === 0) continue;
      const reads = this.actions.filter((a) => this.tryable(a) && a.kind === "record" && a.resource === resource && a.method === "GET" && !a.parentParams?.length);
      for (const action of reads) {
        for (const caller of this.callers()) {
          for (const id of strangers) {
            const path = this.withQuery(action, fillPath(action.path, { [action.idParam!]: id }), this.markerFor(labelOf(caller)));
            // Made by this caller, by a create the config doesn't list: its own, not a stranger's.
            const own = caller !== undefined && this.madeIds.get(`${resource}|${id}`) === this.recordOwner(caller).label;
            await this.attempt(action, caller, own ? "own" : "seen", undefined, { method: "GET", path });
          }
        }
      }
    }
  }

  // ---------- clean-up ----------

  protected deleters?: Map<string, FoundAction>;

  /** The action that deletes one record of a resource, if the app has one. */
  protected deleterFor(resource: string): FoundAction | undefined {
    if (!this.deleters) {
      this.deleters = new Map();
      for (const a of this.actions) {
        if (a.kind === "record" && a.method === "DELETE" && a.resource && !this.deleters.has(a.resource)) this.deleters.set(a.resource, a);
      }
    }
    return this.deleters.get(resource);
  }

  /** Write a new record to the journal, with how and as whom to delete it. */
  protected note(ref: RecordRef): void {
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
    // It may have been stuck for a while. What's left in it is worth another try.
    this.http.tryAgain();
    const failed: Array<{ rec: RecordRef; why: string }> = [];
    // Children before parents, newest first.
    const order = resourceOrder(this.config).reverse();
    for (const resource of order) {
      const del = this.deleterFor(resource);
      for (const rec of [...this.records].reverse().filter((r) => r.resource === resource)) {
        const owner = this.sessions.get(rec.owner);
        if (!del || !owner) {
          failed.push({ rec, why: `made ${owner ? "by " + rec.owner : "signed out"}${del ? "" : ", no delete action"}` });
          continue;
        }
        const answer = await this.send(owner, "DELETE", this.recordPath(del, rec));
        // A 404 may mean it's already gone (a test deleted it), or only "not yours":
        // it goes through the same check as a failed delete before it's taken off the journal.
        if (!answer || answer.status < 200 || answer.status > 299) {
          failed.push({ rec, why: `delete as ${rec.owner} answered ${answer?.status ?? "nothing"}` });
        } else {
          this.journal?.remove(resource, rec.id);
        }
      }
    }
    // A child can go with its parent (comments with their booking): only list what's still there.
    // Only an account that may see the record can tell it's gone: its owner, or a role allowed
    // to act on others' records. A 404 to anyone else may just mean "not yours".
    const leftovers: string[] = [];
    const mayCross = new Set(this.config.can_access_others ?? []);
    const privileged = this.accounts.filter((a) => !a.keyOf && mayCross.has(a.role));
    for (const { rec, why } of failed) {
      const readers = [this.sessions.get(rec.owner), ...privileged.map((a) => this.sessions.get(a.label))].filter((x): x is Session => x !== undefined);
      let gone = readers.length > 0;
      for (const who of readers) {
        const seen = await this.readRecord(rec, who);
        if (!seen || (seen.status !== 404 && seen.status !== 410)) {
          gone = false;
          break;
        }
      }
      if (gone) {
        this.journal?.remove(rec.resource, rec.id);
        continue;
      }
      leftovers.push(`${rec.resource} ${rec.id} (${why})`);
    }
    return leftovers;
  }

}

