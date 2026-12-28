// What each route expects in its request body, without asking the developer.
// - The app's own zod schemas, loaded inside the throwaway copy and described exactly.
// - Else the field names the handler takes from req.body.
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync, rmSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import type { Schema } from "../actions/types.js";
import type { ApiProject } from "./project.js";
import { readApp } from "./routes.js";
import { copyEnv, type CopyFiles } from "./copy.js";
import { followed, validatorSchema } from "./follow.js";

export interface RouteBody {
  /** From a schema: exact. From the handler: names only, so values are guesses. */
  from: "schema" | "handler";
  schema: Schema;
}

/** Each route's own part of the source: from its declaration to the next one's. */
export function handlersOf(sources: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  const { routes } = readApp(sources);
  // A router mounted in two places has each of its routes twice, at the same place in the code.
  const starts = new Map<string, number[]>();
  for (const r of routes) starts.set(r.file, [...(starts.get(r.file) ?? []), r.at]);
  for (const list of starts.values()) list.sort((a, b) => a - b);
  for (const r of routes) {
    const key = `${r.method} ${r.path}`;
    if (!out.has(key)) out.set(key, sources.get(r.file)!.slice(r.at, starts.get(r.file)!.find((at) => at > r.at)));
  }
  return out;
}

/** The field names a handler takes: const { text, rating } = req.body, or req.body.text. */
export function fieldsFromHandler(handler: string, code = ""): string[] {
  const body = String.raw`(?:req|request|ctx\.request|c\.req|ctx)\s*\.\s*body`;
  const names = new Set<string>();
  for (const m of handler.matchAll(new RegExp(String.raw`(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:\(?\s*(?:await\s+)?)${body}`, "g"))) {
    for (const part of m[1]!.split(",")) {
      const name = /^\s*([A-Za-z_$][\w$]*)/.exec(part)?.[1];
      if (name) names.add(name);
    }
  }
  // const body = req.body ?? {}; then body.text
  const held = [...handler.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:[^=]+)?\s*=\s*${body}`, "g"))].map((m) => m[1]!);
  for (const source of [body, ...held.map((h) => String.raw`\b${h}`)]) {
    for (const m of handler.matchAll(new RegExp(String.raw`${source}\s*\??\.\s*([A-Za-z_$][\w$]*)`, "g"))) names.add(m[1]!);
  }
  for (const h of held) {
    for (const m of handler.matchAll(new RegExp(String.raw`\{([^}]*)\}\s*=\s*${h}\b`, "g"))) {
      for (const part of m[1]!.split(",")) {
        const name = /^\s*([A-Za-z_$][\w$]*)/.exec(part)?.[1];
        if (name) names.add(name);
      }
    }
  }
  // validateBooking(req.body, …): the fields that function takes from its first parameter.
  for (const m of handler.matchAll(new RegExp(String.raw`\b([A-Za-z_$][\w$]*)\s*\(\s*${body}`, "g"))) {
    const made = new RegExp(String.raw`(?:function\s+${m[1]!.replace(/\$/g, "\\$")}\s*\(|(?:const|let|var)\s+${m[1]!.replace(/\$/g, "\\$")}\s*=\s*(?:async\s*)?\(?)\s*([A-Za-z_$][\w$]*)`).exec(code);
    if (!made) continue;
    const start = made.index + made[0].length;
    const end = /\n\}/.exec(code.slice(start))?.index ?? 3000;
    const text = code.slice(start, start + end);
    for (const f of text.matchAll(new RegExp(String.raw`\b${made[1]}\s*\??\.\s*([A-Za-z_$][\w$]*)`, "g"))) names.add(f[1]!);
    for (const f of text.matchAll(new RegExp(String.raw`["']([a-z_][A-Za-z0-9_]*)["']\s+in\s+${made[1]}\b`, "g"))) names.add(f[1]!);
  }
  return [...names].filter((n) => !["length", "toString", "hasOwnProperty"].includes(n));
}

/** Values the code compares a field with, like ["read", "write"].includes(scope) or CHECK (scope IN ('read', 'write')). */
export function valuesInCode(field: string, handler: string, code: string): string[] {
  const f = field.replace(/\$/g, "\\$");
  const words = (list: string) => [...list.matchAll(/["']([^"']{1,40})["']/g)].map((m) => m[1]!);
  const lists = [
    ...[...handler.matchAll(new RegExp(String.raw`\[([^\]]+)\]\s*\.\s*includes\(\s*(?:\w+\s*\.\s*)*${f}\s*\)`, "g"))].map((m) => words(m[1]!)),
    ...[...code.matchAll(new RegExp(String.raw`\b${f}\b["\x60]?\s+IN\s*\(([^)]+)\)`, "gi"))].map((m) => words(m[1]!)),
    // Not typeof hours !== "number": that's its type (see typeInCode).
    [...handler.matchAll(new RegExp(String.raw`(?<!typeof\s+(?:[\w$]+\s*\??\.\s*)*)\b${f}\s*[!=]==?\s*["']([^"']{1,40})["']`, "g"))].map((m) => m[1]!),
  ];
  return [...new Set(lists.find((l) => l.length))];
}

/** The type the code checks a field for: typeof hours !== "number", Number.isInteger(body.seats), Array.isArray(tags). */
export function typeInCode(field: string, handler: string, code: string): string | undefined {
  const at = String.raw`(?:[\w$]+\s*\??\.\s*)*${field.replace(/\$/g, "\\$")}\b`;
  for (const text of [handler, code]) {
    const named = new RegExp(String.raw`typeof\s+${at}\s*[!=]==?\s*["'](string|number|boolean)["']`).exec(text)?.[1];
    if (named) return named;
    if (new RegExp(String.raw`Number\s*\.\s*(?:isInteger|isFinite|isSafeInteger)\s*\(\s*${at}\s*\)`).test(text)) return "integer";
    if (new RegExp(String.raw`Array\s*\.\s*isArray\s*\(\s*${at}\s*\)`).test(text)) return "array";
  }
  return undefined;
}

/** Top-level names in a module that could hold a schema. */
function topLevelNames(code: string): string[] {
  return [...code.matchAll(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=/gm)].map((m) => m[1]!);
}

const TAG = "sentinly_schemas";

/**
 * Every named zod schema in the project, as JSON Schema. Each module that mentions zod is
 * loaded from a second file next to it (in the copy) that also exports its private names.
 */
function zodSchemas(files: CopyFiles, project: ApiProject): Record<string, Schema> {
  const at = resolve(files.dir, project.folder);
  if (!existsSync(join(at, "node_modules", "zod")) && !existsSync(join(files.dir, "node_modules", "zod"))) return {};
  const made: string[] = [];
  try {
    for (const [name, code] of project.sources) {
      // A module that starts the server isn't one to load.
      if (!/\bzod\b/.test(code) || /\.listen\s*\(/.test(code) || !/\.(ts|mts|cts|js|mjs|cjs)$/.test(name)) continue;
      const esm = /^\s*(import|export)\b/m.test(code);
      const names = topLevelNames(code);
      if (!names.length) continue;
      const ext = extname(name);
      const target = join(at, `${name.slice(0, -ext.length)}.${TAG}${ext}`);
      if (!existsSync(dirname(target))) continue;
      const extra = esm ? `export { ${names.map((n) => `${n} as sentinly_${n}`).join(", ")} };` : names.map((n) => `try { module.exports.sentinly_${n} = ${n}; } catch {}`).join("\n");
      writeFileSync(target, `${code}\n;${extra}\n`);
      made.push(target);
    }
    if (!made.length) return {};
    const script = join(at, `.${TAG}.mjs`);
    writeFileSync(script, READER);
    made.push(script);
    // The app's own loader, when plain Node can't read its files.
    const tsx = [at, files.dir].map((d) => join(d, "node_modules", ".bin", "tsx")).find((p) => existsSync(p));
    const env = { ...copyEnv(files, 1, project.limits), SENTINLY_MODULES: JSON.stringify(made.slice(0, -1)) };
    const attempts: Array<[string, string[]]> = [["node", [script]], ...(tsx ? [[tsx, [script]] as [string, string[]]] : [])];
    let best: Record<string, Schema> = {};
    for (const [command, args] of attempts) {
      const run = spawnSync(command, args, { cwd: at, env, encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
      const line = run.stdout?.split("\n").find((l) => l.startsWith("SENTINLY "));
      const got = line ? (JSON.parse(line.slice(9)) as Record<string, Schema>) : {};
      if (Object.keys(got).length > Object.keys(best).length) best = got;
    }
    return best;
  } finally {
    for (const f of made) rmSync(f, { force: true });
  }
}

const READER = String.raw`
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const out = {};
let zod;
const require = createRequire(pathToFileURL(process.cwd() + "/x.js"));
for (const name of ["zod", "zod/v4"]) {
  try { const z = require(name); if ((z.z ?? z).toJSONSchema) { zod = z.z ?? z; break; } } catch {}
}
for (const file of JSON.parse(process.env.SENTINLY_MODULES)) {
  let m;
  try { m = await import(pathToFileURL(file).href); } catch { continue; }
  const all = { ...(m.default && typeof m.default === "object" ? m.default : {}), ...m };
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith("sentinly_") || !value || typeof value !== "object" || typeof value.safeParse !== "function") continue;
    try {
      const schema = zod.toJSONSchema(value, { io: "input", unrepresentable: "any", reused: "inline" });
      if (schema && schema.type === "object") out[key.slice(9)] = schema;
    } catch {}
  }
}
process.stdout.write("\nSENTINLY " + JSON.stringify(out) + "\n");
process.exit(0);
`;

/** The body of every route that has one, by "METHOD /path". */
export function routeBodies(files: CopyFiles, project: ApiProject): Map<string, RouteBody> {
  const schemas = zodSchemas(files, project);
  const names = Object.keys(schemas);
  const out = new Map<string, RouteBody>();
  const code = [...project.sources.values()].join("\n");
  const fileOf = new Map(readApp(project.sources).routes.map((r) => [`${r.method} ${r.path}`, r.file]));
  for (const [route, own] of handlersOf(project.sources)) {
    if (/^(GET|DELETE) /.test(route)) continue;
    const handler = [own, ...followed(own, fileOf.get(route) ?? "", project.sources)].join("\n");
    // The schema named with req.body on the same line first, then any the handler names.
    const lines = handler.split("\n");
    const used = (text: string) => names.find((n) => new RegExp(String.raw`(?<![\w$.])${n.replace(/\$/g, "\\$")}(?![\w$])`).test(text));
    const named = used(lines.filter((l) => /\bbody\b/.test(l)).join("\n")) ?? used(own) ?? used(handler);
    if (named) {
      out.set(route, { from: "schema", schema: schemas[named]! });
      continue;
    }
    const rules = validatorSchema(handler);
    const fields = [...new Set([...Object.keys(rules?.properties ?? {}), ...fieldsFromHandler(handler, code)])];
    if (!fields.length) continue;
    const about = (f: string): Schema => {
      const type = typeInCode(f, handler, code);
      const values = valuesInCode(f, handler, code);
      return rules?.properties?.[f] ?? { ...(type ? { type } : {}), ...(values.length ? { enum: values } : {}) };
    };
    out.set(route, { from: "handler", schema: { type: "object", properties: Object.fromEntries(fields.map((f) => [f, about(f)])), required: rules ? [...(rules.required ?? []), ...fields.filter((f) => !rules.properties![f])] : fields } });
  }
  return out;
}
