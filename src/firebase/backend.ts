// What a bad record does to other people, once a project's own functions have read it. The rules, the
// database and the functions are the project's. The records are made up from an idea of what could go wrong,
// and only what the functions then did says whether it does: with an ordinary record first, then the bad one.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stopWithUs, PASSED_ON } from "../copy/copy.js";
import { plain } from "../said.js";
import { codeIn, readCode } from "./code.js";
import { EmulatorError, findTools, startEmulator, writeIn, type Asker, type Emulator, type Wire, type Write } from "./emulator.js";
import { Time, type Data, type Me, type V } from "./solve.js";

type Fields = Record<string, unknown>;

/** What to try: a record a function reads, and what's wrong with it. */
export interface JobIdea {
  /** The function, by the name it's exported with. */
  run: string;
  /** fake: the function writes in somebody else's name. stops: it fails, and does nothing for anybody any more. */
  tries: "fake" | "stops";
  /** Where the record goes: "questions". */
  collection: string;
  /** An ordinary record. {me} is whoever adds it, {other} somebody else, {text} a text of theirs, {now} the time. */
  good: Fields;
  /** What has to be in the database first. */
  needs: Array<{ path: string; fields: Fields }>;
  /** For fake: what the bad one has more. */
  add?: Fields;
  /** For stops: what it hasn't, or has something else in. */
  leave_out?: string[];
  set?: Fields;
}

/** One record as it was left in the database. */
export interface Doc {
  path: string;
  fields: unknown;
  /** How it got there, for somebody who does the same: a write for the database of a project called demo-test. */
  write?: object;
}

export interface Shown {
  run: string;
  /** The folder the functions are in. */
  folder?: string;
  /** Where the function is written. */
  at?: { file: string; line: number };
  tries: JobIdea["tries"];
  /** What was in the database before, past the rules. */
  needs: Doc[];
  bad: Doc;
  /** An ordinary one from somebody else, which has to go through. */
  good?: Doc;
  /** For a function that runs when a document is there: which one, by the names in its path. */
  on?: { params: Record<string, string>; kind: "created" | "written"; old: boolean };
  /** What it wrote, or what it said when it failed. */
  wrote?: Doc;
  /** Somebody signed out can read that. */
  open?: true;
  error?: string;
  /** The names in it that hold somebody else's id. */
  names?: string[];
}

export type Case = { result: "shown"; shown: Shown } | { result: "nothing"; refused: boolean; why: string } | { result: "untested"; why: string };

export interface BackendInput {
  /** The rules file, and the folder the functions are in. */
  rules: string;
  folder: string;
  ideas: JobIdea[];
}

/** What a function did: nothing went wrong, it failed, or it's no use trying. */
export type Did = { ok: true } | { ok: false; error: string };
export interface JobInfo {
  /** Undefined when it runs at set times. */
  on?: { pattern: string; kind: "created" | "written"; old: boolean };
}
/** The project's functions. An error from any of these means they can't be used. */
export interface Jobs {
  info: (name: string) => Promise<JobInfo>;
  run: (name: string, doc?: string) => Promise<Did>;
}
export class CantRunError extends Error {}

// ---------- what's in a record ----------

/** The database that a report's steps use. */
export const STEPS_ROOT = "projects/demo-test/databases/(default)/documents";

const ME: Me = { uid: "a-user1", token: { email: "user1@example.com", email_verified: true } };
const OTHER: Me = { uid: "b-user2", token: { email: "user2@example.com", email_verified: true } };
/** Who only looks. */
const THIRD: Me = { uid: "c-user3", token: { email: "user3@example.com", email_verified: true } };
const textOf = (who: Me): string => `Hello from ${who.uid.slice(2)}`;

function fill(v: unknown, me: Me, other: Me): V {
  if (v === "{now}") return new Time(Date.now(), true);
  if (typeof v === "string") return v.replaceAll("{me}", me.uid).replaceAll("{other}", other.uid).replaceAll("{text}", textOf(me));
  if (Array.isArray(v)) return v.map((x) => fill(x, me, other));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, me, other)]));
  return v as V;
}
const record = (fields: Fields, me: Me, other: Me): Data => fill(fields, me, other) as Data;

/** Firestore's way of writing a value, as an ordinary one. */
export function plainOf(w: unknown): unknown {
  const v = (w ?? {}) as Wire;
  if ("mapValue" in v) return fieldsOf((v.mapValue as { fields?: Record<string, Wire> }).fields);
  if ("arrayValue" in v) return ((v.arrayValue as { values?: Wire[] }).values ?? []).map(plainOf);
  if ("integerValue" in v) return Number(v.integerValue);
  if ("nullValue" in v) return null;
  if ("geoPointValue" in v) return v.geoPointValue;
  return Object.values(v)[0];
}
const fieldsOf = (fields: Record<string, Wire> | undefined): Fields => Object.fromEntries(Object.entries(fields ?? {}).map(([k, x]) => [k, plainOf(x)]));

/** Every text in it, with the name of the field it's in. */
function texts(v: unknown, name = ""): Array<[string, string]> {
  if (typeof v === "string") return [[name, v]];
  if (Array.isArray(v)) return v.flatMap((x) => texts(x, name));
  return v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => texts(x, k)) : [];
}
const holds = (v: unknown, text: string): boolean => texts(v).some(([, t]) => t.includes(text));
const isOf = (v: unknown, who: Me): boolean => holds(v, who.uid) || holds(v, textOf(who));

/** A name for whoever something is from. Whoever it's for is no news: anybody may send anybody something. */
const FROM = /(^|_)(by|from|author|owner|creator|sender|poster|writer|publisher|user|uid)(_|$)/;
const TO = /(^|_)(to|for|recipient|receiver|target|assignee|assigned|invited|mention(s|ed)?|member(s)?|participant(s)?|viewer(s)?|follow\w*|shared)(_|$)/;
const spaced = (name: string): string => name.replace(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase();
export const saysWho = (name: string): boolean => FROM.test(spaced(name)) && !TO.test(spaced(name));

// ---------- one idea ----------

type Docs = Map<string, Record<string, Wire>>;
/** jobs/a/faqs/b → jobs/{}/faqs/{}: a place, whichever document it is. */
const placeOf = (path: string): string => path.split("/").map((p, i) => (i % 2 ? "{}" : p)).join("/");

interface Change {
  path: string;
  kind: "new" | "changed" | "gone";
  fields?: Fields;
}
function changes(before: Docs, after: Docs): Change[] {
  const out: Change[] = [];
  for (const [path, fields] of after) {
    const was = before.get(path);
    if (!was || JSON.stringify(was) !== JSON.stringify(fields)) out.push({ path, kind: was ? "changed" : "new", fields: fieldsOf(fields) });
  }
  for (const path of before.keys()) if (!after.has(path)) out.push({ path, kind: "gone" });
  return out;
}
/** What was done about somebody's record: to the record itself, or somewhere else with something of it. */
const about = (all: Change[], who: Me, own: string): Set<string> => new Set(all.filter((c) => c.path === own || (c.fields && isOf(c.fields, who))).map((c) => `${c.kind} ${placeOf(c.path)}`));

export type Db = Pick<Emulator, "all" | "clear" | "get" | "write">;

/** The names in a pattern like questions/{id}, from a path that fits it. */
export function paramsIn(pattern: string, path: string): Record<string, string> | undefined {
  const [want, have] = [pattern.replace(/^\/|\/$/g, "").split("/"), path.split("/")];
  if (want.length !== have.length) return undefined;
  const out: Record<string, string> = {};
  for (const [i, w] of want.entries()) {
    const name = /^\{(\w+)\}$/.exec(w)?.[1];
    if (name) out[name] = have[i]!;
    else if (w !== have[i]) return undefined;
  }
  return out;
}

/** What the project's own code says. */
export interface CodeSays {
  /** The fields it puts in a new record, by the collection's place. */
  sends: (collection: string) => string[];
  /** It has something to do with a field of this name. */
  uses: (field: string) => boolean;
}

export async function tryIdea(db: Db, jobs: Jobs, idea: JobIdea, code: CodeSays): Promise<Case> {
  const untested = (why: string): Case => ({ result: "untested", why });
  const job = await jobs.info(idea.run);
  const recordOf = (who: Me) => `${idea.collection}/${who.uid}`;
  const params = job.on && paramsIn(job.on.pattern, recordOf(ME));
  if (job.on && !params) return untested(`${idea.run} doesn't run for documents in ${idea.collection}`);
  if (job.on && idea.tries === "stops") return untested(`${idea.run} runs for one document at a time, so failing on one doesn't stop it for the others`);

  const needs = idea.needs.map((d) => ({ path: String(fill(d.path, ME, OTHER)), fields: record(d.fields, ME, OTHER) }));
  const left = new Map<string, Doc>();
  const start = async (): Promise<void> => {
    await db.clear();
    if (needs.length && (await db.write(needs.map((d) => ({ set: d.path, data: d.fields })), "admin")).status !== 200) throw new EmulatorError("Firebase's emulator didn't take the documents this needs");
  };
  /** Added by somebody signed in, past the project's own rules. */
  const add = async (who: Me, fields: Data): Promise<number> => {
    const w: Write = { set: recordOf(who), data: fields, when: "new" };
    const { status } = await db.write([w], who);
    if (status === 200) left.set(recordOf(who), { path: recordOf(who), fields: fieldsOf((await db.all()).get(recordOf(who))), write: writeIn(w, STEPS_ROOT) });
    return status;
  };
  /** Let it run over what's there now. */
  const go = async (who: Me[]): Promise<{ did: Did; done: Change[] }> => {
    const before = await db.all();
    let did: Did = { ok: true };
    for (const w of job.on ? who : [ME]) {
      did = await jobs.run(idea.run, job.on ? recordOf(w) : undefined);
      if (!did.ok) break;
    }
    return { did, done: changes(before, await db.all()) };
  };
  const good = (who: Me) => record(idea.good, who, who === ME ? OTHER : ME);

  // An ordinary day first: both send what the app sends, and it does something with each.
  await start();
  for (const who of [ME, OTHER]) if ((await add(who, good(who))) !== 200) return untested(`The rules don't take the record that's meant to be an ordinary one in ${idea.collection}`);
  const usual = await go([ME, OTHER]);
  if (!usual.did.ok) return untested(`${idea.run} fails on an ordinary record too: ${usual.did.error}`);
  const theirs = about(usual.done, OTHER, recordOf(OTHER));
  if (!theirs.size) return untested(`${idea.run} does nothing with an ordinary record in ${idea.collection}`);

  const bad: Data = { ...good(ME), ...record(idea.add ?? {}, ME, OTHER), ...record(idea.set ?? {}, ME, OTHER) };
  for (const f of idea.leave_out ?? []) delete bad[f];
  await start();
  const status = await add(ME, bad);
  if (status === 403) return { result: "nothing", refused: true, why: `The rules refuse that record in ${idea.collection}` };
  if (status !== 200) return untested("The database didn't take the record");
  const shown = { run: idea.run, tries: idea.tries, needs: needs.map((d): Doc => ({ path: d.path, fields: undefined, write: writeIn({ set: d.path, data: d.fields }, STEPS_ROOT) })), bad: left.get(recordOf(ME))!, ...(job.on ? { on: { params: params!, kind: job.on.kind, old: job.on.old } } : {}) };

  if (idea.tries === "stops") {
    if ((await add(OTHER, good(OTHER))) !== 200) return untested("The rules don't take somebody else's ordinary record any more");
    let error = "";
    // Again, as it would the next time it's due.
    for (let time = 0; time < 2; time++) {
      const { did, done } = await go([ME, OTHER]);
      if (did.ok) return { result: "nothing", refused: false, why: `${idea.run} gets past that record` };
      if ([...about(done, OTHER, recordOf(OTHER))].some((c) => theirs.has(c))) return { result: "nothing", refused: false, why: `${idea.run} fails, and still does what it does for others` };
      error = did.error;
    }
    return { result: "shown", shown: { ...shown, good: left.get(recordOf(OTHER))!, error } };
  }

  const { did, done } = await go([ME]);
  if (!did.ok) return { result: "nothing", refused: false, why: `${idea.run} fails on that record: ${did.error}` };
  const usually = new Set([...Object.keys(idea.good), ...code.sends(placeOf(`${idea.collection}/x`).replace(/\/\{\}$/, ""))]);
  for (const c of done) {
    if (!c.fields || c.path === recordOf(ME) || !holds(c.fields, textOf(ME))) continue;
    const names = [...new Set(texts(c.fields).filter(([name, t]) => t === OTHER.uid && name in (idea.add ?? {}) && !usually.has(name) && saysWho(name)).map(([name]) => name))];
    if (!names.length) continue;
    // A field nobody looks at says nothing to anybody.
    if (!names.some(code.uses)) return untested(`${idea.run} copies ${names.join(" and ")}, and nothing in the code uses ${names.length > 1 ? "those" : "that"}`);
    // Could they have written that there themselves, then the function has nothing to do with it.
    const fields = (await db.all()).get(c.path)!;
    const place = c.path.slice(0, c.path.lastIndexOf("/"));
    const direct = await Promise.all([{ set: `${place}/a-direct`, when: "new" as const }, { set: c.path }].map((w) => db.write([{ ...w, wire: fields, data: {} }], ME)));
    if (direct.some((a) => a.status !== 403)) return { result: "nothing", refused: false, why: `They can write that in ${placeOf(c.path)} themselves` };
    const sees = async (as: Asker) => (await db.get(c.path, as)).status === 200;
    const open = await sees(undefined);
    if (!open && !(await sees(THIRD)) && !(await sees(OTHER))) return { result: "nothing", refused: false, why: `${idea.run} writes it where nobody else can read it` };
    return { result: "shown", shown: { ...shown, wrote: { path: c.path, fields: c.fields }, names, ...(open ? { open: true as const } : {}) } };
  }
  return { result: "nothing", refused: false, why: `${idea.run} writes nothing in somebody else's name` };
}

// ---------- the project's functions ----------

/** Loads the functions and runs one, the way Firebase would. In a process of its own each time, with nothing left over. */
const RUNNER = String.raw`
const { createRequire } = require("node:module");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
let text = "";
process.stdin.on("data", (c) => (text += c)).on("end", async () => {
  const { mark, name, doc, kind, old, params } = JSON.parse(text);
  const done = (o) => process.stdout.write("\n" + mark + JSON.stringify(o) + "\n", () => process.exit(0));
  const said = (e) => String((e && (e.name && e.message !== undefined ? e.name + ": " + e.message : e.message)) || e);
  const here = createRequire(join(process.cwd(), "package.json"));
  const all = {};
  try {
    const mod = await import(pathToFileURL(here.resolve(process.cwd())).href);
    const walk = (o, at, depth) => {
      for (const [k, v] of Object.entries(o)) {
        if (typeof v === "function" && (v.__endpoint || v.__trigger)) all[[...at, k].join("-")] = v;
        else if (v && typeof v === "object" && depth < 3) walk(v, [...at, k], depth + 1);
      }
    };
    walk({ ...(mod.default && typeof mod.default === "object" ? mod.default : {}), ...mod, default: undefined }, [], 0);
  } catch (e) {
    return done({ wont: said(e) });
  }
  const fn = all[name.replace(/\./g, "-")];
  if (!fn) return done({ missing: Object.keys(all) });
  if (!kind) {
    const [e, t] = [fn.__endpoint || {}, fn.__trigger || {}];
    const ev = e.eventTrigger || t.eventTrigger;
    const f = (ev && ev.eventFilters) || {};
    const pattern = ev && ((ev.eventFilterPathPatterns || {}).document || f.document || String(f.resource || ev.resource || "").split("/documents/")[1]);
    return done({ schedule: Boolean(e.scheduleTrigger || t.schedule), type: ev ? String(ev.eventType) : "", pattern: pattern ? String(pattern) : "" });
  }
  if (typeof fn.run !== "function") return done({ wont: name + " can't be run by itself" });
  try {
    const time = new Date().toISOString();
    if (kind === "schedule") {
      const at = { scheduleTime: time, jobName: name, timestamp: time, eventId: "1", eventType: "google.pubsub.topic.publish", params: {} };
      await fn.run(at, at);
    } else {
      let data;
      try {
        const { getApps, initializeApp } = here("firebase-admin/app");
        if (!getApps().length) initializeApp();
        const db = here("firebase-admin/firestore").getFirestore();
        data = await db.doc(doc).get();
        if (kind === "written") data = { before: await db.doc(doc + "-before").get(), after: data };
      } catch (e) {
        return done({ wont: said(e) });
      }
      if (old) await fn.run(data, { params, timestamp: time, eventId: "1", eventType: "", resource: { service: "firestore.googleapis.com", name: doc } });
      else await fn.run({ data, params, document: doc, id: "1", time, type: "", source: "", specversion: "1.0" });
    }
    done({ ok: true });
  } catch (e) {
    done({ ok: false, error: said(e) });
  }
});`;

const SECONDS = 90;

/** What the runner says, or an error when that can't be told. */
function start(folder: string, env: NodeJS.ProcessEnv, what: object): Promise<Record<string, unknown>> {
  const mark = randomBytes(12).toString("hex");
  return new Promise((ok, bad) => {
    const child = spawn(process.execPath, ["-e", RUNNER], { cwd: folder, env, stdio: ["pipe", "pipe", "pipe"] });
    let [out, err] = ["", ""];
    const settled = stopWithUs(() => child.kill("SIGKILL"));
    let late = false;
    const timer = setTimeout(() => ((late = true), child.kill("SIGKILL")), SECONDS * 1000);
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ mark, ...what }));
    child.stdout.on("data", (c: Buffer) => (out = (out + c.toString()).slice(-200_000)));
    child.stderr.on("data", (c: Buffer) => (err = (err + c.toString()).slice(-20_000)));
    child.on("error", bad);
    child.on("close", () => {
      clearTimeout(timer);
      settled();
      const line = out.split("\n").filter((l) => l.startsWith(mark)).at(-1);
      if (late) return bad(new CantRunError(`It wasn't done after ${SECONDS} seconds`));
      if (!line) return bad(new CantRunError(`It stopped by itself${err.trim() ? `: ${err.trim().split("\n").at(-1)}` : ""}`));
      ok(JSON.parse(line.slice(mark.length)) as Record<string, unknown>);
    });
  });
}

const short = (said: unknown): string => {
  const t = plain(String(said)).replace(/\s+/g, " ").trim();
  return t.length > 300 ? `${t.slice(0, 297)}...` : t;
};

/** The functions in a folder, run against this database and nothing else. */
export function jobsIn(folder: string, emulator: Pick<Emulator, "origin" | "project">, env: NodeJS.ProcessEnv = process.env): Jobs {
  const own: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(env).filter(([k]) => PASSED_ON.test(k))),
    FIRESTORE_EMULATOR_HOST: new URL(emulator.origin).host,
    GCLOUD_PROJECT: emulator.project,
    GOOGLE_CLOUD_PROJECT: emulator.project,
    FIREBASE_CONFIG: JSON.stringify({ projectId: emulator.project }),
    FUNCTIONS_EMULATOR: "true",
  };
  const known = new Map<string, JobInfo>();
  const info = async (name: string): Promise<JobInfo> => {
    if (known.has(name)) return known.get(name)!;
    const got = await start(folder, own, { name });
    if (got.wont !== undefined) throw new CantRunError(`The functions don't start: ${short(got.wont)}`);
    if (Array.isArray(got.missing)) throw new CantRunError(`There's no function called ${name}`);
    const type = String(got.type ?? "");
    const kind = /[./](created?)$/.test(type) ? "created" : /[./](written|write)$/.test(type) ? "written" : undefined;
    if (!got.schedule && !(kind && got.pattern && /firestore/.test(type))) throw new CantRunError(`${name} isn't run at set times, or when a document is added`);
    const job: JobInfo = got.schedule ? {} : { on: { pattern: String(got.pattern), kind: kind!, old: type.startsWith("providers/") } };
    known.set(name, job);
    return job;
  };
  return {
    info,
    run: async (name, doc) => {
      const { on } = await info(name);
      const got = await start(folder, own, { name, kind: on?.kind ?? "schedule", ...(on && doc ? { doc, old: on.old, params: paramsIn(on.pattern, doc) } : {}) });
      if (got.ok === true) return { ok: true };
      if (got.ok === false) return { ok: false, error: short(got.error) };
      throw new CantRunError(short(got.wont ?? "It can't be run"));
    },
  };
}

/** Everything once, on an emulator of its own. An idea that can't be tried says why, and takes nothing else down. */
export async function tryBackend(dir: string, input: BackendInput, log: (l: string) => void = () => {}): Promise<Case[]> {
  const folder = join(dir, input.folder);
  if (!existsSync(join(folder, "package.json"))) throw new EmulatorError(`There's no package.json in ${input.folder}`);
  const emulator = await startEmulator(readFileSync(join(dir, input.rules), "utf8").replace(/^\uFEFF/, ""), await findTools(dir), log);
  try {
    const jobs = jobsIn(folder, emulator);
    const files = codeIn(dir);
    const app = readCode(new Map([...files].filter(([file]) => !file.startsWith(`${input.folder}/`))));
    const code: CodeSays = { sends: (place) => app.find((c) => c.path === place)?.added ?? [], uses: (field) => [...files.values()].some((text) => new RegExp(`\\b${field}\\b`).test(text)) };
    const out: Case[] = [];
    for (const idea of input.ideas) {
      log(`Running ${idea.run} on a record in ${idea.collection}`);
      const got = await tryIdea(emulator, jobs, idea, code).catch((err: Error): Case => {
        if (!(err instanceof CantRunError || err instanceof EmulatorError)) throw err;
        return { result: "untested", why: err.message };
      });
      out.push(got.result === "shown" ? { ...got, shown: { ...got.shown, folder: input.folder } } : got);
    }
    return out;
  } finally {
    await emulator.stop();
  }
}
