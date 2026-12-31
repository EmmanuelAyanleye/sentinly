// Which record did this come from? Field by field, for telling later whether somebody still gets the same
// one. "Something of theirs" isn't enough for that: their profile and their other records are theirs too.
import { createHash } from "node:crypto";
import { namesIn } from "./owned.js";
import { AN_ID, askedIn, isObject } from "./results.js";

/** One field of an answer. Never its value. */
export interface Got {
  /** Where its value comes from, when only one thing has it there: IT, ACCOUNT, or a kind of record. */
  of?: string;
  /** It's what Sentinly saved in that field. */
  sent?: true;
  /** An id, or what the address already says. */
  id?: true;
  /** It's what the address says: for an id, that this is the record that was asked for. */
  asked?: true;
  /** What the app said of that field when it made this very record, or what Sentinly saved there. */
  kept?: true;
  /** And nothing else of theirs has the same there, so it tells which one this is. */
  tells?: true;
  /** For an id: the kinds of thing of theirs that have it. */
  ref?: string[];
  /** Stands for the value, to see that it's the same again. Not for one in a list. */
  print?: string;
  /** A time, a date or how long ago: another one tomorrow. */
  when?: true;
}
/** By where it is in the answer: "data.customer", or "items[].title". */
export type GotFields = Record<string, Got>;

/** The record that was asked for. */
export const IT = "this record";
export const ACCOUNT = "their account";
/** One record's own mark. Unlike the account's, no other record has it. */
const OWN_MARK = /sn-mark-[\w-]+?-w\d+(?!\d)/g;
/** Fields looked at in one answer, at most. */
const MOST = 400;

const flat = (field: string): string => field.toLowerCase().replace(/[_-]/g, "");
/** 12, "12" and "12.00" are the same amount. */
const same = (v: unknown): string => (/^-?\d{1,15}(\.\d+)?$/.test(String(v)) ? String(Number(v)) : String(v));
/** Too common to say where it's from. */
const isPlain = (v: unknown): boolean => typeof v === "boolean" || (typeof v === "number" ? Math.abs(v) < 100 : String(v).length < 3 || /^-?\d{1,2}(\.0+)?$/.test(String(v)));

const TIMED = /(^|_)(date|day|month|year|week|time|age|ago|expires?|due|today|now|timestamp|(cre|upd)ated)(_|$)|_(at|on|in)$/;
/** Does this change with the clock? By the field's name, or by what's in it. */
const isTimed = (field: string, v: unknown): boolean =>
  TIMED.test(field.replace(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase()) || (typeof v === "number" ? v > 1e9 && v < 1e13 : /\d{4}-\d\d-\d\d|\b\d{1,2}:\d\d\b|\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b|\b\d{1,2},? (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d|\bago\b|\btoday\b|\bjust now\b/i.test(String(v)));

/** Did this only move along with the clock: another time before, and now one that's about now? `was` and `is` are JSON. */
export function movedToNow(field: string, was: string | undefined, is: string | undefined): boolean {
  if (was === undefined || is === undefined || was === "null") return false;
  const [then, now] = [JSON.parse(was), JSON.parse(is)] as unknown[];
  const name = field.split(".").at(-1)!.replace(/\[\]/g, "");
  if ([then, now].some((v) => !["string", "number"].includes(typeof v) || !isTimed(name, v))) return false;
  const at = typeof now === "number" ? (now < 1e11 ? now * 1000 : now) : Date.parse(now as string);
  // Without a time zone it can be most of a day off, and "just now" can't be read as a time at all.
  return typeof now === "string" && Number.isNaN(at) ? true : Math.abs(at - Date.now()) < 26 * 3_600_000;
}

/** Every value that isn't empty, with its field and where it is. `only` picks the items of a list to look at. */
function leaves(json: unknown, only: (items: unknown[]) => unknown[] = (all) => all): Array<{ at: string; field: string; value: unknown; listed: boolean }> {
  const out: Array<{ at: string; field: string; value: unknown; listed: boolean }> = [];
  const walk = (v: unknown, at: string, field: string, listed: boolean): void => {
    if (out.length >= MOST || v === null || v === undefined || v === "") return;
    if (Array.isArray(v)) return only(v).forEach((x) => walk(x, `${at}[]`, field, true));
    if (!isObject(v)) return void out.push({ at, field, value: v, listed });
    const name = namesIn(v);
    for (const [k, x] of Object.entries(v)) walk(x, at ? `${at}.${name(k)}` : name(k), k, listed);
  };
  walk(json, "", "", false);
  return out;
}

/** What each account has in the app: its records, and the account itself. */
export class Things {
  /** Account, field and value → what has it there, like "invoices/7". */
  private readonly has = new Map<string, Set<string>>();
  private readonly sent = new Set<string>();
  private readonly marks = new Map<string, string>();
  /** Account and id → the kinds of thing of theirs with that id. */
  private readonly ids = new Map<string, Set<string>>();

  /** `thing` of this account has these values. */
  note(owner: string, thing: string, json: unknown, sent = false): void {
    const named = (id: string, kind: string) => this.ids.set(`${owner}\n${id}`, (this.ids.get(`${owner}\n${id}`) ?? new Set()).add(kind));
    if (thing.includes("/")) named(thing.slice(thing.indexOf("/") + 1), thing.replace(/\/.*$/s, ""));
    for (const { field, value, listed } of leaves(json)) {
      // An account's own lists hold its other things.
      if (listed && thing === ACCOUNT) continue;
      if (thing === ACCOUNT && /^(_?id|uuid|user_?id)$/i.test(field)) named(String(value), ACCOUNT);
      const key = `${owner}\n${flat(field)}\n${same(value)}`;
      this.has.set(key, (this.has.get(key) ?? new Set()).add(thing));
      if (!sent) continue;
      this.sent.add(key);
      for (const mark of String(value).match(OWN_MARK) ?? []) this.marks.set(mark, thing);
    }
  }

  /** What an answer gave this account. `it` is the record that was asked for, and `marks` are what only this account's data has. */
  in(answer: { text: string; json?: unknown }, path: string, owner: string, it: string | undefined, marks: string[] = []): GotFields {
    const asked = askedIn(path);
    const kind = (thing: string): string => (thing === it ? IT : thing.replace(/\/.*$/s, ""));
    const markIn = (v: unknown): string | undefined => {
      const things = new Set((String(v).match(OWN_MARK) ?? []).filter((m) => !asked.has(m)).flatMap((m) => this.marks.get(m) ?? []));
      return things.size === 1 ? kind([...things][0]!) : it && things.has(it) ? IT : undefined;
    };
    if (answer.json === undefined) {
      if (!answer.text.trim()) return {};
      const of = markIn(answer.text);
      return { page: { ...(of ? { of } : {}), print: print(answer.text) } };
    }
    // Somebody else's items don't say what this account gets.
    const own = (items: unknown[]) => {
      const theirs = items.filter((x) => marks.some((m) => m.length >= 6 && JSON.stringify(x)?.includes(m)));
      return theirs.length ? theirs : items;
    };
    const got: GotFields = {};
    for (const { at, field, value, listed } of leaves(answer.json, own)) {
      const key = `${owner}\n${flat(field)}\n${same(value)}`;
      const things = [...(this.has.get(key) ?? [])];
      const kinds = new Set(things.map((t) => t.replace(/\/.*$/s, "")));
      // Record 1 can have a count of 1, and that's not its id.
      const [inPath, sent] = [asked.has(String(value)), this.sent.has(key)];
      const id = AN_ID.test(field) || (inPath && !sent);
      const from = markIn(value) ?? (id || inPath || isPlain(value) || kinds.size !== 1 ? undefined : things.includes(it ?? "") ? IT : [...kinds][0]);
      // Several items of a list make one field, and the record itself being among them says the most.
      const of = got[at || "value"]?.of === IT ? IT : from;
      const ref = AN_ID.test(field) ? [...(this.ids.get(`${owner}\n${String(value)}`) ?? [])].sort() : [];
      got[at || "value"] = {
        ...(id ? { id: true as const } : { ...(of ? { of } : {}), ...(sent ? { sent: true as const } : {}) }),
        // One of several says nothing about the record they're in.
        ...(listed ? {} : {
          ...(inPath ? { asked: true as const } : {}),
          ...(it && things.includes(it) ? { kept: true as const, ...(!id && things.length === 1 ? { tells: true as const } : {}) } : {}),
          ...(ref.length ? { ref } : {}),
          print: print(same(value)),
          ...(isTimed(field, value) ? { when: true as const } : {}),
        }),
      };
    }
    return got;
  }
}

const print = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** What several tries of the same thing got. */
export function gotIn(all: Array<GotFields | undefined>): GotFields | undefined {
  const some = all.filter((g) => g !== undefined);
  return some.length ? Object.assign({}, ...some.reverse()) : undefined;
}
