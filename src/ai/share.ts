// What an AI may get to see of a repo: files Git tracks, and never settings, keys or what Git ignores.
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { isSecretName, looksSecret } from "../firebase/hidden.js";

export interface Shared {
  file: string;
  /** With its line numbers, and with keys taken out. */
  text: string;
}

const SKIP = new Set(["node_modules", ".git", "dist", "build", "out", "vendor", "coverage", "sentinly", ".yarn", ".next"]);
/** Settings and keys, by what such files are called. */
const PRIVATE = /^(\.env.*|.*\.env|\.?(npmrc|netrc|pypirc|htpasswd|pgpass|git-credentials|dockercfg)|.*\.(pem|key|p12|pfx|jks|keystore|ppk|asc|gpg|kdbx|ovpn|crt|cer|der|tfvars|tfstate)|id_(rsa|dsa|ecdsa|ed25519).*|(google-?services?|googleservice-info)\.(json|plist))$/i;
const PRIVATE_WORD = /(^|[-_.])(credentials?|secrets?|service[-_.]?accounts?(key)?|admin[-_.]?sdk|passwords?|private[-_.]?keys?|tokens?)([-_.]|\d|$)/i;
const DATA = /\.(json|ya?ml|toml|ini|cfg|conf|properties|txt|csv|xml|plist)$/i;
const TEXT = /\.([cm]?[jt]sx?|vue|svelte|rules|json|md|graphql|prisma|sql)$/i;
const LOCK = /^(package-lock|npm-shrinkwrap|pnpm-lock|composer)\b/;
const MOST = 200_000;

/** By its name alone. A file of code called tokens.js is code. */
export function mayShare(file: string): boolean {
  const name = posix.basename(file);
  return TEXT.test(name) && !LOCK.test(name) && !PRIVATE.test(name) && !(DATA.test(name) && PRIVATE_WORD.test(name)) && !file.split("/").some((p) => SKIP.has(p) || /^\.(ssh|aws|gnupg|kube|docker)$/.test(p));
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
        if (!text.includes("\0") && !/-----BEGIN [A-Z ]*PRIVATE KEY/.test(text)) out.set(file, text);
      }
    }
  };
  walk(copy);
  return out;
}

const HIDDEN = "[hidden]";
const KEYS = /\b(?:(?:sk|pk|rk)_(?:live|test)_\w{8,}|whsec_\w{8,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[abprs]-[\w-]{10,}|AIza[\w-]{20,}|AKIA[A-Z0-9]{12,}|SG\.[\w-]{12,}[\w.-]*|sk-[\w-]{16,}|eyJ[\w-]{8,}\.[\w-]{8,}[\w.-]*)|(?<=:\/\/)[^\s/:@"'`]+:[^\s/@"'`]+(?=@)/g;
const NAMED = /((?:["'`]?)([A-Za-z_$][\w$.-]*)(?:["'`]?)\s*(?::\s*(?:string\s*=\s*)?|=>?\s*|\|\|\s*|\?\?\s*))(["'`])((?:(?!\3)[^\\\n]|\\.)*)\3/g;

/** The same code without the keys and passwords people write into it. */
export function withoutKeys(text: string): string {
  return text
    .replace(KEYS, HIDDEN)
    .replace(NAMED, (all, before: string, name: string, quote: string, value: string) => (value && !value.includes(HIDDEN) && (looksSecret(value) || (isSecretName(name.split(".").at(-1)!) && value.length > 3 && !/\s|^\$\{/.test(value))) ? `${before}${quote}${HIDDEN}${quote}` : all));
}

const EACH = 60_000;
/** One file as it's sent. Lines keep their numbers, so an answer can say where something is. */
export function shared(file: string, text: string): Shared {
  const all = withoutKeys(text).split(/\r?\n/).map((l, i) => `${i + 1}: ${l.length > 400 ? `${l.slice(0, 400)}...` : l}`).join("\n");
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
