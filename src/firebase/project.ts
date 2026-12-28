// Where a project keeps its Firestore rules, and what else of Firebase it uses.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ME } from "../version.js";

export interface FirebaseProject {
  /** The rules file, from the project's folder. */
  rules: string;
  /** Rules this doesn't test: another database's, or another Firebase project's in the same folder. */
  others: string[];
  /** Other parts of Firebase the project uses, by the names people know. */
  uses: string[];
}

/** There are rules, but not where the project says. */
export class NoRulesError extends Error {}

const SKIP = new Set(["node_modules", "dist", "build", "out", "vendor", "sentinly", "coverage", "test", "tests", "__tests__", "e2e", "venv", "Pods"]);

function find(dir: string, name: string, depth = 0, out: string[] = []): string[] {
  if (existsSync(join(dir, name))) out.push(join(dir, name));
  if (depth === 3) return out;
  for (const n of readdirSync(dir).sort()) {
    if (n.startsWith(".") || SKIP.has(n)) continue;
    const at = join(dir, n);
    if (statSync(at, { throwIfNoEntry: false })?.isDirectory()) find(at, name, depth + 1, out);
  }
  return out;
}

/** firebase.json may have comments and commas at the end, which JSON doesn't. */
function readJson(path: string): Record<string, unknown> {
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  const plain = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, s: string | undefined) => s ?? "").replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (_, s: string | undefined, end: string) => s ?? end);
  try {
    const got: unknown = JSON.parse(plain);
    return typeof got === "object" && got !== null ? (got as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const NAMES: Array<[string, string]> = [
  ["storage", "Cloud Storage"],
  ["database", "Realtime Database"],
  ["functions", "Cloud Functions"],
];

/** The nearest folder above this one that a file is in. */
function commonFolder(dir: string, file: string): string {
  let at = dir;
  while (at !== dirname(at) && relative(at, file).split(sep)[0] === "..") at = dirname(at);
  return at;
}

/** The nearest Firestore rules to a folder. Undefined when it has none, or doesn't use Firestore. */
export function findFirebase(dir: string, folder = "."): FirebaseProject | undefined {
  const from = join(dir, folder);
  const said = (path: string) => relative(dir, path).split(sep).join("/");
  const near = (a: string, b: string) => a.split(sep).length - b.split(sep).length || (a < b ? -1 : 1);
  const found: Array<{ rules: string; at: string; missing?: true }> = [];
  const uses = new Set<string>();
  for (const file of find(from, "firebase.json").sort(near)) {
    const config = readJson(file);
    for (const [key, name] of NAMES) if (config[key]) uses.add(name);
    const all = (Array.isArray(config.firestore) ? config.firestore : config.firestore ? [config.firestore] : []) as Array<{ rules?: string; database?: string }>;
    // The usual one first: it's what an app gets when it doesn't say which.
    all.sort((a, b) => Number((b.database ?? "(default)") === "(default)") - Number((a.database ?? "(default)") === "(default)"));
    for (const one of all) {
      const rules = join(dirname(file), typeof one.rules === "string" ? one.rules : "firestore.rules");
      if (existsSync(rules)) found.push({ rules, at: file });
      else if (typeof one.rules === "string") found.push({ rules, at: file, missing: true });
    }
  }
  for (const rules of find(from, "firestore.rules").sort(near)) if (!found.some((f) => f.rules === rules)) found.push({ rules, at: rules });
  if (existsSync(join(from, "storage.rules"))) uses.add("Cloud Storage");
  if (existsSync(join(from, "database.rules.json"))) uses.add("Realtime Database");
  // From a folder beside or above this one. The run goes by the folder it's started in, and so does sentinly.yml.
  const outside = (f: { rules: string }) => said(f.rules).startsWith("../") || isAbsolute(relative(dir, f.rules));
  const first = found.find((f) => !f.missing && !outside(f));
  if (!first) {
    const away = found.find((f) => !f.missing);
    if (away) throw new NoRulesError(`${said(away.at)} says your Firestore rules are in ${said(away.rules)}, outside this folder. Nothing was started or changed. Run ${ME} in ${commonFolder(resolve(dir), resolve(away.rules))} instead, the folder that has both.`);
    if (found[0]) throw new NoRulesError(`${said(found[0].at)} says your Firestore rules are in ${said(found[0].rules)}, and there's no such file. Nothing was started or changed. If the rules are only in the Firebase console, copy them into that file, then run ${ME} again.`);
    return undefined;
  }
  const others = [...new Set(found.filter((f) => f.rules !== first.rules && !f.missing && !outside(f)).map((f) => said(f.rules)))];
  return { rules: said(first.rules), others, uses: [...uses].sort() };
}

/** The folders Cloud Functions are in, from the project's: what firebase.json says, else functions. */
export function functionFolders(dir: string): string[] {
  const at = find(dir, "firebase.json")[0];
  const said = at ? readJson(at).functions : undefined;
  const sources = (Array.isArray(said) ? said : [said]).map((f) => (f as { source?: unknown } | undefined)?.source).filter((f): f is string => typeof f === "string");
  const from = at ? dirname(at) : dir;
  const all = [...(sources.length ? sources : ["functions"])].map((f) => relative(dir, resolve(from, f)).split(sep).join("/") || ".");
  return [...new Set(all)].filter((f) => !f.startsWith("../") && f !== ".." && !isAbsolute(f) && existsSync(join(dir, f, "package.json")));
}
