// Firebase's own Firestore emulator, on this computer only. It runs in a temporary folder with a copy
// of the rules and a project id that starts with "demo-", which Firebase never looks up online. The
// Firebase CLI gets no sign-in, no keys and none of the project's settings, so the developer's real
// project can't be reached even by mistake.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { freePorts, PASSED_ON, stopWithUs } from "../copy/copy.js";
import { ask, type Service } from "../http.js";
import { DocPath, isData, LatLng, Time, type Data, type Me, type V } from "./solve.js";
import { ME } from "../version.js";
import type { Sent } from "../run/results.js";

/** Something the developer has to install or put right. The message is the whole story. */
export class EmulatorError extends Error {}

const EMULATOR: Service = {
  it: "Firebase's emulator",
  look: "Check that the computer has memory left",
  start: "Firebase's emulator started and then stopped. Check that the computer has memory left",
};

const WINDOWS = process.platform === "win32";

// ---------- what has to be installed ----------

/** Folders Java may be in without being on the PATH: where JAVA_HOME says, and where Homebrew leaves it. */
const JAVA_PLACES = ["/opt/homebrew/opt/openjdk/bin", "/opt/homebrew/opt/openjdk@21/bin", "/usr/local/opt/openjdk/bin", "/usr/local/opt/openjdk@21/bin"];

export interface Tools {
  /** The Firebase CLI to run. */
  firebase: string;
  version: string;
  /** A folder to put first on the PATH, when Java isn't on it. */
  javaFolder?: string;
}

const HOW_JAVA: Partial<Record<NodeJS.Platform, string>> = { darwin: "brew install openjdk", win32: "winget install EclipseAdoptium.Temurin.21.JDK", linux: "sudo apt install default-jre" };
const NOTHING = "Nothing was started or changed.";

/** 21, from what java -version says. Undefined when there's no Java: macOS has a program called java that only says so. */
export function javaVersion(run: { status: number | null; stdout?: string; stderr?: string }): number | undefined {
  if (run.status !== 0) return undefined;
  const m = /version "?(\d+)(?:\.(\d+))?/.exec(`${run.stderr ?? ""}\n${run.stdout ?? ""}`);
  return m ? Number(m[1] === "1" ? m[2] : m[1]) : undefined;
}

function firebaseIn(dir: string, path: string): string | undefined {
  const names = WINDOWS ? ["firebase.cmd", "firebase.exe"] : ["firebase"];
  const folders: string[] = [];
  for (let at = dir; ; at = dirname(at)) {
    folders.push(join(at, "node_modules", ".bin"));
    if (dirname(at) === at) break;
  }
  return [...folders, ...path.split(delimiter).filter(Boolean)].flatMap((f) => names.map((n) => join(f, n))).find((p) => statSync(p, { throwIfNoEntry: false })?.isFile());
}

const quoted = (s: string) => `"${s}"`;

/**
 * What a program says, like its version. Never with spawnSync: nothing of Sentinly's runs while that
 * waits, so Ctrl+C would leave the folder. Like the emulator, it has something beside it that stops it
 * and removes the folder when Sentinly is gone, however it went. $0 is the folder, or nothing.
 */
const ASIDE = `exec 3<&0
(cat <&3; [ -n "$0" ] && rm -rf "$0"; kill -KILL 0) >/dev/null 2>&1 &
"$@" 3<&- </dev/null`;

/** A temp folder that goes when Sentinly is stopped. Listening comes first: a signal before that ends Sentinly at once, with the folder left. */
function ownFolder(): { dir: string; settled: () => void } {
  const made = { dir: "" };
  const settled = stopWithUs(() => made.dir && rmSync(made.dir, { recursive: true, force: true, maxRetries: 3 }));
  made.dir = mkdtempSync(join(tmpdir(), "sentinly-firebase-"));
  return { dir: made.dir, settled };
}

async function runTool(command: string, args: string[], env: NodeJS.ProcessEnv, dir?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child: ChildProcess = WINDOWS
    ? spawn([quoted(command), ...args].join(" "), { cwd: dir, env, shell: true, stdio: ["ignore", "pipe", "pipe"] })
    : spawn("/bin/sh", ["-c", ASIDE, dir ?? "", command, ...args], { cwd: dir, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const out = { status: null as number | null, stdout: "", stderr: "" };
  const kill = () => {
    if (child.pid === undefined) return;
    try {
      if (WINDOWS) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
  };
  const remove = () => {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  };
  let over = false;
  const settled = stopWithUs(() => {
    if (!over) kill();
    remove();
  });
  child.stdin?.on("error", () => {});
  child.stdout?.on("data", (d: Buffer) => (out.stdout += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (out.stderr += d.toString()));
  const timer = setTimeout(kill, 60_000);
  out.status = await new Promise<number | null>((ok) => child.on("error", () => ok(null)).on("close", ok));
  over = true;
  clearTimeout(timer);
  // Only now: what waits beside it goes too, once nothing of it is left to hear.
  child.stdin?.end();
  if (!WINDOWS) kill();
  remove();
  settled();
  return out;
}

/**
 * What the Firebase CLI gets to see: none of the developer's keys or tokens, and an empty settings folder
 * instead of the one their Firebase sign-in is in. It writes to that folder even to say its version.
 */
function cliEnv(env: NodeJS.ProcessEnv, dir: string, javaFolder?: string): NodeJS.ProcessEnv {
  const [settings, temp] = [join(dir, "settings"), join(dir, "temp")];
  mkdirSync(settings);
  mkdirSync(temp);
  const kept = Object.fromEntries(Object.entries(env).filter(([k]) => PASSED_ON.test(k) || /^(JAVA_HOME|FIREBASE_EMULATORS_PATH|https?_proxy|no_proxy)$/i.test(k)));
  const pathKey = Object.keys(kept).find((k) => /^path$/i.test(k)) ?? "PATH";
  if (javaFolder) kept[pathKey] = `${javaFolder}${delimiter}${kept[pathKey] ?? ""}`;
  return { ...kept, XDG_CONFIG_HOME: settings, TMPDIR: temp, TEMP: temp, TMP: temp, CI: "1", NO_UPDATE_NOTIFIER: "1" };
}

async function versionOf(firebase: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { dir, settled } = ownFolder();
  try {
    return /\d+\.\d+\.\d+/.exec((await runTool(firebase, ["--version"], cliEnv(env, dir), dir)).stdout)?.[0] ?? "";
  } finally {
    settled();
  }
}

/** Both programs the emulator needs, or what to install, in one message. */
export async function findTools(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<Tools> {
  const path = env.PATH ?? env.Path ?? "";
  const firebase = firebaseIn(dir, path);
  const version = firebase ? await versionOf(firebase, env) : "";
  // Newer versions of the CLI want a newer Java.
  const least = !version || Number(version.split(".")[0]) >= 15 ? 21 : 11;
  let java: number | undefined;
  let javaFolder: string | undefined;
  for (const folder of [undefined, ...(env.JAVA_HOME ? [join(env.JAVA_HOME, "bin")] : []), ...(WINDOWS ? [] : JAVA_PLACES)]) {
    if (folder && !existsSync(join(folder, WINDOWS ? "java.exe" : "java"))) continue;
    const found = javaVersion(await runTool(folder ? join(folder, "java") : "java", ["-version"], env));
    if (found === undefined || found <= (java ?? 0)) continue;
    [java, javaFolder] = [found, folder];
    if (found >= least) break;
  }
  const missing: string[] = [];
  if (java === undefined || java < least) {
    const how = HOW_JAVA[process.platform];
    missing.push(`Java ${least} or newer${java === undefined ? "" : ` (you have Java ${java})`}. ${how ? `Install it with: ${how}\n    or download it from https://adoptium.net` : "Download it from https://adoptium.net"}`);
  }
  if (!firebase) missing.push("The Firebase CLI. Install it with: npm install -g firebase-tools");
  if (missing.length) {
    throw new EmulatorError(`To test your Firestore rules, Sentinly runs them in Firebase's local emulator, and that needs ${missing.length === 1 ? "something" : "two things"} you don't have yet:\n${missing.map((m) => `  - ${m}`).join("\n")}\nThen run ${ME} again. ${NOTHING}`);
  }
  return { firebase: firebase!, version, ...(javaFolder ? { javaFolder } : {}) };
}

// ---------- Firestore's way of writing values ----------

export type Wire = Record<string, unknown>;

export function toWire(v: V): Wire {
  if (v === null) return { nullValue: null };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toWire) } };
  if (v instanceof Time) return { timestampValue: new Date(v.ms).toISOString() };
  if (v instanceof LatLng) return { geoPointValue: { latitude: v.lat, longitude: v.lng } };
  if (v instanceof DocPath) return { stringValue: v.path };
  if (isData(v)) return { mapValue: { fields: fieldsToWire(v) } };
  return { nullValue: null };
}
export const fieldsToWire = (d: Data): Record<string, Wire> => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, toWire(v)]));

/** user.name, with the quotes Firestore wants around anything that isn't a plain word. */
const fieldPath = (path: string[]): string => path.map((p) => (/^[A-Za-z_]\w*$/.test(p) ? p : `\`${p.replace(/[\\`]/g, "\\$&")}\``)).join(".");

/** The times only the database can fill in, taken out of the fields they're in. */
function serverTimes(d: Data, at: string[] = []): { fields: Data; times: string[] } {
  const fields: Data = {};
  const times: string[] = [];
  for (const [k, v] of Object.entries(d)) {
    if (v instanceof Time && v.now) times.push(fieldPath([...at, k]));
    else if (isData(v)) {
      const inner = serverTimes(v, [...at, k]);
      fields[k] = inner.fields;
      times.push(...inner.times);
    } else fields[k] = v;
  }
  return { fields, times };
}

const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

/** What their sign-in says about them, beside who they are. */
export function claimsOf(me: Me): Record<string, unknown> {
  const { firebase: _provider, ...rest } = me.token;
  return Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v instanceof Time ? Math.floor(v.ms / 1000) : v]));
}

/** Sign-in the way Firebase's own rules tests do it: a token nobody signed, which only the emulator takes. */
export function tokenFor(project: string, me: Me): string {
  const now = Math.floor(Date.now() / 1000);
  const { firebase } = me.token;
  const claims = claimsOf(me);
  return `${part({ alg: "none", type: "JWT" })}.${part({ iss: `https://securetoken.google.com/${project}`, aud: project, iat: now, exp: now + 3600, auth_time: now, sub: me.uid, user_id: me.uid, firebase: { sign_in_provider: "password", identities: {}, ...(isData(firebase) ? firebase : {}) }, ...claims })}.`;
}

export interface Answer {
  status: number;
  text: string;
  json: unknown;
}
export type Write = { set: string; data: Data; when?: "new" | "there"; /** Instead of data: fields as the database has them. */ wire?: Record<string, Wire> } | { remove: string; when?: "there" };
/** A write the way Firestore's REST API takes it, for a database's documents. */
export function writeIn(w: Write, root: string): object {
  const exists = w.when === undefined ? {} : { currentDocument: { exists: w.when === "there" } };
  if ("remove" in w) return { delete: `${root}/${w.remove}`, ...exists };
  const { fields, times } = serverTimes(w.data);
  return { update: { name: `${root}/${w.set}`, fields: w.wire ?? fieldsToWire(fields) }, ...(times.length ? { updateTransforms: times.map((fieldPath) => ({ fieldPath, setToServerValue: "REQUEST_TIME" })) } : {}), ...exists };
}
/** One part of a query: a field that has to be, or has to hold, a value. */
export interface Filter {
  field: string[];
  holds?: boolean;
  value: V;
}

/** Whoever asks: a signed-in user, nobody, or Sentinly itself, which the rules don't apply to. */
export type Asker = Me | undefined | "admin";

/** What was in the database when somebody asked for something, and what they sent. */
export interface Asked {
  docs: Map<string, Record<string, Wire>>;
  method: string;
  path: string;
  body?: unknown;
}

export class Emulator {
  /** Everything in the database, when somebody wants to know what a request met. */
  private docs?: Map<string, Record<string, Wire>>;
  /** What each answer was to, for those that weren't Sentinly's own. */
  private readonly asked = new WeakMap<Answer, Asked>();
  askedFor(answer: Answer): Asked | undefined {
    return this.asked.get(answer);
  }

  /** From here on, remember what's in the database and what's asked of it. */
  watch(): void {
    this.docs = new Map();
  }

  constructor(
    readonly origin: string,
    readonly project: string,
    private readonly end: () => Promise<void> = async () => {},
  ) {}

  private get root(): string {
    return `projects/${this.project}/databases/(default)/documents`;
  }

  private async send(method: string, path: string, body: unknown, as: Asker): Promise<Answer> {
    const token = as === "admin" ? "owner" : as && tokenFor(this.project, as);
    const asked: Asked | undefined = this.docs && as !== "admin" ? { docs: new Map(this.docs), method, path, ...(body === undefined ? {} : { body }) } : undefined;
    const res = await ask(
      `${this.origin}${path}`,
      {
        method,
        headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      { ms: 30_000, of: EMULATOR },
    );
    const { text } = res;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const answer = { status: res.status, text, json };
    if (asked) this.asked.set(answer, asked);
    return answer;
  }

  private url = (path: string) => `/v1/${this.root}/${path.split("/").map(encodeURIComponent).join("/")}`;

  get(path: string, as: Asker): Promise<Answer> {
    return this.send("GET", this.url(path), undefined, as);
  }

  async write(writes: Write[], as: Asker): Promise<Answer> {
    const answer = await this.send("POST", `/v1/${this.root}:commit`, { writes: writes.map((w) => writeIn(w, this.root)) }, as);
    if (this.docs && answer.status === 200) {
      for (const w of writes) {
        if ("remove" in w) this.docs.delete(w.remove);
        else this.docs.set(w.set, fieldsToWire(serverTimes(w.data).fields));
      }
    }
    return answer;
  }

  /** The documents of one collection, "users/abc/orders", that match every filter. */
  list(collection: string, filters: Filter[], limit: number, as: Asker): Promise<Answer> {
    const cut = collection.lastIndexOf("/");
    const [parent, id] = [collection.slice(0, Math.max(cut, 0)), collection.slice(cut + 1)];
    const each = filters.map((f) => ({ fieldFilter: { field: { fieldPath: fieldPath(f.field) }, op: f.holds ? "ARRAY_CONTAINS" : "EQUAL", value: toWire(f.value) } }));
    const where = each.length > 1 ? { compositeFilter: { op: "AND", filters: each } } : each[0];
    return this.send("POST", `${parent ? this.url(parent) : `/v1/${this.root}`}:runQuery`, { structuredQuery: { from: [{ collectionId: id }], ...(where ? { where } : {}), limit } }, as);
  }

  /** Everything in the database, by its path. */
  async all(): Promise<Map<string, Record<string, Wire>>> {
    const res = await this.send("POST", `/v1/${this.root}:runQuery`, { structuredQuery: { from: [{ allDescendants: true }] } }, "admin");
    if (res.status !== 200 || !Array.isArray(res.json)) throw new EmulatorError("Firebase's emulator doesn't say what's in the database");
    const docs = (res.json as Array<{ document?: { name: string; fields?: Record<string, Wire> } }>).flatMap((r) => (r.document ? [r.document] : []));
    return new Map(docs.map((d) => [d.name.slice(d.name.indexOf("/documents/") + 11), d.fields ?? {}]));
  }

  /** Take everything out of it. */
  async clear(): Promise<void> {
    if ((await this.send("DELETE", `/emulator/v1/${this.root}`, undefined, "admin")).status !== 200) throw new EmulatorError("Firebase's emulator doesn't empty its database");
    this.docs?.clear();
  }

  /** The same request as in another run, with the same documents there and nothing else. Its status. */
  async repeat(sent: Sent): Promise<number> {
    const here = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value).replace(/\bprojects\/[^/"]+\/databases\//g, `projects/${this.project}/databases/`)) as T));
    const empty = await this.send("DELETE", `/emulator/v1/${this.root}`, undefined, "admin");
    this.docs?.clear();
    const put = sent.docs.length ? await this.send("POST", `/v1/${this.root}:commit`, { writes: sent.docs.map((d) => ({ update: { name: `${this.root}/${d.path}`, fields: d.fields } })) }, "admin") : empty;
    if (empty.status !== 200 || put.status !== 200) throw new EmulatorError("Firebase's emulator didn't take the documents this needs");
    return (await this.send(sent.method, here(sent.path), here(sent.body), sent.as ? { uid: sent.as.uid, token: sent.as.claims as Me["token"] } : undefined)).status;
  }

  /** Load rules. This also forgets which of them have been used. Gives back what Firebase warns about. */
  async useRules(text: string): Promise<string[]> {
    const res = await this.send("PUT", `/emulator/v1/projects/${this.project}:securityRules`, { rules: { files: [{ name: "security.rules", content: text }] } }, "admin");
    const issues = (res.json as { issues?: Array<{ severity?: string; description?: string; sourcePosition?: { line?: number } }> } | undefined)?.issues ?? [];
    const wrong = issues.find((i) => i.severity === "ERROR");
    if (wrong) throw new EmulatorError(`Firebase can't use your rules: line ${wrong.sourcePosition?.line ?? "?"}: ${wrong.description ?? "there's a mistake"}`);
    if (res.status !== 200) {
      const said = String((res.json as { error?: { message?: string } } | undefined)?.error?.message ?? res.text).replace(/^Error compiling rules:\s*/, "").replace(/\bL(\d+):\d+/g, "line $1:").replace(/\s+/g, " ").trim();
      throw new EmulatorError(`Firebase can't use your rules: ${said}`);
    }
    return [...new Set(issues.filter((i) => i.severity !== "ERROR" && !/unused/i.test(i.description ?? "")).map((i) => `line ${i.sourcePosition?.line ?? "?"}: ${(i.description ?? "").replace(/\.$/, "")}`))];
  }

  /** Where in the rules something came out true since they were loaded, as start and end. */
  async madeTrue(): Promise<Array<{ at: number; end: number }>> {
    const res = await this.send("GET", `/emulator/v1/projects/${this.project}:ruleCoverage`, undefined, "admin");
    interface Seen {
      sourcePosition?: { currentOffset?: number; endOffset?: number };
      values?: Array<{ value?: { boolValue?: boolean } }>;
    }
    const all = (res.json as { report?: Seen[] } | undefined)?.report ?? [];
    return all.filter((r) => r.values?.some((v) => v.value?.boolValue === true)).map((r) => ({ at: r.sourcePosition?.currentOffset ?? 0, end: r.sourcePosition?.endOffset ?? 0 }));
  }

  stop(): Promise<void> {
    return this.end();
  }
}

// ---------- starting and stopping ----------

/**
 * The CLI, with something beside it that notices when Sentinly is gone, however it went: the pipe
 * Sentinly holds closes. Then the CLI is asked to stop, once, which is how it stops the emulator it
 * started. A second time would make it leave that behind. What's still there after a while is
 * stopped by its ports, and the folder goes. $0 is the folder, $1 and $2 the ports, and the rest the command.
 * The ports are apart here: written as the emulator gets them, this would find and stop itself.
 */
const BESIDE = `port=$1; websocket=$2; shift 2; exec 3<&0
(cat <&3; kill -INT 0; sleep 10; pkill -KILL -f -- "--port $port --websocket_port $websocket"; rm -rf "$0"; kill -KILL 0) >/dev/null 2>&1 &
"$@" 3<&- </dev/null`;

/**
 * Who answers there: Firestore, or some other program. Firebase's own hub answers "/" as Firestore does, and
 * moves to the next port when its own is taken, so that alone says nothing. Undefined when nobody does yet.
 */
export async function whoAnswers(origin: string, project: string): Promise<"firestore" | "other" | undefined> {
  try {
    const res = await fetch(`${origin}/v1/projects/${project}/databases/(default)/documents/sentinly/sentinly`, { headers: { Authorization: "Bearer owner" }, signal: AbortSignal.timeout(2_000) });
    const said = (await res.json().catch(() => undefined)) as { error?: { status?: unknown }; name?: unknown } | undefined;
    return typeof said?.error?.status === "string" || typeof said?.name === "string" ? "firestore" : "other";
  } catch {
    return undefined;
  }
}

/** Start it on ports nobody uses, and wait until it answers. */
export async function startEmulator(rules: string, tools: Tools, log: (line: string) => void = () => {}, env: NodeJS.ProcessEnv = process.env): Promise<Emulator> {
  for (let left = 4; ; left--) {
    try {
      return await startOnce(rules, tools, log, env);
    } catch (err) {
      // Another program took a port between finding it and using it.
      if (!left || !(err instanceof EmulatorError) || !/port (is )?taken|EADDRINUSE/i.test(err.message)) throw err;
    }
  }
}

async function startOnce(rules: string, tools: Tools, log: (line: string) => void, env: NodeJS.ProcessEnv): Promise<Emulator> {
  const project = `demo-sentinly-${randomBytes(4).toString("hex")}`;
  const [port, websocketPort, hub, logging] = (await freePorts(4)) as [number, number, number, number];
  // How the emulator itself is started. Both ports, so it's never another run's.
  const started = `--port ${port} --websocket_port ${websocketPort}`;
  // Nothing to wait for from here to the other stopWithUs, which takes over.
  const { dir, settled: handedOver } = ownFolder();
  const on = (p: number) => ({ host: "127.0.0.1", port: p });
  writeFileSync(join(dir, "firestore.rules"), rules);
  writeFileSync(join(dir, "firebase.json"), JSON.stringify({ firestore: { rules: "firestore.rules" }, emulators: { singleProjectMode: true, firestore: { ...on(port), websocketPort }, hub: on(hub), logging: on(logging), ui: { enabled: false } } }));
  const childEnv = cliEnv(env, dir, tools.javaFolder);

  const args = ["emulators:start", "--only", "firestore", "--project", project];
  const child: ChildProcess = WINDOWS
    ? spawn([quoted(tools.firebase), ...args].join(" "), { cwd: dir, env: childEnv, shell: true, stdio: ["ignore", "pipe", "pipe"] })
    : spawn("/bin/sh", ["-c", BESIDE, dir, String(port), String(websocketPort), tools.firebase, ...args], { cwd: dir, env: childEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  let said = "";
  let over = false;
  const hear = (d: Buffer) => (said = (said + d.toString()).slice(-20_000));
  child.stdout?.on("data", hear);
  child.stderr?.on("data", hear);
  const ended = new Promise<void>((ok) => {
    child.on("error", () => ((over = true), ok()));
    child.on("close", () => ((over = true), ok()));
  });
  const kill = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      if (WINDOWS) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else process.kill(-child.pid, signal);
    } catch {
      // already gone
    }
  };
  const last = () => {
    // Elsewhere the pipe is what tells it.
    if (WINDOWS && !over) kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  };
  const settled = stopWithUs(last);
  handedOver();
  const stop = async () => {
    // Ctrl+C is how it's meant to be stopped: it closes the database it started.
    kill("SIGINT");
    await Promise.race([ended, new Promise((ok) => setTimeout(ok, 10_000))]);
    // The emulator is in a group of its own, and the CLI ends without it when it takes more than 4 seconds.
    if (!WINDOWS) spawnSync("pkill", ["-KILL", "-f", "--", started], { stdio: "ignore" });
    kill("SIGKILL");
    await Promise.race([ended, new Promise((ok) => setTimeout(ok, 2_000))]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    settled();
  };

  const emulator = new Emulator(`http://127.0.0.1:${port}`, project, stop);
  const from = Date.now();
  let told = false;
  let [others, since] = [0, 0];
  for (;;) {
    if (over) {
      const own = ownWords(dir);
      await stop();
      throw new EmulatorError(`Firebase's emulator didn't start. ${own ?? whyNot(said)}`);
    }
    const who = await whoAnswers(emulator.origin, project);
    // It's ours when the CLI says it's up too: another run's may be on that port.
    if (who === "firestore" && (/all emulators ready/i.test(said) || Date.now() - (since ||= Date.now()) > 15_000)) break;
    others = who === "other" ? others + 1 : 0;
    if (others >= 3) {
      await stop();
      throw new EmulatorError(`Firebase's emulator didn't start: another program answers on its port (port taken). Run ${ME} again.`);
    }
    const fetching = /downloading/i.test(said);
    if (fetching && !told) log("Firebase is downloading its Firestore emulator. That's once, and takes a minute or so");
    told ||= fetching;
    if (Date.now() - from > (fetching ? 600_000 : 90_000)) {
      await stop();
      throw new EmulatorError(`Firebase's emulator didn't answer in time. ${whyNot(said)}`);
    }
    await new Promise((ok) => setTimeout(ok, 150));
  }
  return emulator;
}

/** Why the emulator itself ended, from its log. The CLI only says that it did. */
function ownWords(dir: string): string | undefined {
  let log: string;
  try {
    log = readFileSync(join(dir, "firestore-debug.log"), "utf8").slice(-200_000);
  } catch {
    return undefined;
  }
  if (/\bBindException\b|address already in use/i.test(log)) return "Another program took its port just before it did (port taken).";
  const why = /^SEVERE: .*\r?\n(\S.*)/m.exec(log)?.[1];
  return why && `It said: ${why.trim().slice(0, 300)}`;
}

/** The line of the CLI's output that says what's wrong. */
function whyNot(said: string): string {
  const plain = said.replace(/\u001b\[[\d;]*m/g, "");
  const lines = plain.split("\n").map((l) => l.trim()).filter(Boolean);
  const at = lines.lastIndexOf(lines.filter((l) => /error|could not|unable|no longer supports|failed/i.test(l)).at(-1) ?? "");
  // "Fatal error occurred:" has what happened on the next line.
  const line = lines[at]?.endsWith(":") && lines[at + 1] ? `${lines[at]} ${lines[at + 1]!.replace(/,$/, "")}` : lines[at];
  return line ? `It said: ${line.replace(/^(error:|⚠|✖|i)\s*/i, "")}` : "Try it yourself with: firebase emulators:start --only firestore";
}
