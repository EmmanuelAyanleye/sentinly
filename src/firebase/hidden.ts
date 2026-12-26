// Passwords, keys and tokens that somebody wrote into their rules or their code. The emulator needs
// the real rules, so it gets them. Nothing Sentinly writes or prints has such a value in it.
import { rememberSecret } from "../secrets.js";
import type { Allow, Expr, Rules, Secret } from "./rules.js";
import { callsOwn, isData, type Data, type Env, type V } from "./solve.js";

export const HIDDEN = "[hidden]";
/** Fields that hold a secret, by their name with "_" between its words. */
const SECRET_NAME = /(passw(or)?d|passphrase|pass_?(code|key)|secret|token|credential|bearer|mnemonic|seed_?phrase|(api|access|private|secret|auth|signing|encryption|webhook|licen[sc]e|service|admin|master|app)_?key|session_?(id|key)|card_?number|cvv|cvc|iban|ssn|otp$|^otp|(recovery|access|invit(e|ation)|reset|verif(y|ication)|confirm(ation)?|activation|unlock|login|sign_?in|security|auth|backup|door|gate)_?codes?)|(?<!by|com|tres|sur|over|under|encom)pass_?\d*$|(^|_)(pwd|pin|pin_?(code|number)|jwt)_?\d*$|^keys?$/i;
/** Keys that say what they are, wherever they stand. */
const SECRET_VALUE = /\b(sk|pk|rk)_(live|test)_\w{8,}|\bwhsec_\w{8,}|\bgh[pousr]_\w{16,}|\bgithub_pat_\w{16,}|\bxox[abprs]-[\w-]{10,}|\bAIza[\w-]{20,}|\bAKIA[A-Z0-9]{12,}|\bSG\.[\w-]{12,}|\bsk-[\w-]{16,}|\beyJ[\w-]{8,}\.[\w-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY|:\/\/[^\s/:@]+:[^\s/:@]+@/;

/** Words after or before it that say it's something about a secret: tokenType, passwordUpdatedAt, hasPassword. */
const ABOUT_ONE = /_(type|kind|status|state|count|version|scopes?|length|enabled|required|valid|verified|used|provider|limit|policy|strength|expiry|expiration|expired|expires(_(at|on|in))?|\w+_(at|on)|at|date|time)$|^(is|has|needs?|requires?)_/i;

const spaced = (name: string): string => name.replace(/([a-z\d])([A-Z])/g, "$1_$2").replace(/[-.\s]+/g, "_");
/** Named after a secret, and not one itself. */
export const describesSecret = (name: string): boolean => SECRET_NAME.test(spaced(name)) && ABOUT_ONE.test(spaced(name));
export const isSecretName = (name: string): boolean => SECRET_NAME.test(spaced(name)) && !ABOUT_ONE.test(spaced(name));
export const looksSecret = (value: string): boolean => SECRET_VALUE.test(value);

/** A key as a document's id: by its look, or like a random one in a collection of secrets. */
export const isSecretId = (collection: string | undefined, id: string): boolean => looksSecret(id) || (collection !== undefined && isSecretName(collection) && /^(?=.*\d)(?=.*[a-z])[\w-]{12,}$/i.test(id));

/**
 * "user", "Admin", "team_lead". Somebody's password may be a word like that, and it's hidden where it stands.
 * Hiding it wherever else the word is would leave messages nobody can read, and say what it is.
 */
const isWord = (value: string): boolean => /^(?:[A-Z]?[a-z]{1,12}|[A-Z]{1,13})(?:[ _-](?:[A-Z]?[a-z]{1,12}|[A-Z]{1,13}))?$/.test(value);

const MOST = 40;

interface Found {
  at: number;
  end: number;
  v: unknown;
  /** Part of a path, which has no quotes around it. */
  bare?: true;
}

/** Is this a field with a secret in it, whatever functions and names stand between? */
function aboutSecret(e: Expr, env: Env, depth = 0): boolean {
  if (depth > MOST) return false;
  const on = (x: Expr, at = env) => aboutSecret(x, at, depth + 1);
  if (e.k === "id") {
    const b = env.bound?.get(e.name);
    return isSecretName(e.name) || Boolean(b && on(b.expr, b.env));
  }
  if (e.k === "get") {
    // request.auth.token is everybody's sign-in. What's in it goes by its own name.
    if (e.name === "token" && e.of.k === "get" && e.of.name === "auth") return false;
    return isSecretName(e.name) || on(e.of);
  }
  if (e.k === "idx") return (e.i.k === "lit" && isSecretName(String(e.i.v))) || on(e.of);
  if (e.k === "slice") return on(e.of);
  if (e.k === "bin") return e.op === "+" && (on(e.a) || on(e.b));
  if (e.k !== "call") return false;
  const mine = callsOwn(e, env);
  if (mine) return on(mine.result, mine.env);
  // How long it is, or which fields there are, is no secret.
  if (e.fn.k !== "get" || ["size", "keys", "diff"].includes(e.fn.name)) return false;
  const [first] = e.args;
  const names = first?.k === "list" ? first.items : first ? [first] : [];
  return (e.fn.name === "get" && names.some((n) => n.k === "lit" && isSecretName(String(n.v)))) || on(e.fn.of);
}

/** Every text and number an expression can come to. */
function literals(e: Expr, env: Env, depth = 0): Array<Expr & { k: "lit" }> {
  if (depth > MOST) return [];
  const all = (list: Expr[], at = env) => list.flatMap((x) => literals(x, at, depth + 1));
  if (e.k === "lit") return (typeof e.v === "string" && e.v !== "") || typeof e.v === "number" ? [e] : [];
  if (e.k === "list") return all(e.items);
  if (e.k === "map") return all(e.entries.flatMap((x) => [x.key, x.value]));
  if (e.k === "if") return all([e.t, e.e]);
  if (e.k === "un") return all([e.e]);
  if (e.k === "bin") return e.op === "+" ? all([e.a, e.b]) : [];
  if (e.k === "id") {
    const b = env.bound?.get(e.name);
    return b ? all([b.expr], b.env) : [];
  }
  if (e.k !== "call") return [];
  const mine = callsOwn(e, env);
  if (mine) return all([mine.result], mine.env);
  if (e.fn.k === "id") return all(e.args);
  // resource.data.get("pin", "0000"): the first says which field, the second is a value.
  return e.fn.k === "get" ? [...all([e.fn.of]), ...all(e.fn.name === "get" ? e.args.slice(1) : [])] : [];
}

function secretsOf(allow: Allow): Found[] {
  const found = new Map<number, Found>();
  let steps = 0;
  const walk = (e: Expr, env: Env, depth: number): void => {
    if (depth > MOST || steps++ > 20_000) return;
    const on = (x: Expr, at = env) => walk(x, at, depth + 1);
    const pair = (a: Expr, b: Expr) => {
      for (const [x, y] of [[a, b], [b, a]] as const) if (aboutSecret(x, env)) for (const l of [...literals(y, env), ...literals(x, env)]) found.set(l.at, l);
    };
    if (e.k === "lit") {
      if (typeof e.v === "string" && looksSecret(e.v)) found.set(e.at, e);
    } else if (e.k === "bin") {
      if (!["&&", "||"].includes(e.op)) pair(e.a, e.b);
      on(e.a);
      on(e.b);
    } else if (e.k === "un" || e.k === "is") on(e.e);
    else if (e.k === "if") [e.c, e.t, e.e].forEach((x) => on(x));
    else if (e.k === "list") e.items.forEach((x) => on(x));
    else if (e.k === "map") e.entries.forEach((x) => (on(x.key), on(x.value)));
    else if (e.k === "path") {
      e.parts.forEach((x, i) => {
        const before = e.parts[i - 1];
        if (typeof x !== "string") on(x);
        else if (isSecretId(typeof before === "string" ? before : undefined, x)) found.set(e.starts[i]!, { at: e.starts[i]!, end: e.starts[i]! + x.length, v: x, bare: true });
      });
    }
    else if (e.k === "get") on(e.of);
    else if (e.k === "idx") (on(e.of), on(e.i));
    else if (e.k === "id") {
      const b = env.bound?.get(e.name);
      if (b) on(b.expr, b.env);
    } else if (e.k === "call") {
      e.args.forEach((x) => on(x));
      const mine = callsOwn(e, env);
      if (mine) on(mine.result, mine.env);
      else if (e.fn.k === "get") {
        const [first] = e.args;
        if (first && ["hasAny", "hasAll", "hasOnly", "concat"].includes(e.fn.name)) pair(e.fn.of, first);
        // A pattern says what a password looks like. One with nothing special in it is the password.
        if (first && e.fn.name === "matches" && aboutSecret(e.fn.of, env)) for (const l of literals(first, env)) if (!/[[\](){}*+?|]|\\[dws]|\.(?!\w)/.test(String(l.v))) found.set(l.at, l);
        on(e.fn.of);
      }
    }
  };
  if (allow.condition) walk(allow.condition, { scope: allow.scope }, 0);
  return [...found.values()];
}

/** The same rules, with every secret left out of what gets quoted from them. */
export function hideSecrets(rules: Rules): Rules {
  const places = new Map<number, Found>();
  for (const a of rules.allows) for (const l of secretsOf(a)) places.set(l.at, l);
  // match /keys/sk_live_...
  const ids = rules.allows.flatMap((a) => a.path.flatMap((s, i) => {
    const before = a.path[i - 1];
    return "lit" in s && isSecretId(before && "lit" in before ? before.lit : undefined, s.lit) ? [s.lit] : [];
  }));
  if (!places.size && !ids.length) return rules;
  const values = [...new Set([...[...places.values()].map((l) => String(l.v)), ...ids])].sort((a, b) => b.length - a.length);
  values.filter((v) => !isWord(v)).forEach(rememberSecret);
  // Two keys in one collection are two documents still.
  const several = new Map([...new Set([...ids, ...[...places.values()].flatMap((l) => (l.bare ? [String(l.v)] : []))])].slice(1).map((id, i) => [id, `[hidden-${i + 2}]`]));
  const secrets = values.map((value) => ({ value, as: several.get(value) ?? HIDDEN }));
  const quote = (at: number, end: number) => rules.quote(at, end, [...places.values()].map((l) => ({ at: l.at, end: l.end, as: l.bare ? (several.get(String(l.v)) ?? HIDDEN) : `'${HIDDEN}'` })));
  return { ...rules, quote, secrets, allows: rules.allows.map((a) => ({ ...a, text: quote(...a.span) })) };
}

/** A value for a record's report, without the secrets the rules compare it with. */
export function withoutSecrets(v: string, secrets: Secret[], name?: string): string;
export function withoutSecrets(v: unknown, secrets: Secret[], name?: string): unknown;
export function withoutSecrets(v: unknown, secrets: Secret[], name = ""): unknown {
  if (typeof v === "string") {
    const kept = secrets.reduce((s, { value: x, as }) => (s === x && isSecretName(name) ? HIDDEN : x.length >= 4 && !isWord(x) ? s.replaceAll(x, as) : s), v);
    return looksSecret(kept) ? HIDDEN : kept;
  }
  if (typeof v === "number") return secrets.some((x) => x.value === String(v)) && (String(v).length >= 4 || isSecretName(name)) ? HIDDEN : v;
  if (Array.isArray(v)) return v.map((x) => withoutSecrets(x, secrets, name));
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [withoutSecrets(k, secrets, name) as string, withoutSecrets(x, secrets, isSecretName(name) ? name : k)]));
  return v;
}

/** What the code writes in a record, with something made up wherever it holds a secret. */
export function madeUpSecrets(fields: Data, inside = false): Data {
  const change = (v: V, secret: boolean): V => {
    if (typeof v === "string") return secret || looksSecret(v) ? "sentinly-made-up" : v;
    if (typeof v === "number") return secret ? 1 : v;
    if (Array.isArray(v)) return v.map((x) => change(x, secret));
    return isData(v) ? madeUpSecrets(v, secret) : v;
  };
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, change(v, inside || isSecretName(k))]));
}
