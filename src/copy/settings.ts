// A stand-in for the developer's .env, made only when the app can't start without one. It has
// the same names, but no secret of theirs and nothing that points at another machine. Values
// are never shown.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const SECRET = /(SECRET|KEY|TOKEN|PASSWORD|PASSWD|PASS$|SALT|PEPPER|PRIVATE|CREDENTIAL|SIGNATURE|DSN|AUTH$|MNEMONIC|SEED$)/i;
const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/i;

/** Random, in the shape of the original: hex stays hex, digits stay digits, the length stays. */
function standIn(value: string): string {
  const n = Math.max(value.length, 8);
  if (/^0x[0-9a-f]+$/i.test(value)) return `0x${randomBytes(n).toString("hex").slice(0, value.length - 2)}`;
  if (/^[0-9a-f]+$/i.test(value) && /[0-9]/.test(value)) return randomBytes(n).toString("hex").slice(0, value.length);
  return randomBytes(n).toString("base64url").slice(0, n);
}

export interface StandIn {
  text: string;
  /** Names left out because they point at another machine. */
  left: string[];
}

export function filterSettings(text: string): StandIn {
  const out: string[] = [];
  const left: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    const value = m[2]!.replace(/^(["'])(.*)\1.*$/, "$2").replace(/\s+#.*$/, "");
    const say = (v: string) => out.push(`${name}=${/[\s#"'$]/.test(v) ? JSON.stringify(v) : v}`);
    const file = /^(file:|sqlite:(?:\/\/)?)?(.*\.(?:db|sqlite3?|db3))(\?.*)?$/i.exec(value);
    if (value === "") say("");
    // A database file: by name only, so it's a new one in the copy.
    else if (file) say(`${file[1] ?? ""}${/^[a-z]+:\/\//i.test(file[1] ?? "") ? "" : "./"}${basename(file[2]!)}${file[3] ?? ""}`);
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      let host = "";
      try {
        host = new URL(value).hostname;
      } catch {
        // Not an address after all: treated as pointing elsewhere.
      }
      if (LOCAL.test(host) && !SECRET.test(name) && !new URL(value).password) say(value);
      else left.push(name);
    } else if (SECRET.test(name)) say(standIn(value));
    else if (/(HOST|SERVER|ENDPOINT|DOMAIN|BROKER)/i.test(name) && !LOCAL.test(value)) left.push(name);
    else if (/^[^@\s]+@[^@\s]+$/.test(value)) say("sentinly@example.com");
    else if (/^(\/|[A-Za-z]:\\)/.test(value)) left.push(name);
    else say(value);
  }
  return { text: `${out.join("\n")}\n`, left };
}

const NAMES = [".env", ".env.local", ".env.development", ".env.development.local"];

/** Write the stand-ins where the app looks for them, in the copy. False when the project has none. */
export function writeSettings(projectDir: string, copyDir: string, folders: string[]): StandIn[] {
  const made: StandIn[] = [];
  for (const folder of new Set([".", ...folders])) {
    let any = false;
    for (const name of NAMES) {
      const from = join(projectDir, folder, name);
      if (!existsSync(from)) continue;
      any = true;
      const s = filterSettings(readFileSync(from, "utf8"));
      const to = join(copyDir, folder, name);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, s.text, { mode: 0o600 });
      made.push(s);
    }
    // No .env yet: the example says which settings there are.
    const example = [".env.example", ".env.sample", ".env.template"].map((n) => join(projectDir, folder, n)).find((p) => existsSync(p));
    if (!any && example) {
      const s = filterSettings(readFileSync(example, "utf8"));
      writeFileSync(join(copyDir, folder, ".env"), s.text, { mode: 0o600 });
      made.push(s);
    }
  }
  return made;
}
