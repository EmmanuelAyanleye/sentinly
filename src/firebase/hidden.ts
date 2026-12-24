// Passwords, keys and tokens that somebody wrote into their rules or their code. The emulator needs
// the real rules, so it gets them. Nothing Sentinly writes or prints has such a value in it.
import { rememberSecret } from "../secrets.js";
import type { Allow, Expr, Rules } from "./rules.js";
import { callsOwn, isData, type Data, type Env, type V } from "./solve.js";

export const HIDDEN = "[hidden]";
/** Fields that hold a secret, by their name with "_" between its words. */
const SECRET_NAME = /(passw(or)?d|passphrase|pass_?(code|key)|secret|token|credential|bearer|mnemonic|seed_?phrase|(api|access|private|secret|auth|signing|encryption|webhook|licen[sc]e|service|admin|master|app)_?key|session_?(id|key)|card_?number|cvv|cvc|iban|ssn|otp$|^otp|(recovery|access|invit(e|ation)|reset|verif(y|ication)|confirm(ation)?|activation|unlock|login|sign_?in|security|auth|backup|door|gate)_?codes?)|(?<!by|com|tres|sur|over|under|encom)pass_?\d*$|(^|_)(pwd|pin|pin_?(code|number)|jwt)_?\d*$|^keys?$/i;
/** Keys that say what they are, wherever they stand. */
const SECRET_VALUE = /\b(sk|pk|rk)_(live|test)_\w{8,}|\bwhsec_\w{8,}|\bgh[pousr]_\w{16,}|\bgithub_pat_\w{16,}|\bxox[abprs]-[\w-]{10,}|\bAIza[\w-]{20,}|\bAKIA[A-Z0-9]{12,}|\bSG\.[\w-]{12,}|\bsk-[\w-]{16,}|\beyJ[\w-]{8,}\.[\w-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY|:\/\/[^\s/:@]+:[^\s/:@]+@/;

export const isSecretName = (name: string): boolean => SECRET_NAME.test(name.replace(/([a-z\d])([A-Z])/g, "$1_$2").replace(/[-.\s]+/g, "_"));
export const looksSecret = (value: string): boolean => SECRET_VALUE.test(value);

const MOST = 40;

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

function secretsOf(allow: Allow): Array<Expr & { k: "lit" }> {
  const found = new Map<number, Expr & { k: "lit" }>();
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
    else if (e.k === "path") e.parts.forEach((x) => typeof x !== "string" && on(x));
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
  const places = new Map<number, Expr & { k: "lit" }>();
  for (const a of rules.allows) for (const l of secretsOf(a)) places.set(l.at, l);
  if (!places.size) return rules;
  const values = [...new Set([...places.values()].map((l) => String(l.v)))].sort((a, b) => b.length - a.length);
  values.forEach(rememberSecret);
  const quote = (at: number, end: number) => rules.quote(at, end, [...places.values()].map((l) => ({ at: l.at, end: l.end, as: `'${HIDDEN}'` })));
  return { ...rules, quote, secrets: values, allows: rules.allows.map((a) => ({ ...a, text: quote(...a.span) })) };
}

/** A value for a record's report, without the secrets the rules compare it with. */
export function withoutSecrets(v: unknown, secrets: string[], name = ""): unknown {
  if (typeof v === "string") return secrets.reduce((s, x) => (s === x && (x.length >= 4 || isSecretName(name)) ? HIDDEN : x.length >= 4 ? s.replaceAll(x, HIDDEN) : s), looksSecret(v) ? HIDDEN : v);
  if (typeof v === "number") return secrets.includes(String(v)) && (String(v).length >= 4 || isSecretName(name)) ? HIDDEN : v;
  if (Array.isArray(v)) return v.map((x) => withoutSecrets(x, secrets, name));
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [withoutSecrets(k, secrets, name) as string, withoutSecrets(x, secrets, k)]));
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
