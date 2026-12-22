// Prisma in the throwaway copy. Its generated client remembers where the database is from the
// place it was generated in, and native code opens it. So the copy gets a client of its own,
// generated in the copy (copy.ts copies the package instead of linking it), and Sentinly makes
// sure of where it points before anything is started. When it can't, nothing is started.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { redact } from "../secrets.js";
import { realpath } from "./folder.js";

interface Package {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const readJson = (path: string): Package | undefined => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Package;
  } catch {
    return undefined;
  }
};

const SERVERS: Record<string, string> = { postgresql: "Postgres", postgres: "Postgres", cockroachdb: "CockroachDB", mysql: "MySQL", mongodb: "MongoDB", sqlserver: "SQL Server" };

export interface PrismaSchema {
  /** The file with the datasource in it. */
  file: string;
  provider?: string;
  /** The database's name for people when it's a server, like Postgres. */
  server?: string;
  /** Where the database is: written out, or the setting that says. */
  url?: { text: string } | { setting: string };
  /** Where each client is generated to, when the schema says. */
  outputs: Array<string | undefined>;
}

export function readSchema(file: string): PrismaSchema | undefined {
  const text = readFileSync(file, "utf8");
  const block = /(?:^|\n)\s*datasource\s+\w+\s*\{([\s\S]*?)\n?\s*\}/.exec(text)?.[1];
  if (block === undefined) return undefined;
  const provider = /(?:^|\n)\s*provider\s*=\s*"(\w+)"/.exec(block)?.[1];
  const url = /(?:^|\n)\s*url\s*=\s*(?:env\(\s*"([^"]+)"\s*\)|"([^"]*)")/.exec(block);
  const outputs = [...text.matchAll(/(?:^|\n)\s*generator\s+\w+\s*\{([\s\S]*?)\n?\s*\}/g)]
    .filter((g) => /provider\s*=\s*"prisma-client(-js)?"/.test(g[1]!))
    .map((g) => /(?:^|\n)\s*output\s*=\s*"([^"]+)"/.exec(g[1]!)?.[1]);
  return {
    file,
    ...(provider ? { provider } : {}),
    ...(provider && provider !== "sqlite" ? { server: SERVERS[provider] ?? provider } : {}),
    ...(url ? { url: url[1] ? { setting: url[1] } : { text: url[2]! } } : {}),
    outputs,
  };
}

/** The project's schemas, leaving out the copy Prisma keeps next to a client it generated. */
export function schemasIn(dir: string, out: PrismaSchema[] = [], depth = 0): PrismaSchema[] {
  if (depth > 6 || !existsSync(dir)) return out;
  const entries = readdirSync(dir, { withFileTypes: true });
  const generated = entries.some((e) => /^(query_engine|libquery_engine|query_compiler|runtime$)/.test(e.name));
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && !e.name.startsWith(".")) schemasIn(path, out, depth + 1);
    } else if (!generated && e.name.endsWith(".prisma")) {
      const schema = readSchema(path);
      if (schema) out.push(schema);
    }
  }
  return out;
}

/** How many .prisma files are in a folder. More than one make up one schema, named by its folder. */
export const prismaFiles = (folder: string): number => readdirSync(folder, { recursive: true }).filter((f) => String(f).endsWith(".prisma")).length;

/** The API's package and every package of the same workspace it uses. */
function packagesOf(api: string, root: string): string[] {
  const out: string[] = [];
  const queue = [api, root];
  while (queue.length) {
    const dir = queue.shift()!;
    if (out.includes(dir)) continue;
    const pkg = readJson(join(dir, "package.json"));
    if (!pkg) continue;
    out.push(dir);
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
      for (let at = dir; ; at = dirname(at)) {
        const path = join(at, "node_modules", name);
        if (existsSync(path)) {
          const real = realpath(path);
          if (real.startsWith(root + sep) && !relative(root, real).split(sep).includes("node_modules")) queue.push(real);
          break;
        }
        if (at === root || dirname(at) === at) break;
      }
    }
  }
  return out;
}

const find = (from: string, name: string): string | undefined => {
  try {
    return realpath(createRequire(join(from, "x.js")).resolve(name));
  } catch {
    return undefined;
  }
};

/** Prisma is there, and Sentinly can't be sure where its database is. The message says why. */
export class PrismaError extends Error {}

export interface ReadyPrisma {
  /** The settings that put its database in the copy. */
  env: Record<string, string>;
  /** Makes the tables of the empty database, for a schema in another package of the workspace. */
  tables?: { command: string[]; cwd: string; says: string };
}

/**
 * Make sure of Prisma, when the app uses it: one schema, on a SQLite file, and a client that was
 * generated in the copy. Returns what the copy needs for it, or undefined
 * when the app has no Prisma. `run` gives the guarded environment for a command in the copy.
 */
export function readyPrisma(copy: { temp: string; root: string; api: string }, given: Record<string, string>, guarded: (env: Record<string, string>) => NodeJS.ProcessEnv): ReadyPrisma | undefined {
  const packages = packagesOf(copy.api, copy.root);
  const uses = packages.filter((dir) => {
    const pkg = readJson(join(dir, "package.json"));
    return Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies }).some((d) => d === "@prisma/client" || d === "prisma");
  });
  if (!uses.length) return undefined;
  const stop = (why: string): never => {
    throw new PrismaError(`Your app uses Prisma, and Sentinly can't be sure its copy would leave your own database alone: ${why}`);
  };
  const inCopy = (path: string) => path === copy.temp || path.startsWith(copy.temp + sep);

  const schemas = [...new Map(packages.flatMap((dir) => schemasIn(dir)).map((s) => [s.file, s])).values()];
  if (schemas.length !== 1) stop(schemas.length ? `it has ${schemas.length} schemas (${schemas.map((s) => relative(copy.root, s.file).split(sep).join("/")).join(", ")})` : "it has no schema.prisma that Sentinly could find");
  const schema = schemas[0]!;
  const folder = dirname(schema.file);
  if (schema.server) stop(`it keeps its data in ${schema.server}, not in a file`);
  if (schema.provider !== "sqlite") stop("its schema doesn't say which kind of database it uses");

  // The setting that says where the database is wins over any .env, so it's always the copy's own.
  const env: Record<string, string> = {};
  const config = ["ts", "mts", "cts", "js", "mjs", "cjs"].flatMap((x) => uses.flatMap((d) => [join(d, `prisma.config.${x}`), join(d, ".config", `prisma.${x}`)])).find((p) => existsSync(p));
  const configured = config && /\burl\s*:\s*(?:env\(\s*["']([^"']+)["']|process\.env\.(\w+)|process\.env\[\s*["']([^"']+)["']|["'`]([^"'`]*)["'`])/.exec(readFileSync(config, "utf8"));
  const settings = [schema.url && "setting" in schema.url ? schema.url.setting : undefined, configured ? (configured[1] ?? configured[2] ?? configured[3]) : undefined].filter((n): n is string => Boolean(n));
  const written = [schema.url && "text" in schema.url ? schema.url.text : undefined, configured ? configured[4] : undefined].filter((n): n is string => n !== undefined);
  if (!settings.length && !written.length) stop(config ? "its prisma.config doesn't say plainly where the database is" : "its schema doesn't say where the database is");
  for (const url of written) {
    const path = /^file:([^?#]*)/.exec(url)?.[1];
    const from = [folder, copy.api, copy.root, ...(config ? [dirname(config)] : [])];
    if (path === undefined || !from.every((d) => inCopy(resolve(d, path)))) stop(`its database is at a fixed place, ${url}`);
  }
  const data = join(copy.temp, "prisma-data");
  mkdirSync(data, { recursive: true });
  for (const name of settings) if (!given[name]) env[name] = `file:${join(data, "sentinly.db").split(sep).join("/")}`;

  for (const output of schema.outputs) {
    if (output && !inCopy(resolve(folder, output))) stop(`its client is generated outside the project, at ${output}`);
  }
  const cli = [folder, ...uses].map((d) => find(d, "prisma/package.json")).find(Boolean);
  if (!cli) stop("the prisma package isn't installed, so a client can't be made for the copy");
  const bin = (JSON.parse(readFileSync(cli!, "utf8")) as { bin?: string | { prisma?: string } }).bin;
  const script = join(dirname(cli!), typeof bin === "string" ? bin : (bin?.prisma ?? "build/index.js"));
  // Several .prisma files in the folder make up one schema.
  const at = `--schema=${prismaFiles(folder) > 1 ? folder : schema.file}`;
  const args = [script, "generate", at];
  const cwd = config ? dirname(config) : (uses.find((d) => folder.startsWith(d + sep)) ?? copy.api);
  const made = spawnSync("node", args, { cwd, env: guarded({ ...given, ...env }), encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
  if (made.status !== 0) {
    const tail = redact(`${made.stdout ?? ""}${made.stderr ?? ""}`.trim().split("\n").slice(-6).join("\n"));
    stop(`making a client for the copy didn't work${tail ? `:\n${tail}` : ""}`);
  }

  // Every client the app could load has to be the copy's own, and to look for its database there.
  if (schema.outputs.some((o) => !o)) {
    for (const dir of uses) {
      const client = find(dir, "@prisma/client/package.json") ?? find(dir, "@prisma/client");
      if (!client) continue;
      const generated = find(dirname(client), ".prisma/client/package.json") ?? find(dirname(client), ".prisma/client");
      if (!inCopy(client) || !generated || !inCopy(generated)) stop("its client would be the one in your own node_modules");
      const code = join(dirname(generated!), "index.js");
      const back = existsSync(code) ? /"relativePath":\s*("(?:[^"\\]|\\.)*")/.exec(readFileSync(code, "utf8"))?.[1] : undefined;
      if (back && resolve(dirname(generated!), JSON.parse(back) as string) !== folder) stop("its client wasn't made for the copy");
    }
  }
  // With the schema in the API's own package, project.ts has found what makes the tables.
  if (folder.startsWith(copy.api + sep)) return { env };
  const migrated = [folder, dirname(folder)].some((d) => existsSync(join(d, "migrations")));
  const how = migrated ? ["migrate", "deploy"] : ["db", "push"];
  return { env, tables: { command: ["node", script, ...how, at], cwd, says: `prisma ${how.join(" ")}, for ${relative(copy.root, schema.file).split(sep).join("/")}` } };
}
