// What Sentinly has to know to run a project's API by itself: which folder it's in, the
// command that starts it, the kind of database it uses, and the settings that would slow a
// run down. Read from the project's files; nothing is run.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { detect, sourceFiles, sourcesIn, type Detected } from "../commands/init.js";
import { desktopApp, isExample } from "./cant.js";
import { prismaFiles, schemasIn } from "./prisma.js";

export interface ApiProject {
  /** The API's folder, from the project's ("." when it's the project itself). */
  folder: string;
  detected: Detected;
  /** Commands that might start it, best guess first. */
  commands: string[];
  /** What makes the tables of an empty database, when that's a step of its own. */
  prepare?: string;
  /** A database that needs a server of its own, like Postgres: a throwaway file can't stand in for it. */
  serverDatabase?: string;
  /** Settings the copy is started with: rate limits, raised so they don't cut the run short, and paths, at the default they were read with. */
  limits: Record<string, string>;
  /** Every source file's text, by path from the API's folder. */
  sources: Map<string, string>;
  /** What its window opens in, like Electron, when it's a desktop app and starts no other way. */
  desktop?: string;
}

const SKIP = new Set(["node_modules", "dist", "build", "test", "tests", "docs", "sentinly", "coverage", "public", "e2e"]);
const SERVER = ["express", "fastify", "koa", "hono", "@hono/node-server", "restify", "polka", "h3"];

interface Package {
  scripts?: Record<string, string>;
  main?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const readPackage = (dir: string): Package | undefined => {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Package;
  } catch {
    return undefined;
  }
};

/** Folders that hold a package.json, the project first, at most three levels down. */
function packageFolders(dir: string, depth = 0, out: string[] = []): string[] {
  if (existsSync(join(dir, "package.json"))) out.push(dir);
  if (depth === 3) return out;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) packageFolders(path, depth + 1, out);
  }
  return out;
}

/** The clients of databases that run as a server. */
const SERVER_DATABASES: Array<[RegExp, string]> = [
  [/^(pg|postgres|pg-promise|@neondatabase\/serverless|@vercel\/postgres)$/, "Postgres"],
  [/^(mysql|mysql2|mariadb)$/, "MySQL"],
  [/^(mongodb|mongoose)$/, "MongoDB"],
  [/^(mssql|tedious)$/, "SQL Server"],
  [/^(oracledb)$/, "Oracle"],
];

/** The clients of SQLite, which is a file. An app with one of these too lets whoever runs it choose, and most start with the file. */
const FILE_DATABASES = /^(better-sqlite3(-multiple-ciphers)?|sqlite3|sqlite|@[\w-]+\/sqlite3|@libsql\/client|sql\.js)$/;

function serverDatabaseOf(dir: string, pkg: Package): string | undefined {
  const deps = Object.keys(pkg.dependencies ?? {});
  if (deps.some((d) => FILE_DATABASES.test(d))) return schemasIn(dir).find((schema) => schema.server)?.server;
  for (const [name, what] of SERVER_DATABASES) if (deps.some((d) => name.test(d))) return what;
  // Prisma says which in its schema, which can be one file or a folder of them (prisma/schema/).
  return schemasIn(dir).find((schema) => schema.server)?.server;
}

/** Never bun: it doesn't load the guard. npm runs the same scripts, and one that needs Bun is refused (scripts.ts). */
const runnerOf = (dir: string): string => (existsSync(join(dir, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(dir, "yarn.lock")) ? "yarn" : "npm");

/** The scripts that could start it. One that needs a build first goes last. */
function commandsOf(dir: string, pkg: Package): string[] {
  const runner = runnerOf(dir);
  const scripts = pkg.scripts ?? {};
  const names = ["dev", "start", "start:dev", "dev:server", "server", "serve", "api"].filter((n) => scripts[n]);
  const built = (n: string) => /\b(dist|build|\.next|out)\//.test(scripts[n]!);
  const ordered = [...names.filter((n) => !built(n)), ...names.filter(built)];
  const out = ordered.map((n) => `${runner} run ${n}`);
  if (!out.length && pkg.main && existsSync(join(dir, pkg.main))) out.push(`node ${JSON.stringify(pkg.main)}`);
  return out;
}

/** A step that makes the database's tables: the project's own script for it, else Prisma's. */
function prepareOf(dir: string, pkg: Package): string | undefined {
  const scripts = pkg.scripts ?? {};
  const name = ["db:migrate", "migrate", "migrate:deploy", "db:deploy", "db:push", "db:setup", "prisma:migrate", "migrate:latest", "migrate:up", "database:migrate", "database:push", "database:setup"].find((n) => scripts[n]);
  // migrate dev asks questions. What it does without asking is deploy.
  if (name && !/prisma\s+migrate\s+dev/.test(scripts[name]!)) return `${runnerOf(dir)} run ${name}`;
  const schemas = schemasIn(dir);
  if (schemas.length !== 1) return undefined;
  const folder = dirname(schemas[0]!.file);
  const config = [dir, join(dir, ".config")].some((d) => existsSync(d) && readdirSync(d).some((n) => /^prisma(\.config)?\.[cm]?[jt]s$/.test(n)));
  const several = prismaFiles(folder) > 1;
  // In the usual place, or where prisma.config says. Anything else has to be named, a folder of files by the folder.
  const usual = config || (!several && schemas[0]!.file === join(dir, "prisma", "schema.prisma"));
  const at = usual ? "" : ` --schema=${relative(dir, several ? folder : schemas[0]!.file).split(sep).join("/")}`;
  if (/[^\w./=\- ]/.test(at)) return undefined;
  const migrations = [join(folder, "migrations"), join(dirname(folder), "migrations"), join(dir, "prisma", "migrations")].some((p) => existsSync(p));
  return `npx --no-install prisma ${migrations ? "migrate deploy" : "db push"}${at}`;
}

/** Limits read from settings, like WRITE_LIMIT_PER_MINUTE: a number. Only names that say they count requests over time. */
export function rateLimitSettings(code: string): string[] {
  const names = code.match(/\b[A-Z][A-Z0-9_]*\b/g) ?? [];
  return [...new Set(names)].filter((n) => /(LIMIT|THROTTLE|MAX_REQUESTS|REQUESTS)/.test(n) && /(RATE|PER_(SEC|SECOND|MIN|MINUTE|HOUR|DAY)|THROTTLE|MAX_REQUESTS)/.test(n) && !/(WINDOW|_MS$|SECONDS$|MINUTES$|ENABLED|MESSAGE)/.test(n)).sort();
}

/** All the routes it has, with the ones whose full path can't be read. */
const routeCount = (d: Detected) => d.routes.length + (d.hidden?.length ?? 0);

export function findApi(dir: string): ApiProject | undefined {
  let best: { at: string; pkg: Package; detected: Detected; score: number } | undefined;
  for (const at of packageFolders(dir)) {
    const pkg = readPackage(at);
    if (!pkg) continue;
    const deps = Object.keys(pkg.dependencies ?? {});
    const detected = detect(at);
    // An example in a project that has a server of its own says little about the project.
    const score = (SERVER.some((s) => deps.includes(s)) ? 1000 : 0) + routeCount(detected) - (isExample(relative(dir, at).split(sep).join("/")) ? 100_000 : 0);
    if (routeCount(detected) === 0) continue;
    // A deeper folder wins only when it holds the server itself; its parent sees the same routes.
    if (!best || score > best.score) best = { at, pkg, detected, score };
  }
  return best && projectAt(dir, best.at, best.pkg, best.detected);
}

/** Frameworks that answer requests themselves, though their routes aren't written as app.get("/x"). */
const ALSO_SERVES = /^(next|nuxt|astro|@nestjs\/core|@sveltejs\/kit|@remix-run\/.+|@react-router\/(node|serve|dev)|@solidjs\/start|@tanstack\/(react-)?start|@angular\/ssr|@hapi\/hapi|@trpc\/server|@apollo\/server|graphql-yoga|nitropack|elysia|firebase-functions)$/;
/** What a server in another language has in its folder. */
const OTHER_SERVERS = /^(go\.mod|pom\.xml|build\.gradle(\.kts)?|Cargo\.toml|composer\.json|Gemfile|requirements.*\.txt|pyproject\.toml|Pipfile|manage\.py|mix\.exs|deno\.jsonc?|Dockerfile|.+\.(csproj|fsproj|php|rb|go|java|kt|cs|rs|ex))$/;

function filesNear(dir: string, depth = 0, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const path = join(dir, name);
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) out.push(path);
    else if (depth < 3) filesNear(path, depth + 1, out);
  }
  return out;
}

/**
 * A project with no server of its own, so nothing here can answer a request: one on Firebase, where
 * the browser talks to the database and rules decide, or just pages. Undefined with any sign of a server.
 */
export function withoutServer(dir: string): "firebase" | "functions" | "pages" | undefined {
  const files = filesNear(dir);
  const firebase = existsSync(join(dir, "firebase.json")) ? readFileSync(join(dir, "firebase.json"), "utf8") : "";
  const uses = (what: string) => new RegExp(`"${what}"\\s*:`).test(firebase);
  // Its functions are a kind of server, and there's no doubt what they are.
  if (uses("functions")) return "functions";
  if (files.some((f) => OTHER_SERVERS.test(basename(f)))) return undefined;
  // SvelteKit and Nuxt are often listed under devDependencies: the built app doesn't need them.
  const deps = packageFolders(dir).flatMap((at) => {
    const pkg = readPackage(at);
    return Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies });
  });
  if (deps.some((d) => SERVER.includes(d) || ALSO_SERVES.test(d))) return undefined;
  if (sourceFiles(dir).some((f) => /\bcreateServer\s*\(|\b(Bun|Deno)\s*\.\s*serve\s*\(/.test(readFileSync(f, "utf8")))) return undefined;
  if (uses("firestore") || uses("database") || uses("storage") || existsSync(join(dir, "firestore.rules"))) return "firebase";
  return files.some((f) => /\.html?$/i.test(f)) ? "pages" : undefined;
}

/** The project when the developer says which folder it's in. Undefined when no routes are there. */
export function apiIn(dir: string, folder: string): ApiProject | undefined {
  const at = join(dir, folder);
  const detected = detect(at);
  return routeCount(detected) ? projectAt(dir, at, readPackage(at) ?? {}, detected) : undefined;
}

function projectAt(dir: string, at: string, pkg: Package, detected: Detected): ApiProject {
  const sources = sourcesIn(at);
  const code = [...sources.values()].join("\n");
  const serverDatabase = serverDatabaseOf(at, pkg);
  const prepare = prepareOf(at, pkg);
  const commands = commandsOf(at, pkg);
  const desktop = desktopApp(commands, pkg.scripts ?? {});
  return {
    folder: relative(dir, at).split(sep).join("/") || ".",
    detected,
    commands,
    ...(serverDatabase ? { serverDatabase } : {}),
    ...(desktop ? { desktop } : {}),
    ...(prepare ? { prepare } : {}),
    limits: { ...Object.fromEntries(rateLimitSettings(code).map((n) => [n, "1000000"])), ...detected.defaults },
    sources,
  };
}
