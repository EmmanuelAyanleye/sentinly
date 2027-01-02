// The extra passes that run after the main pass (build spec, "How a run works").
// Each one covers rows marked V1 in the scenario table.
import { cleansUp } from "../config/schema.js";
import type { FoundAction } from "../actions/collect.js";
import { templatePath } from "../actions/har.js";
import { makeAction, type Method } from "../actions/types.js";
import type { Session, TestAccount } from "../auth/accounts.js";
import { fillPath, fillValue, readField } from "../auth/template.js";
import { readJson } from "../http.js";
import { endsOwnAccount, MainPass, SIGNED_OUT, type Caller, type RecordRef } from "./main-pass.js";
import type { Try } from "./results.js";

/** Fields that often decide who owns what or who may do what. */
export const BUILT_IN_FIELDS = ["role", "is_admin", "owner_id", "user_id", "org_id", "verified", "plan"];
/** Fields that say what somebody may do, or whose something is, by their names. */
export const PRIVILEGED = /role|admin|owner|user_?id|org|team|verified|plan|tier|credit|permission|scope|status/i;
const ID_LIKE = /(^|_|-)(id|user|owner|account|org|team)(_?id)?$|^(user|owner|account|org|team)Id$/i;
const SEARCH_LIKE = /^(q|query|search|filter|term|text|keyword|keywords|name|note)$/i;
/** How many file links seen in answers are tried, at most. */
const LINK_LIMIT = 30;

interface Variant {
  name: string;
  method?: string;
  headers?: Record<string, string>;
  /** Change the filled-in path. `template` says which parts are fixed words and which are ids. */
  path?: (path: string, template: string, id?: string | number) => string;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Change each fixed word of a path (not the ids in it), leaving any query alone. */
function mapLiteral(path: string, template: string, change: (segment: string, index: number) => string): string {
  const [bare, query] = splitQuery(path);
  const filled = bare.split("/");
  const words = splitQuery(template)[0].split("/");
  if (filled.length !== words.length) return path;
  const out = filled.map((seg, i) => (seg && !/^\{.*\}$/.test(words[i] ?? "") ? change(seg, i) : seg));
  return out.join("/") + query;
}

function splitQuery(path: string): [string, string] {
  const q = path.indexOf("?");
  return q === -1 ? [path, ""] : [path.slice(0, q), path.slice(q)];
}

/** Replace the record id where it stands in the path, the last place it appears as a whole segment. */
function replaceId(path: string, id: string | number, by: string): string {
  const [bare, query] = splitQuery(path);
  const segs = bare.split("/");
  const at = segs.lastIndexOf(encodeURIComponent(String(id)));
  if (at === -1) return path;
  segs[at] = by;
  return segs.join("/") + query;
}

/** The request variants tried on every refused request. */
export function variantsFor(method: string, onRecord: boolean, id?: string | number): Variant[] {
  const out: Variant[] = [];
  if (method === "GET") out.push({ name: "head", method: "HEAD" });
  else if (method !== "POST") {
    out.push({ name: "method_override", method: "POST", headers: { "X-HTTP-Method-Override": method } });
    out.push({ name: "x_http_method", method: "POST", headers: { "X-HTTP-Method": method } });
  }
  out.push({ name: "trailing_slash", path: (p) => `${splitQuery(p)[0]}/${splitQuery(p)[1]}` });
  out.push({ name: "letter_case", path: (p, t) => mapLiteral(p, t, (s) => s.toUpperCase()) });
  out.push({ name: "double_slash", path: (p, t) => mapLiteral(p, t, (s, i) => (i === 1 ? `${s}/` : s)) });
  out.push({
    name: "encoded",
    path: (p, t) => {
      let done = false;
      const words = splitQuery(t)[0].split("/");
      const last = words.reduce((acc, w, i) => (w && !/^\{.*\}$/.test(w) ? i : acc), -1);
      return mapLiteral(p, t, (s, i) => {
        if (done || i !== last) return s;
        done = true;
        return `%${s.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}${s.slice(1)}`;
      });
    },
  });
  if (onRecord && id !== undefined && /^\d+$/.test(String(id))) {
    out.push({ name: "leading_zero", path: (p) => replaceId(p, id, `0${id}`) });
    out.push({ name: "id_list", path: (p) => replaceId(p, id, encodeURIComponent(`${id},${id}`)) });
  }
  return out;
}

const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const unb64 = (s: string): unknown => {
  try {
    return readJson(Buffer.from(s, "base64url").toString("utf8")).json;
  } catch {
    return undefined;
  }
};

/** Tampered versions of a JWT (header.payload.signature): each must be refused. */
export function brokenJwts(token: string, topRole: string): Array<{ name: string; token: string }> {
  const [h, p, sig] = token.split(".");
  const header = h ? unb64(h) : undefined;
  const payload = p ? unb64(p) : undefined;
  if (!isObject(header) || !isObject(payload) || sig === undefined) return [];
  const withRole = { ...payload };
  for (const key of ["role", "roles", "scope"]) {
    if (key in withRole) withRole[key] = Array.isArray(withRole[key]) ? [topRole] : topRole;
  }
  if (!("role" in withRole) && !("roles" in withRole)) withRole.role = topRole;
  const flipped = sig ? sig.slice(0, -1) + (sig.endsWith("A") ? "B" : "A") : "AAAA";
  return [
    { name: "expired", token: `${h}.${b64({ ...payload, exp: Math.floor(Date.now() / 1000) - 3600 })}.${sig}` },
    { name: "bad_signature", token: `${h}.${p}.${flipped}` },
    // When the account already has the top role, editing it changes nothing: that would be the real token.
    ...(JSON.stringify(withRole) === JSON.stringify(payload) ? [] : [{ name: "edited_role", token: `${h}.${b64(withRole)}.${sig}` }]),
    { name: "alg_none", token: `${b64({ alg: "none", typ: "JWT" })}.${b64(withRole)}.` },
  ];
}

/** A cookie header with every value changed a little. */
export function tamperedCookie(cookie: string, keep: (name: string, value: string) => boolean = () => false): string {
  return cookie
    .split(";")
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq === -1) return part;
      const value = part.slice(eq + 1);
      // A CSRF cookie stays as it is: tampering with it would be refused by the guard, not the sign-in check.
      if (keep(part.slice(0, eq).trim(), value)) return part;
      return `${part.slice(0, eq + 1)}${value ? value.slice(0, -1) + (value.endsWith("x") ? "y" : "x") : "x"}`;
    })
    .join(";");
}

/**
 * The path of a file link with its changing parts as placeholders, so the same
 * kind of link gets the same entry every run: /files/booking-53.txt becomes
 * /files/{name}. A part with a digit or a file extension changes from record to record.
 */
export function linkTemplate(path: string): string {
  const shaped = templatePath(path);
  return shaped
    .split("/")
    .map((seg) => (seg.startsWith("{") || !seg || !(/\d/.test(seg) || /\.[a-z0-9]{1,5}$/i.test(seg)) ? seg : /\.[a-z0-9]{1,5}$/i.test(seg) ? "{name}" : "{id}"))
    .join("/");
}

/** The main pass, followed by the extra passes. */
export class FullRun extends MainPass {
  private actionByKey(): Map<string, FoundAction> {
    return new Map(this.actions.map((a) => [a.key, a]));
  }

  private callerFor(label: string): Caller {
    return label === SIGNED_OUT ? undefined : this.sessions.get(label);
  }

  private accountFor(label: string | undefined): TestAccount | undefined {
    return label ? this.accounts.find((a) => a.label === label) : undefined;
  }

  /** The role with the most power: the last role allowed to act on others' records, or the last role. */
  private topRole(): string {
    const others = this.config.can_access_others ?? [];
    return others.at(-1) ?? this.config.roles.at(-1) ?? "admin";
  }

  /** Whether a write outside Sentinly's own records may be sent: only when reset can undo it. */
  private mayWritePlain(action: FoundAction): boolean {
    return action.method === "GET" || cleansUp(this.config);
  }

  // ---------- variants ----------

  /** Every refused request again, with another method, path or id spelling. */
  async variantsPass(): Promise<void> {
    const byKey = this.actionByKey();
    const refused = this.tries.filter((t) => t.pass === "main" && t.result === "denied" && t.target !== "mixed");
    for (const t of refused) {
      const action = byKey.get(t.action);
      if (!action || action.needsBody) continue;
      // A create under a parent: what a variant made couldn't be deleted without the parent's id.
      if (action.kind === "create" && action.parentParams?.length) continue;
      const caller = this.callerFor(t.caller);
      const owner = this.accountFor(t.targetOwner);
      const rec = action.kind === "record" && owner ? this.mainRecord(action.resource!, owner.label) : undefined;
      // A refusal judged from the body (a login page, a denied_when match) answered 2xx. A HEAD of it
      // has no body to judge, so it's left out there; every other variant still runs.
      const bodyRefusal = t.status !== undefined && t.status >= 200 && t.status < 300;
      for (const v of variantsFor(action.method, Boolean(rec), rec?.id)) {
        if (bodyRefusal && v.method === "HEAD") continue;
        const options = { pass: `variant:${v.name}`, ...(v.headers ? { headers: v.headers } : {}) };
        if (rec && owner) {
          await this.tryOnRecord(action, caller, t.target, owner, rec, this.isWrite(action), undefined, {
            ...options,
            ...(v.method ? { method: v.method } : {}),
            path: (r) => {
              const base = this.recordPath(action, r);
              return v.path ? v.path(base, action.path, r.id) : base;
            },
          });
        } else {
          const path = v.path ? v.path(t.request.path, action.path) : t.request.path;
          await this.attempt(
            action,
            caller,
            t.target,
            t.targetOwner,
            { method: v.method ?? t.request.method, path, ...(t.request.body === undefined ? {} : { body: t.request.body }) },
            undefined,
            options,
          );
        }
      }
    }
  }

  // ---------- broken tokens ----------

  /** Every action again with tampered sign-ins made from the first account's. Anything not refused is a hole. */
  async brokenTokenPass(): Promise<void> {
    if (this.onlyRoles && !this.onlyRoles.has("broken_token")) return;
    const base = this.allCallers().find((c): c is Session => c !== undefined && !c.keyOf);
    if (!base) return;
    const fakes: Session[] = [];
    for (const [header, value] of Object.entries(base.headers)) {
      const bearer = /^(Bearer|JWT|Token)\s+(.+)$/i.exec(value);
      const token = bearer ? bearer[2]! : header.toLowerCase() === "cookie" ? undefined : value;
      if (token && token.split(".").length === 3) {
        for (const b of brokenJwts(token, this.topRole())) {
          fakes.push(this.fake(base, b.name, { ...base.headers, [header]: bearer ? `${bearer[1]} ${b.token}` : b.token }));
        }
      } else if (header.toLowerCase() === "cookie") {
        const { auth } = this.config;
        // Signed in by another header, a cookie beside it is only the CSRF guard's: the sign-in would still be whole.
        if (auth.type === "token" && auth.header.toLowerCase() !== "cookie") continue;
        const guard = auth.csrf;
        const token = guard ? base.headers[guard.header] : undefined;
        const keep = (name: string, v: string) => (guard?.cookie !== undefined && name === guard.cookie) || (token !== undefined && v === token);
        fakes.push(this.fake(base, "tampered_cookie", { ...base.headers, [header]: tamperedCookie(value, keep) }));
      }
    }
    if (fakes.length === 0) {
      this.log("  broken tokens: the sign-in isn't a JWT or a cookie, nothing to tamper with");
      return;
    }
    for (const action of this.actions.filter((a) => this.tryable(a))) {
      if (action.needsBody || (action.kind === "plain" && !this.mayWritePlain(action))) continue;
      // An accepted broken token would close the base account before the run is done.
      if (action.kind === "plain" && endsOwnAccount(action.method, action.path)) continue;
      for (const fake of fakes) await this.tryAs(action, fake, base);
    }
  }

  private fake(base: Session, name: string, headers: Record<string, string>): Session {
    // keyOf ties it to the base account, so its own records are its target and its own markers aren't leaks.
    return { ...base, label: `broken token (${name})`, role: "broken_token", keyOf: base.label, headers };
  }

  /** Try one action as a stand-in caller on the base account's own record, or once with no record. */
  private async tryAs(action: FoundAction, caller: Session, base: Session, pass = "broken_token"): Promise<void> {
    if (action.kind === "record") {
      const rec = this.mainRecord(action.resource!, base.label);
      if (rec) await this.tryOnRecord(action, caller, "own", base, rec, this.isWrite(action), undefined, { pass });
      return;
    }
    if (action.kind === "unmatched") {
      if (action.method !== "GET") return;
      const vars: Record<string, string | number> = {};
      for (const p of action.params) {
        const v = this.valueFor(base, p);
        if (v === undefined) return;
        vars[p] = v;
      }
      await this.attempt(action, caller, "own", base.label, { method: "GET", path: fillPath(action.path, vars) }, undefined, { pass });
      return;
    }
    const marker = this.markerFor(base.label);
    const res = action.kind === "create" ? this.config.resources[action.resource!] : undefined;
    if (res?.parent) return;
    const body = res ? fillValue(res.body, { marker }) : this.bodyFor(action, marker);
    await this.attempt(
      action,
      caller,
      "none",
      undefined,
      { method: action.method, path: this.withQuery(action, action.path, marker), ...(body === undefined ? {} : { body }) },
      undefined,
      { pass },
    );
  }

  // ---------- parameter swaps and pages ----------

  async paramSwapPass(): Promise<void> {
    const signedIn = this.callers().filter((c): c is Session => c !== undefined);
    for (const action of this.actions.filter((a) => this.tryable(a))) {
      if (action.needsBody || action.method !== "GET" || (action.kind !== "plain" && action.kind !== "unmatched")) continue;
      if (action.kind === "unmatched") continue;
      const names = [...new Set([...new URLSearchParams(splitQuery(action.path)[1]).keys(), ...(action.requiredQuery ?? [])])];
      for (const caller of signedIn) {
        const other = this.targetsFor(caller).find((t) => t.target === "other")?.owner;
        if (other && names.length) await this.swapQuery(action, caller, other, names);
        await this.followPages(action, caller);
      }
    }
    await this.swapBodyIds();
  }

  /** Query fields named like an id get another account's value; search fields get its marker text. */
  private async swapQuery(action: FoundAction, caller: Session, other: TestAccount, names: string[]): Promise<void> {
    const [bare, query] = splitQuery(action.path);
    const params = new URLSearchParams(query);
    let swapped = false;
    for (const name of names) {
      if (SEARCH_LIKE.test(name)) {
        params.set(name, this.markerFor(other.label));
        swapped = true;
      } else if (ID_LIKE.test(name)) {
        const v = this.valueFor(other, name);
        if (v !== undefined) {
          params.set(name, String(v));
          swapped = true;
        }
      }
    }
    if (!swapped) return;
    await this.attempt(action, caller, "other", other.label, { method: "GET", path: `${bare}?${params.toString()}` }, undefined, { pass: "param_swap" });
  }

  /** Follow a list up to max_pages pages, as long as each page brings something new. */
  private async followPages(action: FoundAction, caller: Session): Promise<void> {
    const [bare, query] = splitQuery(action.path);
    const itemsOf = (json: unknown): unknown[] | undefined => {
      if (Array.isArray(json)) return json;
      for (const key of ["items", "data", "results"]) {
        const v = readField(json, key);
        if (Array.isArray(v)) return v;
      }
      return undefined;
    };
    const first = await this.send(caller, "GET", action.path);
    const firstItems = itemsOf(first?.json);
    if (!first || first.status > 299 || !firstItems) return;
    const pages = readField(first.json, "pages");
    const last = Math.min(this.config.max_pages, typeof pages === "number" ? pages : this.config.max_pages);
    let previous = JSON.stringify(firstItems);
    for (let page = 2; page <= last; page++) {
      const params = new URLSearchParams(query);
      params.set("page", String(page));
      const { answer } = await this.attempt(action, caller, "none", undefined, { method: "GET", path: `${bare}?${params.toString()}` }, undefined, {
        pass: "param_swap",
      });
      const items = itemsOf(answer?.json);
      if (!answer || answer.status > 299 || !items || items.length === 0 || JSON.stringify(items) === previous) break;
      previous = JSON.stringify(items);
    }
  }

  /** Body fields named like an id, in edits of the caller's own records, get another account's value. */
  private async swapBodyIds(): Promise<void> {
    for (const action of this.actions.filter((a) => this.tryable(a))) {
      if (action.kind !== "record" || !this.isWrite(action) || this.isDestructive(action) || !isObject(action.body)) continue;
      const keys = Object.keys(action.body).filter((k) => ID_LIKE.test(k));
      if (keys.length === 0) continue;
      for (const caller of this.callers()) {
        if (!caller) continue;
        const mine = this.recordOwner(caller);
        const other = this.targetsFor(caller).find((t) => t.target === "other")?.owner;
        const rec = this.mainRecord(action.resource!, mine.label);
        if (!other || !rec) continue;
        const body = { ...(fillValue(action.body, { marker: this.writeMarker(mine.label) }) as Record<string, unknown>) };
        for (const k of keys) {
          const v = this.valueFor(other, k);
          if (v !== undefined) body[k] = v;
        }
        await this.tryOnRecord(action, caller, "own", mine, rec, true, undefined, { pass: "param_swap", body });
      }
    }
  }

  // ---------- file links ----------

  /** Every file link seen in an answer, fetched as the other accounts and signed out. */
  async fileLinkPass(): Promise<void> {
    const gets = this.actions.filter((a) => a.method === "GET");
    const matcher = (path: string): FoundAction => {
      const bare = splitQuery(path)[0];
      const found = gets.find((a) => {
        const re = new RegExp(`^${splitQuery(a.path)[0].replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\\\{[^}]*\\\}|\{[^}]*\}/g, "[^/]+")}$`);
        return re.test(bare);
      });
      return found ?? ({ ...makeAction("GET" as Method, linkTemplate(bare), "har"), kind: "plain" } as FoundAction);
    };
    // Each record's owner reads it once more, now that every try is done: links added along
    // the way (like a file attached by another account) are seen, and a run of only some
    // roles (--role) sees the same links as a full one.
    for (const rec of this.records) {
      const reader = this.readerFor(rec.resource);
      const owner = this.sessions.get(rec.owner);
      if (!reader || !owner) continue;
      const answer = await this.send(owner, "GET", this.recordPath(reader, rec));
      if (answer && answer.status >= 200 && answer.status < 300) this.collectLinks(answer, rec.owner);
    }
    // Up to two links per owner, in a fixed order: each entry needs one owner's link, and the
    // same owners get tried whatever else the run happened to see first.
    const order = new Map(this.accounts.map((acc, i) => [acc.label, i]));
    const byOwner = new Map<string, string[]>();
    for (const [link, owner] of this.links) byOwner.set(owner ?? "", [...(byOwner.get(owner ?? "") ?? []), link]);
    const chosen = [...byOwner]
      .sort(([a], [b]) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9) || (a < b ? -1 : a > b ? 1 : 0))
      .flatMap(([owner, links]) => links.sort().slice(0, 2).map((link) => [link, owner || undefined] as const))
      .slice(0, LINK_LIMIT);
    for (const [link, ownerLabel] of chosen) {
      const action = matcher(link);
      if (this.onlyActions && !this.onlyActions.has(action.key)) continue;
      const owner = this.accountFor(ownerLabel);
      for (const caller of this.callers()) {
        if (caller && owner && this.recordOwner(caller).label === owner.label) continue;
        const target = !owner ? "seen" : caller && caller.role === owner.role ? "other" : `other:${owner.role}`;
        await this.attempt(action, caller, target, owner?.label, { method: "GET", path: link }, undefined, { pass: "file_link" });
      }
    }
  }

  // ---------- extra fields ----------

  /** Fields to add to a body, with values that would raise a role or move a record if they stuck. */
  private extraFields(action: FoundAction, caller: Session, body: Record<string, unknown>): Record<string, unknown> {
    const schemaProps = action.bodySchema?.properties ?? {};
    const names = new Set([
      ...BUILT_IN_FIELDS,
      ...this.config.extra_fields,
      ...Object.keys(schemaProps).filter((k) => PRIVILEGED.test(k)),
    ]);
    const mine = this.recordOwner(caller);
    const other = this.targetsFor(caller).find((t) => t.target === "other")?.owner;
    const otherOrg = this.accounts.find((a) => a.tenant === 2 && a.orgId !== undefined)?.orgId ?? other?.orgId;
    const out: Record<string, unknown> = {};
    for (const name of names) {
      if (name in body) continue;
      const prop = schemaProps[name];
      const options = prop?.enum ?? prop?.anyOf?.flatMap((s) => s.enum ?? []) ?? [];
      const types = [prop?.type, ...(prop?.anyOf ?? []).map((s) => s.type)].flat().filter(Boolean);
      let value: unknown;
      if (/role/i.test(name)) value = options.length ? (options.includes(this.topRole()) ? this.topRole() : options.at(-1)) : this.topRole();
      else if (options.length) value = options.at(-1);
      else if (/^is_|verified|admin|active|approved/i.test(name) || types.includes("boolean")) value = true;
      else if (/org|team|tenant/i.test(name)) value = otherOrg;
      else if (ID_LIKE.test(name)) value = other ? (this.valueFor(other, name) ?? other.userId) : undefined;
      else if (/plan|tier/i.test(name)) value = "pro";
      else if (/credit|balance|quota|limit/i.test(name) || types.includes("integer") || types.includes("number")) value = 999999;
      else value = this.topRole();
      if (value !== undefined && !(mine.userId !== undefined && value === mine.userId)) out[name] = value;
    }
    return out;
  }

  /** The caller's own account as the app describes it, from a plain read like GET /api/me. */
  protected async readAccount(caller: Session): Promise<Record<string, unknown> | undefined> {
    const reads = this.actions.filter((a) => a.kind === "plain" && a.method === "GET" && !a.requiredQuery?.length && !a.path.includes("?"));
    for (const action of reads) {
      const answer = await this.send(caller, "GET", action.path);
      const json = answer?.json;
      if (!answer || answer.status > 299 || !isObject(json)) continue;
      const mineId = this.recordOwner(caller).userId;
      if ((caller.email && json.email === caller.email) || (mineId !== undefined && String(json.id) === String(mineId))) return json;
    }
    return undefined;
  }

  /** Which sent fields now read back with the value sent, when they didn't before. */
  private stuckFields(sent: Record<string, unknown>, before: unknown, after: unknown): string[] {
    if (!isObject(after)) return [];
    const was = isObject(before) ? before : {};
    return Object.keys(sent).filter((k) => JSON.stringify(after[k]) === JSON.stringify(sent[k]) && JSON.stringify(was[k]) !== JSON.stringify(sent[k]));
  }

  /** Every create and edit again with extra fields; the record and the account are read back to see what stuck. */
  async extraFieldsPass(): Promise<void> {
    const signedIn = this.callers().filter((c): c is Session => c !== undefined);
    for (const action of this.actions.filter((a) => this.tryable(a))) {
      // An edit with no known body can still be a PATCH of just the extra fields; a PUT needs a whole body.
      if ((action.needsBody && action.method !== "PATCH") || action.method === "GET" || action.method === "DELETE") continue;
      if (action.kind === "record" && this.isDestructive(action)) continue;
      if (action.kind === "plain" && !this.mayWritePlain(action)) continue;
      if (action.kind === "unmatched") continue;
      if (action.kind === "plain" && endsOwnAccount(action.method, action.path)) continue;
      for (const caller of signedIn) {
        const entry = await this.extraFieldsTry(action, caller);
        // A field that stuck on a record is tried once more on a fresh record. On the
        // account itself it can't be: the first try already changed the account.
        if (entry && action.kind === "record" && (entry.stuck ?? []).length > 0) {
          const before = this.tries.length;
          const again = await this.replays.get(entry)?.();
          this.tries.splice(before);
          if (again && (again.stuck ?? []).join() !== (entry.stuck ?? []).join()) entry.flaky = true;
        }
      }
    }
  }

  private async extraFieldsTry(action: FoundAction, caller: Session): Promise<Try | undefined> {
    const mine = this.recordOwner(caller);
    const res = action.resource ? this.config.resources[action.resource] : undefined;
    const accountBefore = await this.readAccount(caller);
    let entry: Try | undefined;
    let sent: Record<string, unknown> = {};
    let recordAfter: unknown;
    let recordBefore: unknown;

    if (action.kind === "record") {
      const rec = this.mainRecord(action.resource!, mine.label);
      if (!rec || (action.body !== undefined && !isObject(action.body))) return undefined;
      const base = (action.body === undefined ? {} : fillValue(action.body, { marker: this.writeMarker(mine.label) })) as Record<string, unknown>;
      sent = this.extraFields(action, caller, base);
      if (Object.keys(sent).length === 0) return undefined;
      const copy = await this.createRecord(rec.resource, this.sessions.get(mine.label)!, true);
      if (!copy) return undefined;
      recordBefore = (await this.readRecord(copy))?.json;
      entry = await this.tryOnRecord(action, caller, "own", mine, copy, false, undefined, { pass: "extra_fields", body: { ...base, ...sent } });
      recordAfter = await this.readMovedRecord(copy, sent);
    } else {
      const base = (res ? fillValue(res.body, { marker: this.markerFor(mine.label) }) : this.bodyFor(action, this.markerFor(mine.label))) ?? {};
      if (!isObject(base)) return undefined;
      if (res?.parent) return undefined;
      sent = this.extraFields(action, caller, base);
      if (Object.keys(sent).length === 0) return undefined;
      const marker = this.markerFor(mine.label);
      const { entry: made, created } = await this.attempt(
        action,
        caller,
        "none",
        undefined,
        { method: action.method, path: this.withQuery(action, action.path, marker), body: { ...base, ...sent } },
        undefined,
        { pass: "extra_fields" },
      );
      entry = made;
      if (created) recordAfter = await this.readMovedRecord(created, sent);
    }
    if (!entry) return undefined;
    const accountAfter = await this.readAccount(caller);
    const onAccount = this.stuckFields(sent, accountBefore, accountAfter);
    const stuck = new Set([...this.stuckFields(sent, recordBefore, recordAfter), ...onAccount]);
    entry.stuck = [...stuck].sort();
    if (this.keepAnswers) entry.shows = Object.keys(sent).filter((k) => [recordAfter, accountAfter].some((r) => isObject(r) && k in r));
    // Put the account back the same way, so later tries (other roles, keys made from this
    // account) start from the account as it was, as they would in a run of their own.
    if (onAccount.length && isObject(accountBefore) && action.kind !== "record" && entry.request.method !== "POST") {
      const undo = Object.fromEntries(onAccount.filter((k) => k in accountBefore).map((k) => [k, accountBefore[k]]));
      if (Object.keys(undo).length) {
        const body = entry.request.method === "PATCH" ? undo : { ...(isObject(entry.request.body) ? entry.request.body : {}), ...undo };
        await this.send(caller, entry.request.method, entry.request.path, body);
      }
    }
    // Sent again, the whole check runs again, with its own fresh record.
    this.replays.set(entry, () => this.extraFieldsTry(action, caller));
    return entry;
  }

  /** Read a record back as its owner; if it moved away, as the account whose id was sent as its new owner. */
  private async readMovedRecord(rec: RecordRef, sent: Record<string, unknown>): Promise<unknown> {
    const asOwner = await this.readRecord(rec);
    if (asOwner && asOwner.status < 300) return asOwner.json;
    for (const [k, v] of Object.entries(sent)) {
      if (!ID_LIKE.test(k)) continue;
      const newOwner = this.accounts.find((a) => !a.keyOf && a.userId !== undefined && String(a.userId) === String(v));
      if (!newOwner) continue;
      const seen = await this.readRecord(rec, this.sessions.get(newOwner.label));
      if (seen && seen.status < 300) return seen.json;
    }
    return undefined;
  }
}

