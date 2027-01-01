// How an app gets its users when nobody can sign up by themselves: the first account is made once, by
// a setup page, by settings the app starts with, or it comes with the app. It's the admin, who then
// makes everybody else's. Read from the code; nothing is run.
import { handlersOf, fieldsFromHandler } from "./bodies.js";
import { followed } from "./follow.js";
import type { ApiProject } from "./project.js";
import { readApp } from "./routes.js";
import type { Route } from "../commands/init.js";

/** A field that holds a password, in the languages people write their code in. */
export const PASSWORD_FIELD = /pass(?!port|enger|ive|ed|age|es)|^pwd$|senha|contrase(n|ñ)a|^clave$|passwort|kennwort|mot_?de_?passe|wachtwoord|^parola$|has[lł]o/i;
/** One that says who it is. */
export const WHO_FIELD = /^(e-?mail|email_?address|correo|courriel)$|^(user_?name|login|identifier|usuario|usuário|utilisateur|benutzer(name)?|gebruikersnaam)$/i;
export const MAIL_FIELD = /mail|correo|courriel/i;

export interface FirstSettings {
  /** What the app reads who its first admin is from, like ADMIN_EMAIL, and what goes in each. */
  values: Record<string, string>;
}

export interface People {
  /** Routes that make the very first account, like POST /setup. */
  setup: Route[];
  /** Routes that make an account for somebody else, like POST /admin/users. */
  add: Route[];
  settings?: FirstSettings;
  /** Passwords of accounts that come with the app, as its code has them. */
  builtIn: string[];
}

const lastWords = (path: string) => path.split("/").filter((s) => s && !s.startsWith("{")).slice(-2);
const SETUP = /^(set-?up|first-?(run|user|admin|time)(-?set-?up)?|initiali[sz]e|init(ial)?(-?(set-?up|admin|user))?|bootstrap|onboard(ing)?|install|(create|register|make)-?(the-?)?(first-?)?(admin|owner)|claim)$/i;
const USERS = /^((add|create|new|invite)-?)?(users?|accounts?|members?|people|persons?|staff|employees?|team|usuarios|utilisateurs|benutzer)$/i;
/** What takes a password too, and makes no account. */
const NOT_AN_ACCOUNT = /log-?in|log-?out|sign-?(in|out)|session|token|reset|forgot|recover|change|verify|confirm|2fa|mfa|totp|otp|webauthn|passkey|unlock|test|import|export|smtp|webhook|settings/i;

/** The fields each write takes, as far as its handler says. */
function fieldsOf(project: Pick<ApiProject, "sources">): Map<string, string[]> {
  const code = [...project.sources.values()].join("\n");
  const files = new Map(readApp(project.sources).routes.map((r) => [`${r.method} ${r.path}`, r.file]));
  return new Map([...handlersOf(project.sources)].filter(([route]) => route.startsWith("POST ")).map(([route, own]) => [route, fieldsFromHandler([own, ...followed(own, files.get(route) ?? "", project.sources)].join("\n"), code)]));
}

/** ADMIN_EMAIL with ADMIN_PASSWORD, or INITIAL_ADMIN_USERNAME with INITIAL_ADMIN_PASSWORD: who the app's first admin is. */
export function firstSettings(code: string): FirstSettings | undefined {
  const names = new Set(code.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? []);
  for (const password of [...names].sort()) {
    const m = /^((?:[A-Z0-9]+_)*(?:ADMIN|ROOT|OWNER|SUPERUSER|SUPER_ADMIN)(?:_USER)?)_(?:PASSWORD|PASS|PWD)$/.exec(password);
    if (!m) continue;
    const beside = (ends: RegExp) => [...names].filter((n) => n.startsWith(`${m[1]}_`) && ends.test(n.slice(m[1]!.length + 1)));
    const mail = beside(/^(E?MAIL|EMAIL_ADDRESS)$/);
    const name = beside(/^(USER|USERNAME|LOGIN|NAME)$/);
    // ROOT_USER with ROOT_PASSWORD is how some write it.
    if (!mail.length && !name.length) continue;
    return { values: { ...Object.fromEntries(mail.map((n) => [n, "{email}"])), ...Object.fromEntries(name.map((n) => [n, "{username}"])), [password]: "{password}" } };
  }
  return undefined;
}

/** What the code hashes as a password though it's written right there, like bcrypt.hashSync("admin", 10). */
export function builtInPasswords(code: string): string[] {
  const all = [...code.matchAll(/\b(?:\w*[hH]ash\w*|\w*[sS]crypt\w*|argon2\w*|md5|sha\d+)\s*\(\s*(["'`])([^"'`$\\\n]{3,64})\1/g)].map((m) => m[2]!);
  return [...new Set(all)].filter((p) => !/^(sha-?\d.*|md5|hex|utf-?8|base64(url)?|ripemd\d+|blake2\w*|scrypt|bcrypt|argon2\w*)$/i.test(p)).slice(0, 5);
}

const known = new WeakMap<object, People>();
export function peopleOf(project: Pick<ApiProject, "sources" | "detected">): People {
  const before = known.get(project);
  if (before) return before;
  const { routes, login } = project.detected;
  const fields = fieldsOf(project);
  const code = [...project.sources.values()].join("\n");
  const takes = (r: Route) => fields.get(`POST ${r.path}`) ?? [];
  const hasPassword = (r: Route) => takes(r).some((f) => PASSWORD_FIELD.test(f));
  const named = (r: Route) => takes(r).some((f) => WHO_FIELD.test(f));
  const posts = routes.filter((r) => r.method === "POST" && !r.path.includes("{") && r !== login);
  const word = (r: Route, re: RegExp) => lastWords(r.path).some((w) => re.test(w));
  const setup = posts.filter((r) => re(SETUP, r) && !NOT_AN_ACCOUNT.test(r.path.replace(/\/auth\b/i, "")) && hasPassword(r) && named(r));
  // By what it takes, whatever it's called. Or by its name, when the code doesn't say what it takes.
  const add = posts.filter((r) => !setup.includes(r) && !NOT_AN_ACCOUNT.test(r.path.split("/").slice(-2).join("/")) && (hasPassword(r) ? named(r) : !takes(r).length && USERS.test(lastWords(r.path).at(-1) ?? "")));
  add.sort((a, b) => Number(word(b, USERS)) - Number(word(a, USERS)) || Number(hasPassword(b)) - Number(hasPassword(a)) || a.path.length - b.path.length);
  const settings = firstSettings(code);
  const out: People = { setup, add, builtIn: builtInPasswords(code), ...(settings ? { settings } : {}) };
  known.set(project, out);
  return out;
}
const re = (what: RegExp, r: Route) => what.test(lastWords(r.path).at(-1) ?? "");
