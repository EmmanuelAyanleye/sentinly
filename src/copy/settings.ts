// A stand-in for the developer's .env, made only when the app can't start without one. It has the
// same names. A value is kept only when it's clearly harmless: true, a small number, a word like
// development, an address on this machine. Everything else is replaced with a random one, whatever
// its name, and addresses of databases, caches and queues are left out, local ones too: a native
// program the app runs isn't kept from connecting to them. Values are never shown.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/i;

/** Names whose value is a secret even when it looks harmless, like DB_PWD=12345 or JWT_SECRET=test. */
const SECRET = /(SECRET|KEY|TOKEN|PASS|PWD|(^|_)PIN(_|$)|OTP|JWT|SALT|PEPPER|PRIVATE|CREDENTIAL|SIGNATURE|DSN|AUTH|MNEMONIC|SEED|(^|_)CODE$)/i;
/** What's said about a secret isn't one: TOKEN_TTL=3600, PASSWORD_MIN_LENGTH=8, AUTH_ENABLED=true. */
const ABOUT = /(EXPIR\w*|(^|_)(TTL|AGE|TIMEOUT|LENGTH|LEN|SIZE|ROUNDS|COST|ITERATIONS|LIMIT|MAX|MIN|COUNT|ATTEMPTS|DAYS|HOURS|MINUTES|MINS|SECONDS|SECS|MS|ENABLED|DISABLED|REQUIRED|ALGORITHM|ALG|PORT|LIFETIME|DURATION|WINDOW))$/i;

/** A service that keeps data, by the setting's name. Its address, host and port are left out. */
const STORES = /(DATABASE|(^|_)DB(_|$|\d)|SQL|(^|_)PG|POSTGRES|MONGO|MARIA|ORACLE|COCKROACH|REDIS|VALKEY|MEMCACHE|CACHE|QUEUE|(^|_)MQ|AMQP|RABBIT|KAFKA|NATS|BROKER|PUBSUB|SQS|CELERY|ELASTIC|OPENSEARCH|SOLR|MEILI|TYPESENSE|CLICKHOUSE|INFLUX|COUCH|CASSANDRA|DYNAMO|FIRESTORE|SUPABASE|TURSO|NEO4J|QDRANT|WEAVIATE|MILVUS|CHROMA|MINIO|(^|_)S3)/i;
/** And by the port it usually has. */
const STORE_PORTS = new Set(["1433", "1521", "2181", "3306", "4222", "5432", "5433", "5439", "5672", "5984", "6333", "6379", "6380", "6432", "7474", "7687", "7700", "8086", "8108", "8123", "9000", "9042", "9092", "9200", "11211", "15672", "19530", "26257", "27017", "54321", "54322"]);

const WORDS = new Set(
  "true false yes no on off enabled disabled none null auto default development dev production prod test testing staging local ci debug info notice warn warning error fatal trace verbose silent quiet json pretty text combined common short tiny strict lax memory file disk console stdout sqlite sqlite3 better-sqlite3 utf8 utf-8 utc en en-us en-gb".split(" "),
);
const NUMBER = /^-?\d{1,5}(\.\d{1,4})?$/;
/** 3600000 (an hour) or 1048576 (a megabyte): too round to be a secret. */
const ROUND = (v: string) => /^\d{6,12}$/.test(v) && (Number(v) % 1000 === 0 || Number(v) % 1024 === 0);
/** 7d, 15m, 30 days, 10mb. */
const AMOUNT = /^\d{1,5}\s?(ms|s|m|h|d|w|y|b|kb|mb|gb|(milli)?sec(ond)?s?|min(ute)?s?|hours?|days?|weeks?|months?|years?)$/i;
const ALGORITHM = /^((HS|RS|ES|PS)(256|384|512)|EdDSA)$/;

/** http://localhost:5173 or http://localhost:3000/api: a page or an API on this machine, with nothing hidden in it. */
function harmlessAddress(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return /^https?:$/.test(url.protocol) && LOCAL.test(url.hostname) && !url.username && !url.password && !url.search && !url.hash && !STORE_PORTS.has(url.port) && /^(\/([a-z]+([-_][a-z]+){0,3}|v\d+))*\/?$/.test(url.pathname) && url.pathname.length <= 40;
}

/** Europe/Paris: one the computer knows, as an app that checks it would. */
function timeZone(value: string): boolean {
  if (!/^[A-Z][A-Za-z_]+(\/[A-Z][A-Za-z_-]+){1,2}$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function harmless(name: string, value: string): boolean {
  if (/^(true|false)$/i.test(value) || value.split(",").every((v) => harmlessAddress(v.trim()))) return true;
  if (SECRET.test(name) && !ABOUT.test(name)) return false;
  if (WORDS.has(value.toLowerCase()) || NUMBER.test(value) || ROUND(value) || AMOUNT.test(value) || ALGORITHM.test(value) || value === "*" || LOCAL.test(value) || timeZone(value)) return true;
  // A path in the project, like ./uploads.
  return /^\.\/[\w-]{1,20}(\/[\w-]{1,20}){0,3}\/?$/.test(value);
}

/** Random, in the shape of the original, since some code checks: hex stays hex, digits stay digits, base64 keeps its size. */
function standIn(value: string): string {
  const n = Math.max(value.length, 8);
  if (/^0x[0-9a-f]+$/i.test(value)) return `0x${randomBytes(n).toString("hex").slice(0, value.length - 2)}`;
  if (/^\d+$/.test(value)) return Array.from(value, (_, i) => randomInt(i ? 0 : 1, 10)).join("");
  if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) return randomUUID();
  if (/^[0-9a-f]+$/i.test(value) && /[0-9]/.test(value)) return randomBytes(n).toString("hex").slice(0, value.length);
  if (/^[A-Za-z0-9+/]+={1,2}$/.test(value) && value.length % 4 === 0) return randomBytes(Buffer.from(value, "base64").length).toString("base64");
  return randomBytes(n).toString("base64url").slice(0, n);
}

export interface StandIn {
  text: string;
  /** The same, for an app that reads its settings from the environment without loading the file. */
  values: Record<string, string>;
  /** Names left out because they say where something else is. */
  left: string[];
}

/** NAME=value, as dotenv reads it: a quoted value can go over several lines, like a private key's. */
const SETTING = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][\w.-]*)[ \t]*(?:=|:[ \t])[ \t]*("(?:\\[\s\S]|[^"\\])*"|'[^']*'|`[^`]*`|[^\r\n]*)/gm;

/** @param example Whether the text is an example to fill in: a secret left empty in one needs a value. */
export function filterSettings(text: string, example = false): StandIn {
  const out: string[] = [];
  const values: Record<string, string> = {};
  const left: string[] = [];
  for (const m of text.matchAll(SETTING)) {
    const name = m[1]!;
    const quote = /^(["'`])([\s\S]*)\1$/.exec(m[2]!);
    const value = (quote ? quote[2]! : m[2]!.replace(/(^|\s)#.*$/, "")).trim();
    // A line of a private key written without quotes, which is no setting.
    if (/^=?$/.test(value) && /^(?=.*[a-z])(?=.*[A-Z])[A-Za-z0-9]{20,}$/.test(name)) continue;
    const say = (v: string) => {
      values[name] = v;
      out.push(`${name}=${/[\s#"'$`]/.test(v) ? JSON.stringify(v) : v}`);
    };
    const store = STORES.test(name);
    const file = /^(file:|sqlite:(?:\/\/)?)?([^\r\n]*\.(?:db|sqlite3?|db3))(\?[\w=&-]*)?$/i.exec(value);
    if (value === "") say(example && !store && /(SECRET|JWT|SALT|PEPPER|SESSION_KEY|ENCRYPTION_KEY)/i.test(name) && !ABOUT.test(name) ? randomBytes(32).toString("hex") : "");
    // A database file: by name only, so it's a new one in the copy.
    else if (file && !/^[a-z][a-z0-9+.-]*:\/\//i.test(file[2]!)) say(`${file[1] ?? ""}${/^[a-z]+:\/\//i.test(file[1] ?? "") ? "" : "./"}${basename(file[2]!.replace(/\\/g, "/"))}${file[3] ?? ""}`);
    // Where something is: an address, host:port, a host's name, a port, a full path.
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      if (!store && harmless(name, value)) say(value);
      else left.push(name);
    } else if (/^[\w.-]+:\d{2,5}(,[\w.-]+:\d{2,5})*$/.test(value) || /^(\/|[A-Za-z]:\\)/.test(value)) left.push(name);
    else if (store && (LOCAL.test(value) || /(HOST(NAME)?|PORT|SERVERS?|ENDPOINT|ADDR(ESS)?|SOCKET|URL|URI|NODES?)$/i.test(name))) left.push(name);
    else if (/(HOST|SERVER|ENDPOINT|DOMAIN|BROKER)/i.test(name) && !SECRET.test(name) && !harmless(name, value)) left.push(name);
    else if (harmless(name, value)) say(value);
    else if (/[^\s<>@:]+@[^\s<>@:]+\.\w+/.test(value) && !SECRET.test(name)) say("sentinly@example.com");
    else say(standIn(value));
  }
  return { text: `${out.join("\n")}\n`, values, left };
}

const NAMES = [".env", ".env.local", ".env.development", ".env.development.local"];

/** What to start the app with. A name left empty says nothing, so the app's own default counts. */
export const settingsFor = (made: StandIn[]): Record<string, string> => Object.fromEntries(made.flatMap((s) => Object.entries(s.values)).filter(([name, v]) => v !== "" && !/^(NODE_|npm_|PATH$|HOME$|LD_|DYLD_)/i.test(name)));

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
      const s = filterSettings(readFileSync(example, "utf8"), true);
      writeFileSync(join(copyDir, folder, ".env"), s.text, { mode: 0o600 });
      made.push(s);
    }
  }
  return made;
}
