// Whose is what came back? Secrets that an answer gives away, and which of its fields hold another
// account's data. Both need the whole run: what each request made is its caller's own.
import { createHash } from "node:crypto";
import type { HttpResponse } from "../http.js";
import type { Marked } from "./results.js";

export interface Secret {
  /** Its key in the answer, like tracking_token, or tokens.access for one inside something named like a secret. */
  field: string;
  value: string;
  /** A password, or its hash, is nobody's to see. A key is fine for whoever it was made for. */
  kind: "nobody" | "owner";
  /** Its key as the answer has it. Never written down: field is. */
  name: string;
  /** The objects it's in, the nearest first, each with the key it's under. */
  around: Holder[];
}

export interface Holder {
  /** "" for the answer itself and for the items of a list in it. */
  under: string;
  object: Record<string, unknown>;
  /** One of several in a list. */
  listed?: true;
}

const PASSWORD = /passw(or)?d|passphrase|pwd/i;
const PASSWORD_HASH = /^(\$(2[abxy]?|argon2\w*|scrypt|pbkdf2[\w-]*|[156])\$|pbkdf2_\w+\$|argon2\$|bcrypt\$)/;
const KEY = /hash|secret|token|api_?key|private_?key/i;
/** One to type in from an email or a phone. They're short, and as good as a password while they last. */
const ONE_TIME = /(reset|verif\w*|activation|login|sign_?in|magic|one_?time|mfa|2fa|two_?factor|recovery|backup|security)_?(link_?)?(tokens?|codes?|pins?|secrets?|keys?)$|confirm\w*_?tokens?$|^t?otps?$|_t?otp$|(tokens?|codes?)_?(reset|verif\w*)$/i;
/** token_type, tokens_used, token_expires_at: about one, not one. */
const ABOUT = /^(has|is|needs|no)_|(type|kind|name|count|used|left|limit|total|symbol|ttl|expir\w*|_at|At|_in|_?ids?|Id)$/;
/** What stands next to a key inside something named like one: api_key: { value, label, scope }. */
const BESIDE = /^(id|label|title|note|description|email|user\w*|owner|by|scopes?|roles?|status|state|active|enabled|device|platform|browser|os|ip|location|provider|issuer|audience|algo\w*|rounds|iterations|cost|version|created|updated|changed|issued|rotated|last_?(4|four|used|changed|seen)|prefix|strength|policy|rules?|min\w*|max\w*|url)$|(created|updated|changed|issued|rotated)/i;

/**
 * Is this field a password, its hash or its salt, going by the names in the answer? "hash" by itself can be a file's
 * or a payment's, so it only counts right beside a person's sign-in.
 */
export function isNobodys(field: string, all: string[]): boolean {
  const cut = field.lastIndexOf(".") + 1;
  const [where, name] = [field.slice(0, cut), field.slice(cut)];
  if (ABOUT.test(name)) return false;
  if (PASSWORD.test(name) || /(^|_)salt$|Salt$/.test(name)) return true;
  return name.toLowerCase() === "hash" && all.some((f) => f.startsWith(where) && /^(salt|passw(or)?d\w*|e-?mail|user_?name|login)$/i.test(f.slice(cut)));
}

/**
 * Private-looking values anywhere in a JSON answer. A null, a yes or no, or a word too short to be a
 * key isn't one. Inside something named like a secret, every value is: tokens: { access, refresh }.
 */
export function secretsIn(json: unknown, around: Holder[] = [], under = "", inside = "", listed = false): Secret[] {
  if (around.length > 6 || json === null || typeof json !== "object") return [];
  if (Array.isArray(json)) return json.flatMap((x) => secretsIn(x, around, under, inside, true));
  const here: Holder[] = [{ under, object: json as Record<string, unknown>, ...(listed ? { listed: true as const } : {}) }, ...around];
  const nameOf = namesIn(here[0]!.object, Boolean(inside));
  return Object.entries(json).flatMap(([field, v]): Secret[] => {
    if (v !== null && typeof v === "object") {
      const within = inside ? `${inside}.${nameOf(field)}` : isSecret(field) ? nameOf(field) : "";
      // tokens: ["…", "…"]
      if (Array.isArray(v)) return v.flatMap((x) => (typeof x === "string" ? of(field, x) : secretsIn(x, here, field, within, true)));
      return secretsIn(v, here, field, within);
    }
    return typeof v === "string" || typeof v === "number" ? of(field, String(v)) : [];
  });
  function isSecret(field: string): boolean {
    return !ABOUT.test(field) && (PASSWORD.test(field) || ONE_TIME.test(field) || KEY.test(field));
  }
  function of(field: string, value: string): Secret[] {
    if (!value || ABOUT.test(field)) return [];
    const named = isSecret(field);
    // Its own name says what it is. Without one, what it's inside does.
    const as = named ? field : inside && !BESIDE.test(field) ? inside : "";
    const secret = (kind: Secret["kind"]) => [{ field: inside ? `${inside}.${nameOf(field)}` : nameOf(field), value, kind, around: here, name: field }];
    if (PASSWORD.test(as) || PASSWORD_HASH.test(value)) return secret("nobody");
    return as && value.length >= (ONE_TIME.test(as) ? 4 : 8) ? secret("owner") : [];
  }
}

// ---------- keys of an answer that are data ----------

/** Things people count and measure: last_30, page_2, address_1. */
const COUNTED = /^(last|next|past|top|first|size|page|line|address|street|phone|level|step|weeks?|months?|days?|years?|q|h|w|x|p|percentile|option|part|col|row|tier|v)$/i;

/**
 * How often one letter follows another in English words and in field names. A row for each letter, and
 * one for the start of a word; in it a digit for each letter that comes next. 6 is as often as chance,
 * and each step up or down is twice or half as often.
 */
const FOLLOWS = `
  26763462524868262878544443 85338242752822722753722252 82528228627722822647622252
  72259243822634722653733252 64775542422668454887444642 72227722922722822746722252
  72229266822757722765722262 82229222822554822646623272 64766562224768752677352326
  72229222622222722292822222 74229424822646532474524252 83359332823732842255652272
  86229222822364872252622252 73778573725545742478553242 45663452534778672866756422
  82238227722723862867622242 22222222322422222422922222 84659353824465842667543262
  62628327725564763388624352 72529227822432732765623262 66556452622878362887222222
  82229222822222622222422222 93248327823537832763223232 72727324822332692239422272
  64666453522777682677225324 72229222622522822222322266 76766656734666673677655222
`.trim().split(/\s+/);

/**
 * Does this read like a name somebody chose, more than like letters and digits drawn at random? Over
 * 0 it does. Words follow the letters above, get a capital now and then, and hardly ever have digits.
 */
function readsLike(part: string): number {
  const text = /[a-z]/.test(part) ? part : part.toLowerCase();
  let score = 0;
  let before: "digit" | "small" | "capital" | "" = "";
  let last = 26;
  for (const ch of text) {
    if (/\d/.test(ch)) {
      if (before !== "digit") score -= 3.5;
      [before, last] = ["digit", 26];
      continue;
    }
    const capital = /[A-Z]/.test(ch);
    if (capital) {
      if (before === "capital") score -= 1;
      else {
        if (before) score -= 1.8;
        last = 26;
      }
    } else if (before) score += before === "digit" ? -2.5 : 0.5;
    const letter = ch.toLowerCase().charCodeAt(0) - 97;
    score += Number(FOLLOWS[last]![letter]) - 6;
    [before, last] = [capital ? "capital" : "small", letter];
  }
  return score;
}

/** What keys start with, whatever comes after: sess_…, sk_live_…, cus_…, tok_…. */
const KEY_PREFIX = /^(?:sess|sk|pk|rk|cus|tok|acct|evt|whsec|seti|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[a-z]|sid|jwt)[_-]|^(?:s%3A|Bearer |AKIA|AIza|eyJ|ya29\.|SG\.)/;

/** Short for something, and spelled like nothing else: csrfToken, webhookUrl, i18nKey. */
const SHORT_FOR = /^(?:webhook|url|uri|http|https|html|xhtml|xml|json|jpg|jpeg|png|svg|gif|pdf|csv|tsv|xls|xlsx|css|sql|csrf|xsrf|jwt|sms|mfa|otp|i18n|l10n|a11y|k8s|ipv|sha|md|utf|isbn|gtin|dns|tls|ssl|cpu|gpu|kwh|px|xx)$/i;
const unshortened = (part: string) => {
  const words = part.replace(/^(i18n|l10n|a11y|k8s)(?=[A-Z]|$)/, "").split(/(?<=[a-z\d])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
  return words.length < 5 ? words.filter((w) => !SHORT_FOR.test(w)).join("") : part;
};

/** Was this drawn at random? Where a name is next to nothing to go by, `sure` asks for more. */
function atRandom(key: string, sure = 0): boolean {
  const parts = key.split(/[^A-Za-z\d]+/).map(unshortened).filter(Boolean);
  if (parts.some((p) => p.length >= 8 && readsLike(p) < sure)) return true;
  // Six or seven, like kjo6580: only when they're nothing like a word.
  if (parts.some((p) => p.length >= 6 && p.length < 8 && readsLike(p) < sure - 6)) return true;
  return key.length >= 10 && parts.length > 0 && parts.reduce((sum, p) => sum + readsLike(p), 0) < sure;
}

/**
 * The name of a field as it may be written down. Some answers have ids, emails or session keys for
 * names, like { "sess_iowb7e01": { … } }: those are data, other ones every run, and sometimes secret.
 * What the name is next to says more than its spelling: see namesIn.
 */
export const safeKey = (key: string): string => written(key, 0);

function written(key: string, sure: number): string {
  if (/@/.test(key)) return "{email}";
  if (/sn-mark-/.test(key) || KEY_PREFIX.test(key)) return "{key}";
  // 17, 2026-12-22, +44 20 …, a UUID, a long hex number.
  if (/^\+?\d[\d\s:.,/TZ+-]*$/.test(key) || /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-/i.test(key)) return "{id}";
  if (/^(?=.*\d)[\da-f]{8,}$/i.test(key)) return "{key}";
  if (key.length > 48 && !/[\s_-]/.test(key)) return "{key}";
  if (atRandom(key, sure)) return "{key}";
  // user_17
  const numbered = /^(.*[A-Za-z])[_:#-]\d+$/.exec(key);
  return numbered && !COUNTED.test(numbered[1]!.split(/[^A-Za-z]+/).at(-1)!) ? "{id}" : key;
}

/** Words that name a part of an answer, so { owner: { … }, sender: { … } } keeps its names though both look the same. */
const PARTS = new Set(
  ("user owner sender recipient receiver buyer seller author editor creator assignee customer client manager reviewer approver driver courier host guest organizer member admin agent employer employee candidate applicant contact person profile account " +
    "from to by created updated deleted approved assigned billing shipping delivery pickup home work primary secondary main default source target origin destination previous next current before after old new first last parent child left right start end min max total " +
    "address details info data meta settings job company organization team project product order item category event post comment message booking task ticket invoice payment plan subscription room venue location city country store shop restaurant course lesson document file image cover avatar").split(" "),
);
const isPart = (key: string) => wordsOf(key).every((w) => PARTS.has(w) || PARTS.has(single(w)));
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** How much of what's in these is the same: all of their fields, most of them, or not much. */
function likeness(all: Array<Record<string, unknown>>): "same" | "close" | "different" {
  const shapes = all.map((o) => new Set(Object.keys(o).map((k) => safeKey(k))));
  const union = new Set(shapes.flatMap((x) => [...x]));
  const shared = [...union].filter((k) => shapes.every((x) => x.has(k))).length;
  return shared === union.size ? "same" : shared * 2 >= union.size ? "close" : "different";
}
/** A list by id or by key: everything in it has the same fields, or most of them when some are left out while empty. */
function isListed(object: Record<string, unknown>): boolean {
  const names = Object.keys(object);
  const like = likeness(Object.values(object) as Array<Record<string, unknown>>);
  return like === "same" ? !names.every(isPart) : like === "close" && !names.some(isPart);
}

/**
 * The names in one object, as they may be written down. When everything in it is an object of the same
 * shape, it's a list by id or by key, and its names are data, however much they look like words. One
 * object by itself, or something in a list of keys, has to look like a name to be taken for one.
 */
export function namesIn(object: Record<string, unknown>, among = false): (key: string) => string {
  const values = Object.values(object);
  const all = values.length > 0 && values.every(isObject);
  if (all && values.length > 1 && isListed(object)) {
    const kinds = new Set(Object.keys(object).map((k) => safeKey(k)));
    // All numbers, or all emails, say so.
    const [kind] = kinds;
    return () => (kinds.size === 1 && /^\{\w+\}$/.test(kind!) ? kind! : "{key}");
  }
  return (key) => written(key, (all || among) && !isPart(key) ? 3 : 0);
}

/** One field of an answer with another account's data in it. */
export interface TheirField {
  /** The account, like "customer 2". */
  of: string;
  /** Where: "employer.email", "X-Note header", or "" for somewhere in the text. */
  field: string;
  /** Stands for the value, to see it again elsewhere. Never the value itself. */
  value: string;
  /** The value is that account's alone, like its email, and not the marker Sentinly writes in every text field. */
  unique?: true;
}

/** Every write marks its text with its own number, so an edited record has the same value as before. */
const stamp = (v: string) => createHash("sha256").update(v.replace(/(sn-mark-[\w-]+?)-w\d+/g, "$1")).digest("hex").slice(0, 12);

/** Which fields hold data of other accounts: the same accounts findLeaks finds, field by field. */
export function theirFields(answer: HttpResponse, accounts: Marked[], exclude: Set<string>): TheirField[] {
  const others = accounts.filter((a) => !exclude.has(a.label)).map((a) => ({ label: a.label, marks: a.marks.filter((m) => m.length >= 6) }));
  const found = new Map<string, TheirField>();
  const look = (text: string, field: string) => {
    for (const a of others) {
      const mark = a.marks.find((m) => text.includes(m));
      if (!mark) continue;
      const value = stamp(text);
      found.set(`${a.label}\n${field}\n${value}`, { of: a.label, field, value, ...(mark === text && !mark.startsWith("sn-mark-") ? { unique: true as const } : {}) });
    }
  };
  const walk = (v: unknown, path: string[], depth: number): void => {
    if (typeof v === "string") look(v, path.join("."));
    else if (depth > 12 || v === null || typeof v !== "object") return;
    else if (Array.isArray(v)) v.forEach((x) => walk(x, path, depth + 1));
    else {
      const nameOf = namesIn(v as Record<string, unknown>);
      for (const [k, x] of Object.entries(v)) walk(x, [...path, nameOf(k)], depth + 1);
    }
  };
  walk(answer.json, [], 0);
  const inJson = new Set([...found.values()].map((f) => f.of));
  answer.headers.forEach((value, name) => {
    let text = value;
    try {
      text = `${value}\n${decodeURIComponent(value)}`;
    } catch {
      // not percent-encoded
    }
    look(text, `${name} header`);
  });
  // Not a field: a page, an error text, a key.
  for (const a of others) if (!inJson.has(a.label) && a.marks.some((m) => answer.text.includes(m))) found.set(`${a.label}\n`, { of: a.label, field: "", value: "" });
  return [...found.values()].sort((a, b) => (a.of + a.field < b.of + b.field ? -1 : 1));
}

// ---------- the same field in two answers ----------

export const WRAPPER = /^(items?|data|results?|rows|list|records?|entries|page|response|payload|body)$/;
export const wordsOf = (s: string) => s.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
export const single = (w: string) => (/ies$/.test(w) ? `${w.slice(0, -3)}y` : /[^s]s$/.test(w) ? w.slice(0, -1) : w);

/** What an action answers with: a job for /jobs and /jobs/{id}, an application for /jobs/{id}/applications. */
function thingsOf(action: string): string[] {
  const segs = action.slice(action.indexOf(" ") + 1).split("?")[0]!.split("/").filter(Boolean);
  const names = segs.filter((s) => !s.startsWith("{"));
  const last = names.at(-1) ?? "";
  const at = segs.lastIndexOf(last);
  const before = at > 0 && segs[at - 1]!.startsWith("{") ? names.at(-2) : undefined;
  // /jobs/{id}/summary is still about the job.
  return [last, ...(before && !/s$/.test(last) ? [before] : [])].map((n) => wordsOf(n).map(single).join(" ")).filter(Boolean);
}

/**
 * Is this field, in this action's answer, the one another action shows? Every text field of a test
 * record holds the same marker, so the value alone says nothing: a private note isn't public because
 * a title is. The names have to match, with what they're about: job_title or job.title here, and the
 * title of a job there.
 */
export function sameField(here: { action: string; field: string }, there: { action: string; field: string }): boolean {
  const split = (f: string) => {
    const path = f.split(".");
    return { byKey: path.some((p) => /^\{\w+\}$/.test(p)), leaf: wordsOf(path.at(-1)!), holders: path.slice(0, -1).filter((p) => !WRAPPER.test(p)).map((p) => wordsOf(p).map(single).join(" ")) };
  };
  if (!here.field || !there.field || / header$/.test(here.field) || / header$/.test(there.field)) return false;
  const a = split(here.field);
  const b = split(there.field);
  // Listed by id or by key, there's no name for what each one is. Only an answer about the same thing has the same.
  if (a.byKey || b.byKey) return a.byKey && b.byKey && thingsOf(here.action)[0] === thingsOf(there.action)[0] && [...a.holders, ...a.leaf].join(" ") === [...b.holders, ...b.leaf].join(" ");
  const theirs = [...(b.holders.length ? [b.holders.at(-1)!] : thingsOf(there.action)).map((h) => `${h} ${b.leaf.join(" ")}`), ...(b.leaf.length > 1 ? [b.leaf.join(" ")] : [])];
  return thingsOf(here.action).some((thing) => theirs.some((t) => ` ${[thing, ...a.holders, ...a.leaf].join(" ")}`.endsWith(` ${t}`)));
}
