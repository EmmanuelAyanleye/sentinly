// The answer checks that need a request of their own, then the repeat that
// tells a real hole from a flaky one (build spec, "How a run works").
import { randomBytes, randomUUID } from "node:crypto";
import type { FoundAction } from "../actions/collect.js";
import { readField } from "../auth/template.js";
import { SAME_AS_NONE } from "./answers.js";
import { FullRun } from "./passes.js";
import { compareRecord, isObject, unwrap, type Try } from "./results.js";
import { looksLikeHole } from "./suspect.js";

/** Sent as the Origin of a cross-site request. A reserved name, so it's never a real site. */
export const PROBE_ORIGIN = "https://sentinly-cors-check.invalid";
/** Changing one of these could lock the test account out. */
const SIGNS_IN = /mail|pass|login|phone|user_?name|token|secret/i;
const TOTAL_FIELDS = ["total", "count", "total_count", "totalCount"];

function splitQuery(path: string): [string, string] {
  const q = path.indexOf("?");
  return q === -1 ? [path, ""] : [path.slice(0, q), path.slice(q)];
}

/** Replace the record id where it stands as a whole segment of the path. */
function replaceId(path: string, id: string | number, by: string): string {
  const [bare, query] = splitQuery(path);
  const segs = bare.split("/");
  const at = segs.lastIndexOf(encodeURIComponent(String(id)));
  if (at === -1) return path;
  segs[at] = by;
  return segs.join("/") + query;
}

/** What was put in for the last {placeholder} of an action's path. */
function lastIdIn(action: string, path: string): string | undefined {
  const template = splitQuery(action)[0].split("/");
  const segs = splitQuery(path)[0].split("/");
  const at = template.map((s) => /^\{[^}]+\}$/.test(s)).lastIndexOf(true);
  return at === -1 || segs.length !== template.length ? undefined : decodeURIComponent(segs[at]!);
}

/** An id no record has, written the way this one is: an app may refuse one of another kind before it looks. */
export function madeUpId(id: string | number): string {
  const text = String(id);
  if (/^\d+$/.test(text)) return "999999999";
  if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text)) return randomUUID();
  const letters = /^[0-9a-f]+$/i.test(text) ? "abcdef" : "abcdefghijklmnopqrstuvwxyz";
  const random = randomBytes(text.length);
  return [...text].map((c, i) => (/\d/.test(c) ? String(random[i]! % 10) : /[a-z]/.test(c) ? letters[random[i]! % letters.length]! : /[A-Z]/.test(c) ? letters[random[i]! % letters.length]!.toUpperCase() : c)).join("");
}

export class CheckedRun extends FullRun {
  private byKey(): Map<string, FoundAction> {
    return new Map(this.actions.map((a) => [a.key, a]));
  }

  private mainTries(pred: (t: Try) => boolean): Try[] {
    return this.tries.filter((t) => t.pass === "main" && pred(t));
  }

  /** CORS: each read sent again from another website. Any origin let in with the user's credentials is a hole. */
  /** In a run of only some roles: the tries (action, role, target) the lock's CORS note is on. */
  corsMarked?: Set<string>;

  async corsCheck(): Promise<void> {
    // Once per action, on the first read that got through. A run of only some roles (--role)
    // can't tell which try a full run would probe, so it probes the tries the lock marked.
    const done = new Set<string>();
    for (const t of this.mainTries((x) => x.result === "allowed" && x.request.method === "GET" && x.caller !== "signed out")) {
      if (this.corsMarked) {
        if (!this.corsMarked.has(`${t.action}\n${t.role}\n${t.target}`) || done.has(`${t.action}\n${t.role}\n${t.target}`)) continue;
        done.add(`${t.action}\n${t.role}\n${t.target}`);
      } else {
        if (done.has(t.action)) continue;
        done.add(t.action);
      }
      const caller = this.sessions.get(t.caller);
      const answer = await this.send(caller, "GET", t.request.path, undefined, { Origin: PROBE_ORIGIN });
      if (!answer) continue;
      const allowed = answer.headers.get("access-control-allow-origin");
      const withCredentials = answer.headers.get("access-control-allow-credentials") === "true";
      if ((allowed === PROBE_ORIGIN || allowed === "*") && withCredentials) this.addNote(t, "cors_any_origin");
    }
  }

  /** Telling who exists: another account's real record should answer like a made-up one. */
  async existsCheck(): Promise<void> {
    const byKey = this.byKey();
    for (const t of this.mainTries((x) => /^other(:|$)/.test(x.target) && x.result === "denied" && x.request.method === "GET")) {
      const action = byKey.get(t.action);
      if (!action || action.kind !== "record" || !t.targetOwner) continue;
      const rec = this.mainRecord(action.resource!, t.targetOwner);
      if (!rec) continue;
      const path = replaceId(t.request.path, rec.id, madeUpId(rec.id));
      if (path === t.request.path) continue;
      const answer = await this.send(this.sessions.get(t.caller), "GET", path);
      if (answer && answer.status !== t.status) this.addNote(t, "exists_differs");
    }
  }

  /**
   * A read that answered yes to somebody else, with nothing in it: like an empty list, because the app only
   * looked among the caller's own. When a record that doesn't exist gets the very same answer, nobody got
   * through. And when its owner gets that answer too, there was nothing in it yet for anyone to see.
   */
  async nothingShownCheck(): Promise<void> {
    const byKey = this.byKey();
    const reads = this.tries.filter((t) => (t.pass === "main" || t.pass.startsWith("variant:")) && t.request.method === "GET" && t.result === "allowed" && !t.leaks.length && /^(other|mixed)/.test(t.target));
    for (const t of reads) {
      const action = byKey.get(t.action);
      if (!action || !t.targetOwner) continue;
      const id = action.kind === "record" ? this.mainRecord(action.resource!, t.targetOwner)?.id : action.kind === "unmatched" ? lastIdIn(action.path, t.request.path) : undefined;
      if (id === undefined) continue;
      const madeUp = madeUpId(id);
      const path = replaceId(t.request.path, id, madeUp);
      if (path === t.request.path) continue;
      const caller = this.sessions.get(t.caller);
      const ask = async (who: typeof caller, at: string) => {
        const a = await this.send(who, "GET", at);
        // An answer may name the id it was asked for.
        return a && `${a.status} ${a.text.replaceAll(madeUp, String(id))}`;
      };
      // One that's refused by now got through once: that's for the repeat to tell.
      const [real, nobodys] = [await ask(caller, t.request.path), await ask(caller, path)];
      if (!real?.startsWith(`${t.status} `) || real !== nobodys) continue;
      const owners = await ask(this.sessions.get(t.targetOwner!), t.request.path);
      if (owners === nobodys) {
        t.result = "unclear";
        t.noEffect = true;
      } else if (owners?.startsWith("2")) {
        t.result = "denied";
        t.reason = SAME_AS_NONE;
      }
    }
  }

  /**
   * Does editing one's own account or settings do anything? A 200 doesn't say. A new value for the text in the
   * edit, read back, and then the old one again. No finding by itself: it's for telling later that it stopped.
   */
  async ownEditsCheck(): Promise<void> {
    const byKey = this.byKey();
    for (const t of this.mainTries((x) => ["PUT", "PATCH"].includes(x.request.method) && x.target === "none" && x.result === "allowed" && x.role !== "anonymous")) {
      const [action, caller, body] = [byKey.get(t.action), this.sessions.get(t.caller), t.request.body];
      if (action?.kind !== "plain" || !caller || !isObject(body)) continue;
      const same = this.actions.find((a) => a.kind === "plain" && a.method === "GET" && a.path === action.path);
      const read = async () => {
        const answer = same && (await this.send(caller, "GET", t.request.path));
        const own = answer && answer.status < 300 ? unwrap(answer.json) : await this.readAccount(caller);
        return isObject(own) ? own : undefined;
      };
      const mark = this.markerFor(this.recordOwner(caller).label);
      const before = await read();
      const texts = Object.keys(body).filter((k) => typeof body[k] === "string" && body[k].includes(mark) && typeof before?.[k] === "string" && !SIGNS_IN.test(k));
      if (!before || !texts.length) continue;
      const withTexts = (value: (k: string) => unknown) => ({ ...body, ...Object.fromEntries(texts.map((k) => [k, value(k)])) });
      const other = this.writeMarker(this.recordOwner(caller).label);
      const answer = await this.send(caller, t.request.method, t.request.path, withTexts(() => other));
      if (!answer || answer.status > 299) continue;
      const after = await read();
      if (after) t.readBack = compareRecord({ status: 200, json: before }, { status: 200, json: after }, Object.fromEntries(texts.map((k) => [k, other])));
      if (t.readBack === "changed") await this.send(caller, t.request.method, t.request.path, withTexts((k) => before[k]));
    }
  }

  /** Totals that count other accounts: does a caller's total go up when someone else adds a record? */
  async countsCheck(): Promise<void> {
    const mayCross = new Set(this.config.can_access_others ?? []);
    for (const action of this.actions.filter((a) => this.tryable(a))) {
      if (action.kind !== "plain" || action.method !== "GET") continue;
      // The resource this list shows, by its create path.
      const resource = Object.entries(this.config.resources).find(([, r]) => {
        const create = r.create.slice(r.create.indexOf(" ") + 1);
        return splitQuery(action.path)[0] === create;
      })?.[0];
      if (!resource || this.config.resources[resource]?.parent) continue;
      for (const t of this.mainTries((x) => x.action === action.key && x.result === "allowed" && x.caller !== "signed out" && !mayCross.has(x.role))) {
        const caller = this.sessions.get(t.caller);
        const other = caller ? this.targetsFor(caller).find((x) => x.target === "other")?.owner : undefined;
        if (!caller || !other) continue;
        const total = async () => {
          const answer = await this.send(caller, "GET", t.request.path);
          for (const f of TOTAL_FIELDS) {
            const v = readField(answer?.json, f);
            if (typeof v === "number") return v;
          }
          return undefined;
        };
        const before = await total();
        if (before === undefined) continue;
        await this.createRecord(resource, this.sessions.get(other.label)!, true);
        const after = await total();
        if (after !== undefined && after > before) this.addNote(t, "counts_others");
      }
    }
  }

  /** Guessable ids: records made one after another got ids that count up. */
  guessableCheck(): void {
    for (const resource of Object.keys(this.config.resources)) {
      const ids = this.records.filter((r) => r.resource === resource && !r.copy).map((r) => Number(r.id));
      if (ids.length < 2 || ids.some((n) => !Number.isInteger(n))) continue;
      const span = Math.max(...ids) - Math.min(...ids);
      if (span > ids.length * 3) continue;
      for (const t of this.mainTries((x) => this.actions.some((a) => a.key === x.action && a.kind === "create" && a.resource === resource))) {
        this.addNote(t, "guessable_ids");
      }
    }
  }

  /** Every try that looks like a hole runs once more. One that doesn't happen again is flaky. */
  async repeatPass(): Promise<void> {
    const byKey = this.byKey();
    await this.repeatTries(this.tries.filter((t) => t.pass !== "extra_fields" && looksLikeHole(t, this.config, byKey.get(t.action))));
  }

  /**
   * After the actions that close the caller's own account, tried last of all: signed out's
   * likely holes run once more at once (no account is needed for them). A signed-in one can't
   * be repeated, since its account may be gone: it says so.
   */
  async repeatClosing(tried: Try[]): Promise<void> {
    const byKey = this.byKey();
    const suspects = tried.filter((t) => looksLikeHole(t, this.config, byKey.get(t.action)));
    await this.repeatTries(suspects.filter((t) => t.role === "anonymous"));
    for (const t of suspects.filter((x) => x.role !== "anonymous")) this.addNote(t, "not_repeated");
  }

  private async repeatTries(suspects: Try[]): Promise<void> {
    for (const t of suspects) {
      const replay = this.replays.get(t);
      if (!replay) continue;
      const before = this.tries.length;
      const again = await replay();
      // The second try is only for comparing: it isn't kept.
      this.tries.splice(before);
      // Only a real second answer can show the hole didn't happen again. One that was
      // skipped (still 429), timed out or couldn't be judged says nothing: the try stays.
      const answered = again !== undefined && !["error", "skipped", "unclear", "other"].includes(again.result);
      if (!answered) {
        // No answer, and what it did seen only once: that isn't enough to say it got through.
        if (t.status === undefined) t.result = "error";
        this.addNote(t, "not_repeated");
        continue;
      }
      const same =
        again.result === t.result &&
        again.leaks.length > 0 === t.leaks.length > 0 &&
        (again.stuck ?? []).join() === (t.stuck ?? []).join();
      if (!same) t.flaky = true;
    }
  }
}
