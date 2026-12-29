// What an AI may get to see of a repo: files Git tracks, and no settings, key files or what Git ignores.
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { withoutKeys } from "./keys.js";

export interface Shared {
  file: string;
  /** With its line numbers, and without the keys Sentinly recognizes. */
  text: string;
}

const SKIP = new Set(["node_modules", ".git", "dist", "build", "out", "vendor", "coverage", "sentinly", ".yarn", ".next"]);
/** Settings and keys, by what such files are called. */
const PRIVATE = /^(\.env.*|.*\.env|\.?(npmrc|netrc|pypirc|htpasswd|pgpass|git-credentials|dockercfg)|.*\.(pem|key|p12|pfx|jks|keystore|ppk|asc|gpg|kdbx|ovpn|crt|cer|der|tfvars|tfstate)|id_(rsa|dsa|ecdsa|ed25519).*|(google-?services?|googleservice-info)\.(json|plist))$/i;
const PRIVATE_WORD = /(^|[-_.])(credentials?|secrets?|service[-_.]?accounts?(key)?|admin[-_.]?sdk|passwords?|private[-_.]?keys?|tokens?)([-_.]|\d|$)/i;
const TEXT = /\.([cm]?[jt]sx?|vue|svelte|rules|json|md|graphql|prisma|sql)$/i;
/** JSON is mostly data and settings. These say how a project is put together. */
const JSON_KNOWN = /^(package|firebase|firestore\.indexes|nest-cli|turbo|nx|lerna|[jt]sconfig(\.[\w-]+)?|(openapi|swagger)([-.]\w+)*|([\w-]+[-.])?schema)\.json$/i;
/** Code that's only there to hold settings. One called tokens.js is code. */
const SETTINGS = /^(env(ironments?)?([-._]\w+)*|([\w-]+[-._])?(secrets?|credentials?|creds|api[-_]?keys?)([-._](local|dev|prod|production|staging|test))?)\.[cm]?[jt]sx?$/i;
/** SQL with an app's data in it, by its name. What's in the others is looked at as well. */
const DUMP = /(^|[-_.\d])(backups?|dumps?|seeds?|seeders?|snapshots?|exports?|fixtures?)([-_.\d]|$)|^(users?|accounts?|customers?|members?|data|db|database|prod|production|staging)\.sql$/i;
const ROWS = /\b(INSERT|REPLACE|MERGE)\s+(\w+\s+){0,2}INTO\b|\bCOPY\b[^;]{0,2000}\bFROM\s+stdin\b|\bIDENTIFIED\s+(WITH|BY)\b|\b(ENCRYPTED\s+)?PASSWORD\s+'/i;
const MOST = 200_000;

/** By its name alone. */
export function mayShare(file: string): boolean {
  const parts = file.split("/");
  const name = parts.at(-1)!;
  // .npmrc.md is what it was before somebody gave it another ending.
  const before = name.split(".").map((_, i, all) => all.slice(0, i + 1).join(".")).slice(1);
  if (!TEXT.test(name) || parts.some((p) => SKIP.has(p) || p.startsWith("."))) return false;
  if ([name, ...before].some((n) => PRIVATE.test(n))) return false;
  if (/\.json$/i.test(name)) return JSON_KNOWN.test(name);
  if (/\.md$/i.test(name)) return !PRIVATE_WORD.test(name);
  if (/\.sql$/i.test(name)) return !DUMP.test(name) && !PRIVATE_WORD.test(name);
  return !SETTINGS.test(name);
}

/** Tracked by Git, and ignored as well: somebody added it before they thought better of it. */
function ignoredIn(root: string): Set<string> | undefined {
  const run = spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "ls-files", "-ci", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return run.status === 0 ? new Set(run.stdout.split("\0").filter(Boolean)) : undefined;
}

/**
 * The files of a copy of the repo that an AI may read, by name. The copy has only what Git tracks.
 * @param root The clone itself, which knows what Git ignores.
 */
export function shareable(root: string, copy: string): Map<string, string> {
  const ignored = ignoredIn(root);
  const out = new Map<string, string>();
  // When Git can't say, nothing goes out.
  if (!ignored) return out;
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (SKIP.has(name)) continue;
      const path = join(dir, name);
      const st = lstatSync(path);
      const file = relative(copy, path).split(sep).join("/");
      if (st.isDirectory()) walk(path);
      // A link would be read as the file it leads to, under a name that says nothing about it.
      else if (st.isFile() && st.size <= MOST && mayShare(file) && !ignored.has(file)) {
        const text = readFileSync(path, "utf8");
        if (!text.includes("\0") && !/-----BEGIN [A-Z ]*PRIVATE KEY/.test(text) && !(/\.sql$/i.test(file) && ROWS.test(text))) out.set(file, text);
      }
    }
  };
  walk(copy);
  return out;
}

const EACH = 60_000;
/** One file as it's sent. Lines keep their numbers, so an answer can say where something is. */
export function shared(file: string, text: string): Shared {
  const all = withoutKeys(text, file).split(/\r?\n/).map((l, i) => `${i + 1}: ${l.length > 400 ? `${l.slice(0, 400)}...` : l}`).join("\n");
  return { file, text: all.length > EACH ? `${all.slice(0, EACH)}\n... (the rest of this file isn't here)` : all };
}

/** The first files that fit, most telling first. */
export function fitting(files: Array<[string, string]>, most = 160_000): Shared[] {
  const out: Shared[] = [];
  let left = most;
  for (const [file, text] of files) {
    const s = shared(file, text);
    if (s.text.length > left) continue;
    left -= s.text.length;
    out.push(s);
  }
  return out;
}
