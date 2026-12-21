// Running a small Python script with the project's own interpreter, for the
// FastAPI and Django helpers. Only ever reads: it never starts the app's server.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

export class HelperError extends Error {}

const VENVS = [".venv", "venv", "env", ".env"];

/** The project's Python: its virtual environment's when there is one, else python3 or python. */
export function findPython(dir: string): { command: string; relative: string } {
  for (const v of VENVS) {
    for (const bin of [join(v, "bin", "python"), join(v, "Scripts", "python.exe")]) {
      if (existsSync(join(dir, bin))) return { command: resolve(dir, bin), relative: bin.split(sep).join("/") };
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
export function runPython<T>(dir: string, python: string, script: string, args: string[] = [], env: NodeJS.ProcessEnv = process.env): T {
  const run = spawnSync(python, ["-c", script, ...args], { cwd: dir, encoding: "utf8", timeout: 60_000, env });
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
