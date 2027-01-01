// Why an app can't be tested, when its code says so. Only asked once Sentinly has found no way to
// make or sign in test users, or to start it, so a wrong guess here never stops an app that works.
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { ME } from "../version.js";
import { fieldsFromHandler, handlersOf } from "./bodies.js";
import { followed } from "./follow.js";
import { PASSWORD_FIELD, WHO_FIELD } from "./people.js";
import type { ApiProject } from "./project.js";
import { readApp } from "./routes.js";

type Read = Pick<ApiProject, "detected" | "sources">;

const BY_HAND = `For now, set it up with: ${ME} init`;
/** With comments out: what an app used to do, or might one day, isn't what it does. */
const bare = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");

/** The first place something is said, like "src/auth.ts line 12". */
function placeOf(sources: Map<string, string>, re: RegExp): { where: string; match: RegExpExecArray } | undefined {
  for (const [file, text] of sources) {
    const code = bare(text);
    const match = re.exec(code);
    if (match) return { where: `${file} line ${code.slice(0, match.index).split("\n").length}`, match };
  }
  return undefined;
}

const from = (names: string) => new RegExp(String.raw`(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(?\s*)["'](?:${names})(?:\/[^"']*)?["']`);
/** Services that keep the accounts themselves: a test user would be a real one, made on somebody's real account there. */
const ELSEWHERE: Array<[string, RegExp]> = [
  ["Clerk", from(String.raw`@clerk\/[\w-]+`)],
  ["Auth0", from(String.raw`auth0|express-openid-connect|express-oauth2-jwt-bearer|@auth0\/[\w-]+`)],
  ["WorkOS", from(String.raw`@workos-inc\/[\w-]+`)],
  ["Stytch", from("stytch")],
  ["Kinde", from(String.raw`@kinde-oss\/[\w-]+`)],
  ["Okta", from(String.raw`@okta\/[\w-]+`)],
  ["Amazon Cognito", from(String.raw`aws-jwt-verify|amazon-cognito-identity-js|@aws-sdk\/client-cognito-identity-provider`)],
  ["Firebase", /\.\s*verifyIdToken\s*\(/],
  ["Supabase", /\.\s*auth\s*\.\s*(?:getUser|signInWithPassword|signInWithOAuth)\s*\(/],
];
/** Libraries that answer sign-in themselves, on routes that aren't written in the app's code. */
const LIBRARIES: Array<[string, RegExp]> = [
  ["better-auth", from("better-auth")],
  ["Auth.js", from(String.raw`next-auth|@auth\/[\w-]+`)],
  ["SuperTokens", from("supertokens-node")],
];
const PROVIDERS: Record<string, string> = { google: "Google", github: "GitHub", gitlab: "GitLab", microsoft: "Microsoft", azure: "Microsoft", facebook: "Facebook", apple: "Apple", discord: "Discord", twitter: "X", slack: "Slack", linkedin: "LinkedIn", spotify: "Spotify", twitch: "Twitch", steam: "Steam", oidc: "an OpenID Connect provider", saml: "a SAML provider", sso: "a single sign-on provider" };

/** Google, or another one that somebody has to have a real account at, and where the code says it. */
function providersOf(app: Read): { names: string[]; where: string } | undefined {
  const names = new Set<string>();
  for (const r of app.detected.routes) {
    const words = r.path.toLowerCase().split("/").filter(Boolean);
    const at = words.findIndex((w) => w in PROVIDERS);
    if (at > 0 && words.slice(0, at).some((w) => /^(auth|oauth2?|login|log-in|signin|sign-in|sso|connect|session)$/.test(w))) names.add(PROVIDERS[words[at]!]!);
  }
  const strategy = placeOf(app.sources, from(String.raw`passport-(google|github|gitlab|microsoft|azure|facebook|apple|discord|twitter|slack|linkedin|spotify|twitch|steam|saml)[\w-]*`));
  if (strategy) names.add(PROVIDERS[strategy.match[1]!]!);
  if (!names.size) return undefined;
  const route = readApp(app.sources).routes.find((r) => r.path.toLowerCase().split("/").some((w) => w in PROVIDERS));
  const line = route && app.sources.get(route.file)!.slice(0, route.at).split("\n").length;
  return { names: [...names], where: strategy?.where ?? (route ? `${route.file} line ${line}` : "its routes") };
}

const SOCKETS = from(String.raw`socket\.io|ws|uWebSockets\.js|@fastify\/websocket|@fastify\/socket\.io|express-ws|koa-websocket|@hono\/node-ws|sockjs|faye-websocket`);
/** The messages it listens to on a WebSocket, other than those every one has. */
const messagesOf = (app: Read) => new Set([...app.sources.values()].flatMap((t) => [...bare(t).matchAll(/\b(?:socket|client|conn|connection)\s*\.\s*on\(\s*["'`]([^"'`]+)["'`]/gi)].map((m) => m[1]!)).filter((n) => !/^(connect(ion)?|disconnect(ing)?|error|message|close|end|data|open|ping|pong|timeout|drain|ready|upgrade)$/.test(n)));

/** What signing in asks for, as far as the code says: its handler, and the zod schema it names. */
function askedFor(app: Read, login: { method: string; path: string }): string[] {
  const key = `${login.method} ${login.path}`;
  const own = handlersOf(app.sources).get(key);
  if (!own) return [];
  const code = [...app.sources.values()].map(bare).join("\n");
  const file = readApp(app.sources).routes.find((r) => `${r.method} ${r.path}` === key)?.file ?? "";
  const handler = bare([own, ...followed(own, file, app.sources)].join("\n"));
  const named = [...handler.matchAll(/([A-Za-z_$][\w$]*)/g)].map((m) => m[1]!);
  const schemas = [...new Set(named)].flatMap((n) => {
    const body = new RegExp(String.raw`\b(?:const|let|var)\s+${n.replace(/\$/g, "\\$")}\b[^=\n]*=\s*\w+\s*\.\s*(?:object|strictObject)\(\s*\{([^}]*)\}`).exec(code)?.[1];
    return body === undefined ? [] : [...body.matchAll(/(?:^|[,\n{])\s*["']?([A-Za-z_]\w*)["']?\s*:/g)].map((m) => m[1]!);
  });
  return [...new Set([...fieldsFromHandler(handler, code), ...schemas])];
}

/** Anything in the code that tells one person from another. Not { user_id: "me" }, which is somebody else's API being asked. */
const TELLS_APART = /\b(?:passwords?|passwd|sign-?in|log-?in|log-?out|sessions?|jwt|jsonwebtoken|bcrypt\w*|argon2|passport|current_?user|(?:user|owner|account)_?id(?!\s*:\s*["'`])|req(?:uest)?\s*\.\s*(?:user|session)|(?:headers|header|get)\s*[.([]\s*["'`]?(?:authorization|cookie|x-api-key)|requires?_?(?:auth|user|login)\w*)\b/i;

/** The reason no test users can be made in it, in whole sentences. Undefined when the code doesn't say. */
export function whyNoAccounts(app: Read): string | undefined {
  const { login, routes } = app.detected;
  const elsewhere = ELSEWHERE.map(([name, re]) => ({ name, at: placeOf(app.sources, re) })).find((x) => x.at);
  const provider = providersOf(app);
  const real = (who: string, where: string) => `As far as its code shows, this app only signs people in through ${who} (${where}). A test user there would be a real account, and Sentinly never makes or uses real accounts or keys, so it can't test this app by itself. If you have a copy of the app with test accounts in it, set those up with: ${ME} init`;
  if (elsewhere) return real(elsewhere.name, elsewhere.at!.where);

  // A chat bot listens to its client in the same words.
  const messages = placeOf(app.sources, SOCKETS) ? messagesOf(app) : new Set();
  if (!login && messages.size >= 5 && messages.size > routes.length) {
    return `This app does most of its work over WebSockets, signing in too: its code listens to ${messages.size} kinds of messages, and has ${routes.length} HTTP ${routes.length === 1 ? "route" : "routes"}, none of which signs anybody in. Sentinly only tests HTTP requests, so it can't test this app.`;
  }
  const library = LIBRARIES.map(([name, re]) => ({ name, at: placeOf(app.sources, re) })).find((x) => x.at);
  if (library && !login) return `This app leaves signing in to ${library.name} (${library.at!.where}), which answers on routes of its own that aren't written in the app's code. Sentinly can't work those out yet. ${BY_HAND}`;
  if (provider) return real(provider.names.join(" or "), provider.where);

  if (login) {
    const fields = askedFor(app, login);
    if (fields.some((f) => PASSWORD_FIELD.test(f)) && !fields.some((f) => WHO_FIELD.test(f) || /user|name|mail|phone|account|member|^id$/i.test(f))) {
      return `This app has one password that everybody shares: ${login.method} ${login.path} asks for a password and not for who it is. Without separate accounts, nobody has records that another shouldn't reach, and that's what Sentinly tests.`;
    }
    return undefined;
  }
  // Nothing may be hidden either: a route that couldn't be read could be how people sign in.
  if (!app.detected.hidden?.length && ![...app.sources.values()].some((t) => TELLS_APART.test(bare(t)))) {
    return `This app has no accounts: nothing in its code signs anybody in, or tells one person from another. Anyone who can open it can do everything in it. Sentinly tests what one account can do to another's records, so there's nothing here for it to compare.`;
  }
  return undefined;
}

const DESKTOP: Array<[string, RegExp]> = [
  ["Electron", /(?:^|[\s"'&|;(])(?:electron(?:-forge|-vite|-builder|mon)?)(?=$|[\s"'&|;)])/],
  ["Tauri", /(?:^|[\s"'&|;(])tauri(?=$|[\s"'&|;)])/],
  ["NW.js", /(?:^|[\s"'&|;(])nw(?=$|[\s"'&|;)])/],
];
/** A desktop app, when every way it starts opens its window: Electron, when it's that. */
export function desktopApp(commands: string[], scripts: Record<string, string>): string | undefined {
  const full = (command: string, seen: string[] = []): string =>
    command.replace(/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:-\S+\s+)*([\w:.-]+)/g, (all, name: string) => (name in scripts && !seen.includes(name) ? `${all} && ${full(scripts[name]!, [...seen, name])}` : all));
  const opens = commands.map((c) => DESKTOP.find(([, re]) => re.test(full(c)))?.[0]);
  return opens.length && opens.every(Boolean) ? opens[0] : undefined;
}

const LANGUAGES: Array<[RegExp, string]> = [
  [/^go\.mod$/, "Go"],
  [/^Cargo\.toml$/, "Rust"],
  [/^(pom\.xml|build\.gradle(\.kts)?)$/, "Java or Kotlin"],
  [/^composer\.json$/, "PHP"],
  [/^(Gemfile|config\.ru)$/, "Ruby"],
  [/^mix\.exs$/, "Elixir"],
  [/\.(csproj|fsproj|sln)$/, "C# or F#"],
  [/^(requirements\.txt|pyproject\.toml|Pipfile|manage\.py)$/, "Python"],
  [/^deno\.jsonc?$/, "TypeScript for Deno"],
];
/** The language a project is written in, when what's at its top says another than JavaScript. */
export function otherLanguage(dir: string): string | undefined {
  if (existsSync(join(dir, "package.json"))) return undefined;
  const names = readdirSync(dir).sort();
  return LANGUAGES.find(([re]) => names.some((n) => re.test(basename(n))))?.[1];
}

/** A folder that shows how something is used, rather than what the project is. */
export const isExample = (folder: string) => folder.split("/").some((p) => /^(examples?|samples?|demos?|fixtures?|templates?|playgrounds?|integration)$/i.test(p));
