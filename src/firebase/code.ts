// What the app's own code says about its Firestore data: which collections it uses, which fields it
// writes, and which of them hold the signed-in user's id. Any language with collection("...") in it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Data, V } from "./solve.js";
import { madeUpSecrets } from "./hidden.js";
import { sample } from "./solve.js";

export interface CodeCollection {
  /** With each document's id as {}: "users/{}/orders". */
  path: string;
  /** Fields it writes, with something like what it writes. */
  fields: Data;
  /** The ones among them it writes when it adds a record, not only when it changes one. */
  added: string[];
  /** Fields it fills with the signed-in user's id, or looks records up by it. */
  owners: string[];
  /** Its documents are named by a user's id. */
  byUser: boolean;
  files: string[];
}

const SKIP = new Set(["node_modules", "dist", "build", "out", "vendor", "sentinly", "coverage", "test", "tests", "__tests__", "__mocks__", "e2e", "venv", "Pods", "DerivedData", "functions-lib"]);
const CODE = /\.([cm]?[jt]sx?|vue|svelte|html|astro|dart|swift|kt|java|py|go)$/;
const TESTS = /\.(test|spec|e2e|stories)\.[a-z]+$|\.min\.js$|_test\./;

export function codeIn(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string, depth: number) => {
    if (depth > 8 || out.size >= 1500) return;
    for (const name of readdirSync(at).sort()) {
      if (name.startsWith(".") || out.size >= 1500) continue;
      const path = join(at, name);
      const st = statSync(path, { throwIfNoEntry: false });
      if (st?.isDirectory()) {
        if (!SKIP.has(name)) walk(path, depth + 1);
      } else if (st && CODE.test(name) && !TESTS.test(name) && st.size < 400_000) out.set(relative(dir, path).split(sep).join("/"), readFileSync(path, "utf8"));
    }
  };
  if (existsSync(dir)) walk(dir, 0);
  return out;
}

/** The arguments of a call, from just after its "(". Undefined when it isn't closed near by. */
export function argsAt(code: string, at: number): { args: string[]; end: number } | undefined {
  const args: string[] = [];
  let [depth, from] = [0, at];
  for (let i = at; i < code.length && i < at + 6000; i++) {
    const c = code[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < code.length && code[i] !== c; i++) if (code[i] === "\\") i++;
    } else if (c === "/" && code[i + 1] === "/") i = code.indexOf("\n", i) < 0 ? code.length : code.indexOf("\n", i);
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth === 0) {
        args.push(code.slice(from, i).trim());
        return { args: args.filter(Boolean), end: i + 1 };
      }
      depth--;
    } else if (c === "," && depth === 0) {
      args.push(code.slice(from, i).trim());
      from = i + 1;
    }
  }
  return undefined;
}

const TEXT = /^(["'`])((?:(?!\1)[^\\]|\\.)*)\1$/s;
/** The user's own id, as code writes it. */
const USER_ID = /\b(uid|currentUser|auth\.user|user\??\.(id|uid)|userId|user_id|session\.user)\b/;
const OWNER_NAME = /^((user|owner|author|creator|customer|seller|buyer|member|student|client|patient|driver|host|sender|poster)(_?(id|uid|ref))|uid|(created|posted|submitted|uploaded|added|owned|written)_?by(_?(id|uid))?|owner|author|creator|user)$/i;
/** Whoever wrote in it last, which is anybody who may: updatedBy, lastEditedBy. */
export const looksTouched = (field: string): boolean => /(updat|edit|modif|chang)\w*_?(by|user)(_?(id|uid))?$|^last/i.test(field.split(".").at(-1)!);
export const looksOwned = (field: string): boolean => OWNER_NAME.test(field.split(".").at(-1)!);

/** What somebody is called in a path: users/{uid}. */
export const PEOPLE = /^(users?|profiles?|accounts?|members?|customers?|people|persons?|employees?|students?|clients?|patients?|drivers?|vendors?|sellers?|public_?profiles?|user_?(profiles?|data|settings|private|info))$/i;

class Files {
  readonly found = new Map<string, CodeCollection>();
  private readonly names = new Map<string, string>();

  constructor(readonly files: Map<string, string>) {
    // const ORDERS = "orders", or { orders: "orders" }: what a name in a path stands for.
    for (const code of files.values()) {
      for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?[:=]\s*(["'])([\w-]{1,60})\2/g)) if (!this.names.has(m[1]!)) this.names.set(m[1]!, m[3]!);
    }
  }

  /** The parts of a path one argument adds. {} for anything only known when it runs. */
  parts(arg: string): string[] | undefined {
    const text = TEXT.exec(arg.trim())?.[2];
    if (text !== undefined) {
      const all = text.replace(/\$\{[^}]*\}|\$\([^)]*\)|\\\([^)]*\)|\$\w+/g, "\u0000").split("/").filter(Boolean);
      if (all.some((p) => !/^[\w-]+$/.test(p) && !p.includes("\u0000"))) return undefined;
      return all.map((p) => (p.includes("\u0000") ? "{}" : p));
    }
    const last = /([\w$]+)$/.exec(arg.trim())?.[1];
    const named = last && this.names.get(last);
    return [named && /collection|COLL|^[A-Z_]+$|\./.test(arg) ? named : "{}"];
  }

  add(path: string[], file: string): CodeCollection | undefined {
    // users, {}, orders: every other part names a collection.
    const at = path.length % 2 ? path : path.slice(0, -1);
    if (!at.length || at.some((p, i) => i % 2 === 0 && p === "{}") || at.length > 9) return undefined;
    const clean = at.map((p, i) => (i % 2 ? "{}" : p));
    // Every collection on the way there is one too.
    for (let i = 1; i <= clean.length; i += 2) {
      const key = clean.slice(0, i).join("/");
      if (!this.found.has(key)) this.found.set(key, { path: key, fields: {}, added: [], owners: [], byUser: false, files: [] });
      const c = this.found.get(key)!;
      if (!c.files.includes(file)) c.files.push(file);
    }
    return this.found.get(clean.join("/"));
  }
}

/** { title, userId: user.uid, createdAt: serverTimestamp() } as fields. */
export function fieldsOf(literal: string): { fields: Data; owners: string[] } | undefined {
  const at = literal.trim();
  if (!at.startsWith("{") && !at.startsWith("[")) return undefined;
  const list = argsAt(at, 1);
  if (!list) return undefined;
  const fields: Data = {};
  const owners: string[] = [];
  for (const one of list.args) {
    const m = /^(["']?)([A-Za-z_$][\w$.-]*)\1\s*(?::\s*([\s\S]*))?$/.exec(one.replace(/^(\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)+/, "").trim());
    if (!m || one.startsWith("...")) continue;
    const [name, value] = [m[2]!, (m[3] ?? m[2]!).trim()];
    if (USER_ID.test(value) && !/[?({[]/.test(value.replace(/\?\./g, ".").replace(/\bauth\(\)/gi, "auth")) && !/email|name|photo/i.test(value.split(".").at(-1)!)) owners.push(name);
    fields[name] = written(name, value);
  }
  return { fields, owners };
}

function written(name: string, value: string): V {
  const text = TEXT.exec(value)?.[2];
  if (text !== undefined) return text.includes("$") ? sample(name, "string") : text || sample(name, "string");
  if (/^(true|false)$/.test(value)) return value === "true";
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if (/serverTimestamp|Timestamp\.now|new Date\(|FieldValue\.serverTimestamp/.test(value)) return sample("createdAt");
  if (/^\[/.test(value)) return [];
  if (/^\{/.test(value)) return fieldsOf(value)?.fields ?? {};
  if (/^(Number|parseInt|parseFloat|int|double)\b/.test(value)) return 1;
  if (/^(String|str)\b|\.(value|text|trim\(\))$/.test(value)) return sample(name, "string");
  return sample(name);
}

const USES = /(?<![\w$])(collectionGroup|collection|doc|document|CollectionReference)\s*(?:<[^()>]*>)?\s*\(/g;
const HANDLE = /^(this\.)?[\w$.!]*?(db|firestore|fire_?store|fs|afs|store|getFirestore\([^)]*\)|database|admin\.firestore\(\))\s*(\(\))?$/i;

export function readCode(files: Map<string, string>): CodeCollection[] {
  const all = new Files(files);
  for (const [file, code] of files) {
    if (!/collection|\bdoc\s*\(/.test(code) || !/firestore|firebase/i.test([...files.keys()].length < 4 ? "firestore" : code + file)) {
      if (!/\bcollection\s*\(/.test(code)) continue;
    }
    // What each name in this file holds: const ref = collection(db, "orders").
    const held = new Map<string, string[]>();
    const seen: Array<{ at: number; end: number; path: string[]; kind: string }> = [];
    for (const m of code.matchAll(USES)) {
      const open = m.index + m[0].length;
      const call = argsAt(code, open);
      if (!call) continue;
      const before = code.slice(Math.max(0, m.index - 1), m.index);
      const kind = /^doc/.test(m[1]!) ? "doc" : "collection";
      let base: string[] | undefined;
      let args = call.args;
      if (before === "." || before === "?") {
        // db.collection("a").doc(id).collection("b"): it goes on from where the last one stopped.
        const last = seen.find((s) => s.end <= m.index && /^\s*[?!]?\.?\s*$/.test(code.slice(s.end, m.index)));
        const holder = /([\w$]+)[?!]?\.$/.exec(code.slice(Math.max(0, m.index - 60), m.index))?.[1];
        base = last?.path ?? (holder ? held.get(holder) : undefined) ?? [];
        if (kind === "doc" && !base.length && !args.some((a) => /["'`]/.test(a) && a.includes("/"))) continue;
        if (args.length > 1) args = args.slice(HANDLE.test(args[0]!) ? 1 : 0);
      } else {
        // collection(db, "a", id, "b"), or doc(ordersRef, id).
        const first = args[0] ?? "";
        const from = held.get(first);
        if (from) [base, args] = [from, args.slice(1)];
        else {
          const nested = seen.find((s) => s.end === open + (code.slice(open).length - code.slice(open).trimStart().length) + first.length);
          if (nested) [base, args] = [nested.path, args.slice(1)];
          else if (args.length > 1 && !/^["'`]/.test(first)) args = args.slice(1);
          else if (!/^["'`]/.test(first)) continue;
        }
      }
      const parts = args.map((a) => all.parts(a));
      if (parts.some((p) => !p)) continue;
      let path = [...(base ?? []), ...parts.flatMap((p) => p!)];
      if (kind === "doc" && path.length % 2) path = [...path, "{}"];
      if (!path.length) continue;
      seen.unshift({ at: m.index, end: call.end, path, kind });
      const found = all.add(path, file);
      if (!found) continue;
      if (kind === "doc" && path.length % 2 === 0 && args.length && USER_ID.test(args.at(-1)!.replace(TEXT, (t) => (t.includes("$") ? t : "")))) found.byUser = true;
      const name = /(?:const|let|var|final|val)\s+([\w$]+)\s*(?::[^=\n]+)?=\s*(?:await\s+)?[\w$.]*\.?$/.exec(code.slice(Math.max(0, m.index - 120), m.index).replace(/(query|withConverter)\($/, ""))?.[1];
      if (name) held.set(name, path);
    }
    // Longest first: the whole chain, not its start.
    const chains = [...seen].sort((a, b) => b.path.length - a.path.length);
    const at = (from: string, start: number): CodeCollection | undefined => {
      const path = held.get(from.trim()) ?? chains.find((s) => s.at >= start && s.end <= start + from.length + 2)?.path;
      return path && all.found.get((path.length % 2 ? path : path.slice(0, -1)).map((p, i) => (i % 2 ? "{}" : p)).join("/"));
    };
    const learn = (c: CodeCollection | undefined, literal: string | undefined, adds = true) => {
      const got = c && literal ? fieldsOf(literal) : undefined;
      if (!got) return;
      for (const [k, v] of Object.entries(got.fields)) if (!(k in c!.fields) && !k.includes(".")) c!.fields[k] = v;
      if (adds) for (const k of Object.keys(got.fields)) if (!c!.added.includes(k) && !k.includes(".")) c!.added.push(k);
      for (const o of got.owners) if (!c!.owners.includes(o)) c!.owners.push(o);
    };
    // addDoc(collection(db, "orders"), { ... }), setDoc(doc(...), { ... }), batch.set(ref, { ... })
    for (const m of code.matchAll(/\b(addDoc|setDoc|updateDoc|set|update|create)\s*(?:<[^()>]*>)?\s*\(/g)) {
      const open = m.index + m[0].length;
      const call = argsAt(code, open);
      if (!call) continue;
      // set() with { merge: true } may only change what's there.
      const adds = !/^update/.test(m[1]!) && !call.args.slice(1).some((a) => /\bmerge/.test(a));
      if (call.args.length > 1 && !call.args[0]!.startsWith("{")) learn(at(call.args[0]!, open), call.args[1], adds);
      else {
        const chain = chains.find((s) => s.end <= m.index && /^\s*[?!]?\.\s*$/.test(code.slice(s.end, m.index)));
        const holder = /([\w$]+)[?!]?\.\s*$/.exec(code.slice(Math.max(0, m.index - 60), m.index))?.[1];
        learn(chain ? at("", 0) ?? pathOf(all, chain.path) : holder && held.has(holder) ? pathOf(all, held.get(holder)!) : undefined, call.args[0], adds);
      }
    }
    for (const m of code.matchAll(/\.\s*add\s*\(/g)) {
      const chain = chains.find((s) => s.end <= m.index && /^\s*[?!]?$/.test(code.slice(s.end, m.index)));
      const holder = /([\w$]+)[?!]?$/.exec(code.slice(Math.max(0, m.index - 60), m.index))?.[1];
      const path = chain?.path ?? (holder ? held.get(holder) : undefined);
      if (path) learn(pathOf(all, path), argsAt(code, m.index + m[0].length)?.args[0]);
    }
    // where("userId", "==", user.uid), near the collection it asks.
    for (const m of code.matchAll(/\bwhere\s*\(\s*(["'])([\w.]+)\1\s*,\s*(?:(["'])(==|array-contains)\3|isEqualTo:|isEqualTo\s*:|arrayContains:)?\s*,?\s*([^)]{0,80})\)/g)) {
      if (!USER_ID.test(m[5]!)) continue;
      const near = seen.filter((s) => s.at < m.index && m.index - s.end < 400).sort((a, b) => b.at - a.at)[0];
      const holder = /query\(\s*([\w$]+)\s*,[^;]{0,300}$/.exec(code.slice(Math.max(0, m.index - 300), m.index))?.[1];
      const c = holder && held.has(holder) ? pathOf(all, held.get(holder)!) : near && pathOf(all, near.path);
      if (c && !c.owners.includes(m[2]!)) c.owners.push(m[2]!);
    }
  }
  return [...all.found.values()].map((c) => ({ ...c, fields: madeUpSecrets(c.fields) })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

const pathOf = (all: Files, path: string[]): CodeCollection | undefined => all.found.get((path.length % 2 ? path : path.slice(0, -1)).map((p, i) => (i % 2 ? "{}" : p)).join("/"));

/** The values one field is given in the code, like role: "customer". */
export function valuesOf(files: Map<string, string>, field: string): string[] {
  const out: string[] = [];
  const re = new RegExp(String.raw`(?<![\w$.])["']?${field.replace(/[^\w]/g, "\\$&")}["']?\s*:\s*(["'])([\w-]{1,40})\1`, "g");
  for (const code of files.values()) for (const m of code.matchAll(re)) if (!out.includes(m[2]!)) out.push(m[2]!);
  return out;
}
