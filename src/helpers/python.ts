// Running a small Python script with the project's own interpreter, for the
// FastAPI and Django helpers. Only ever reads: it never starts the app's server.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export class HelperError extends Error {}

const VENVS = [".venv", "venv", "env", ".env"];

/**
 * The folder and the ones above it, up to the repository's root (the first with .git) and at
 * most 3 levels up. A backend in a subfolder often keeps its .venv and .env at the root.
 */
export function projectFolders(dir: string): string[] {
  const out = [resolve(dir)];
  for (let i = 0; i < 3 && !existsSync(join(out.at(-1)!, ".git")); i++) {
    const up = dirname(out.at(-1)!);
    if (up === out.at(-1)) break;
    out.push(up);
  }
  return existsSync(join(out.at(-1)!, ".git")) ? out : [out[0]!];
}

/** The project's Python: its virtual environment's when there is one, else python3 or python. */
export function findPython(dir: string): { command: string; relative: string } {
  for (const folder of projectFolders(dir)) {
    for (const v of VENVS) {
      for (const bin of [join(v, "bin", "python"), join(v, "Scripts", "python.exe")]) {
        if (existsSync(join(folder, bin))) return { command: resolve(folder, bin), relative: relative(dir, join(folder, bin)).split(sep).join("/") };
      }
    }
  }
  for (const name of ["python3", "python"]) {
    if (spawnSync(name, ["--version"], { encoding: "utf8" }).status === 0) return { command: name, relative: name };
  }
  throw new HelperError("No Python found: make a virtual environment (.venv) or put python3 on the PATH.");
}

/** The project's own .py files, without virtual environments, caches or node_modules. */
export function pythonFiles(dir: string, depth = 4): string[] {
  const out: string[] = [];
  const walk = (d: string, left: number) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".") || VENVS.includes(name) || ["node_modules", "__pycache__", "site-packages", "migrations"].includes(name)) continue;
      const p = join(d, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (left > 0) walk(p, left - 1);
      } else if (name.endsWith(".py")) out.push(p);
    }
  };
  walk(dir, depth);
  return out.sort();
}

/** "app/main.py" → "app.main". */
export function moduleOf(dir: string, file: string): string {
  return relative(dir, file).replace(/\.py$/, "").split(sep).join(".");
}

export const read = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** Run a script with the project's Python, in the project folder, and read the JSON it prints last. */
export function runPython<T>(dir: string, python: string, script: string, args: string[] = [], env: NodeJS.ProcessEnv = process.env, input?: string): T {
  // Anything secret (like test passwords) goes in on stdin, never as an argument other programs can see.
  const run = spawnSync(python, ["-c", script, ...args], { cwd: dir, encoding: "utf8", timeout: 60_000, env, ...(input === undefined ? {} : { input }) });
  if (run.error) throw new HelperError(`Couldn't run ${python}: ${run.error.message}`);
  if (run.status !== 0) {
    const last = (run.stderr || run.stdout).trim().split("\n").slice(-3).join(" ");
    throw new HelperError(`The project's Python stopped with an error: ${last}`);
  }
  const line = run.stdout.trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(line) as T;
  } catch {
    throw new HelperError("The project's Python didn't print what the helper expected.");
  }
}

/** Settings that usually name the app's database, in the environment or a .env file. */
const DB_SETTING = /^(DATABASE_URL|[A-Z0-9_]+_DATABASE_URL|SQLALCHEMY_DATABASE_URI|DB_HOST|DATABASE_HOST|PGHOST|PGHOSTADDR|POSTGRES_HOST|MYSQL_HOST|MONGO_URL|MONGO_URI|MONGODB_URI|MONGODB_URL)$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** A KEY=value .env file, without running anything in it. */
function readDotEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of read(file).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

/**
 * The hosts a setting points to: a URL's host(s), plus any host= or hostaddr= in its query
 * (libpq connects there, ahead of or instead of the host part), or the value itself.
 * Empty when it's a local file or socket.
 */
export function hostsOf(value: string): string[] {
  const v = value.trim();
  if (!v || /^sqlite/i.test(v)) return [];
  const list = (part: string) =>
    part
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean)
      .map((h) => (h.startsWith("[") ? h.slice(0, h.indexOf("]") + 1) : h.replace(/:\d+$/, "")))
      .filter((h) => !h.startsWith("/"));
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#]*)[^?#]*(?:\?([^#]*))?/i.exec(v);
  if (!url) return list(v);
  const out = list(decodeURIComponent(url[1]!));
  for (const pair of (url[2] ?? "").split("&")) {
    const [k, val] = pair.split("=");
    if (val !== undefined && /^(host|hostaddr)$/i.test(decodeURIComponent(k!))) out.push(...list(decodeURIComponent(val.replace(/\+/g, " "))));
  }
  return out;
}

export const isLocalHost = (host: string): boolean => LOCAL_HOSTS.has(host.toLowerCase()) || host.startsWith("/");

/**
 * Before a helper runs the app's own code (an import can open its database), look at the
 * usual database settings in the environment and the project's .env files. Returns why the
 * helper must not run, when one points at another machine.
 */
export function remoteDatabaseSetting(dir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const sources: Array<[string, Record<string, string | undefined>]> = [
    ["the environment", env],
    ...projectFolders(dir).flatMap((folder) =>
      [".env", ".env.local", ".env.development"]
        .map((f) => join(folder, f))
        .filter((f) => existsSync(f))
        .map((f) => [relative(dir, f).split(sep).join("/"), readDotEnv(f)] as [string, Record<string, string>]),
    ),
  ];
  for (const [where, values] of sources) {
    for (const [key, value] of Object.entries(values)) {
      if (!DB_SETTING.test(key) || !value) continue;
      const remote = hostsOf(value).find((h) => !isLocalHost(h));
      if (remote) return `${key} in ${where} points to ${remote}, not this machine, and reading the app would load its code, which can connect to it`;
    }
  }
  return undefined;
}
