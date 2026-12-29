// Where a route's work is really done. router.post("/login", validLogin, auth.login) says nothing about
// what's sent: that's in validLogin and in auth.login, often in files of their own.
import { posix } from "node:path";
import type { Schema } from "../actions/types.js";

const esc = (name: string): string => name.replace(/\$/g, "\\$");
const EXTENSIONS = ["", ".ts", ".js", ".mjs", ".cjs", ".mts", ".cts", "/index.ts", "/index.js"];

/** The end of what opens at `from`, or of the text. Quotes, templates and comments are skipped. */
function closing(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "/" && text[i + 1] === "/") i = (text.indexOf("\n", i) + 1 || text.length) - 1;
    else if (c === "/" && text[i + 1] === "*") i = (text.indexOf("*/", i) + 2 || text.length + 1) - 1;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if ((c === ")" || c === "]" || c === "}") && --depth <= 0) return i + 1;
  }
  return text.length;
}

/** The file a name in this one comes from, when it's one of the project's, and what it's called there. */
function importOf(name: string, file: string, sources: Map<string, string>): { file: string; as?: string } | undefined {
  const code = sources.get(file) ?? "";
  const n = esc(name);
  for (const m of code.matchAll(/(?:import\s+([^;"']+?)\s+from\s*|(?:const|let|var)\s+([^=;]+?)\s*=\s*require\s*\(\s*)["'](\.[^"']*)["']/g)) {
    const what = (m[1] ?? m[2])!;
    const listed = /\{([^}]*)\}/.exec(what)?.[1]?.split(",").map((p) => p.trim().split(/\s+as\s+|\s*:\s*/)) ?? [];
    const one = listed.find((p) => (p[1] ?? p[0]) === name);
    if (!one && !new RegExp(String.raw`(?<![\w$])${n}(?![\w$])`).test(what.replace(/\{[^}]*\}/, ""))) continue;
    const at = posix.normalize(posix.join(posix.dirname(file.replace(/\\/g, "/")), m[3]!));
    // TypeScript's imports often end in .js, for a file that's .ts.
    const found = [at, at.replace(/\.[cm]?js$/, "")].flatMap((p) => EXTENSIONS.map((e) => p + e)).find((p) => sources.has(p));
    if (found) return { file: found, ...(one ? { as: one[0]! } : {}) };
  }
  return undefined;
}

/** The function or list a name stands for in a file, however it's written: a function, a constant, a method or an export. */
function definitionIn(name: string, code: string): string | undefined {
  const n = esc(name);
  const ways = [
    String.raw`(?:async\s+)?function\s*\*?\s*${n}\s*\(`,
    String.raw`(?:const|let|var)\s+${n}\s*(?::[^=\n]+)?=(?!=)`,
    String.raw`(?:module\s*\.\s*)?exports\s*\.\s*${n}\s*=(?!=)`,
    String.raw`^[ \t]*(?:(?:public|static|async|readonly)\s+)*${n}\s*(?:=(?!=)|:|\([^()]*\)\s*(?::[^={]+)?\{)`,
  ];
  for (const way of ways) {
    const m = new RegExp(way, "m").exec(code);
    if (!m) continue;
    // Up to the end of its body: the last bracket that's opened on the way there.
    const start = m.index;
    let at = start + m[0].length - (/[({]$/.test(m[0]) ? 1 : 0);
    if (/\{$/.test(m[0])) return code.slice(start, closing(code, at));
    for (let parts = 0; parts < 3; parts++) {
      const open = /[([{]/.exec(code.slice(at));
      if (!open) break;
      at = closing(code, at + open.index);
      // (req, res) => { … } and function (req, res) { … }: what's in the brackets comes before the body.
      if (!/^\s*(?::[^={;]+)?(?:=>\s*)?[({[]/.test(code.slice(at)) || /^\s*;/.test(code.slice(at))) break;
    }
    return code.slice(start, at);
  }
  return undefined;
}

/** The names a route is given after its path: middleware, and what answers it. */
function namesIn(route: string): string[] {
  const open = route.indexOf("(");
  if (open === -1) return [];
  const call = route.slice(open + 1, closing(route, open) - 1);
  // An inline handler says what's sent by itself: the names inside it are its own business.
  const inline = /(?:=>|\bfunction\b)/.exec(call)?.index ?? call.length;
  return [...new Set([...call.slice(0, inline).replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "").matchAll(/[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*/g)].map((m) => m[0].replace(/\s/g, "")))];
}

/** What the names in a route stand for, as code. Only what's surely meant: the file it's imported from, or else this one. */
export function followed(route: string, file: string, sources: Map<string, string>): string[] {
  const out: string[] = [];
  for (const path of namesIn(route)) {
    const parts = path.split(".");
    const last = parts.at(-1) === "bind" ? parts.at(-2)! : parts.at(-1)!;
    const from = importOf(parts[0]!, file, sources);
    const code = sources.get(from?.file ?? file) ?? "";
    const found = definitionIn(parts.length > 1 ? last : (from?.as ?? last), code);
    if (found && found !== code) out.push(found);
  }
  return out;
}

const CHAIN = /\b(?:body|check)\(\s*["']([A-Za-z_$][\w$]*)["'](?:[^()]|\([^()]*\))*\)((?:\s*\.\s*\w+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*)/g;

/** What express-validator's rules ask of each field: body("name").isLength({ min: 3, max: 20 }). */
export function validatorSchema(code: string): Schema | undefined {
  const properties: Record<string, Schema> = {};
  const required: string[] = [];
  for (const [, name, rules] of code.matchAll(CHAIN)) {
    const rule = (re: RegExp) => re.exec(rules!)?.[1];
    const length = rule(/\.\s*isLength\(\s*\{([^}]*)\}/) ?? "";
    const range = rule(/\.\s*is(?:Int|Float)\(\s*\{([^}]*)\}/) ?? "";
    const number = (text: string, key: string) => ((n) => (n === undefined ? undefined : Number(n)))(new RegExp(String.raw`\b${key}\s*:\s*(-?\d+)`).exec(text)?.[1]);
    const values = [...(rule(/\.\s*isIn\(\s*\[([^\]]*)\]/) ?? "").matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!);
    const pattern = /\.\s*matches\(\s*\/((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+)\/([a-z]*)/.exec(rules!);
    const type = /\.\s*isInt\(/.test(rules!) ? "integer" : /\.\s*is(Float|Numeric|Decimal)\(/.test(rules!) ? "number" : /\.\s*isBoolean\(/.test(rules!) ? "boolean" : /\.\s*isArray\(/.test(rules!) ? "array" : "string";
    const format = /\.\s*isEmail\(/.test(rules!) ? "email" : /\.\s*isUUID\(/.test(rules!) ? "uuid" : /\.\s*isURL\(/.test(rules!) ? "uri" : /\.\s*(isISO8601|isDate)\(/.test(rules!) ? "date" : undefined;
    const limits = { minLength: number(length, "min"), maxLength: number(length, "max"), minimum: number(range, "min"), maximum: number(range, "max") };
    properties[name!] = {
      type,
      ...(format ? { format } : {}),
      ...(values.length ? { enum: values } : {}),
      ...(pattern && !pattern[2]!.includes("i") ? { pattern: pattern[1]! } : {}),
      ...Object.fromEntries(Object.entries(limits).filter(([, v]) => v !== undefined)),
    } as Schema;
    if (!/\.\s*optional\(/.test(rules!)) required.push(name!);
  }
  return Object.keys(properties).length ? { type: "object", properties, required } : undefined;
}
