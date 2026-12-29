// A repo somebody else wrote, tested inside Docker. Its containers get the files Git tracks and nothing
// else of this computer: no folder of it is shared with them, no setting or key is passed on. They have
// no network at all. While packages install, there's one way out, through the gateway (gateway.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { stopWithUs } from "../copy/copy.js";
import type { BackendInput, Case } from "../firebase/backend.js";
import type { Said } from "./inside.js";
import { isLeft, LABEL, markOf, removeNow, tempFolder } from "./leftovers.js";
import { ContributeError, InstallError, NotStartedError, type Step } from "./source.js";
import { tail, whatFailed } from "../said.js";
import { clean } from "./text.js";
import type { Hooks, Tested, TestInput } from "./test.js";

// Set by the single-file build: see version.ts.
declare const __SENTINLY_VERSION__: string | undefined;

/** A container ends by itself after this many seconds, whatever happened to Sentinly. */
const LIFE = 3 * 60 * 60;
const MINUTES = { packages: 20, build: 15, test: 30 };

/** What every container is held to. */
const HELD = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "2048", "--memory", "4g", "--init", "--rm"];
/** Docker's own settings can hold a proxy with a password, which it hands to every container unless told otherwise. */
const NO_PROXY_SETTINGS = ["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((n) => ["-e", `${n}=`, "-e", `${n.toLowerCase()}=`]);

const HOME = "/home/node";
const REPO = `${HOME}/repo`;
/** A volume the installed repo is kept in, for each test to start from a copy of. */
const KEPT = "/kept";
const INSIDE = "/opt/sentinly/inside.cjs";
const NODE = "/usr/local/bin/node";

export const FIREBASE_TOOLS = "15.33.0";
/**
 * Node with Java and Firebase's emulator, which are fetched while it's made: a test has no network to do it.
 * The emulator is 130 MB, and Firebase's own download starts over when the connection drops, so curl gets
 * it first. Firebase then only checks it.
 */
const FIREBASE_IMAGE = `FROM eclipse-temurin:21-jre AS java
FROM node:24
COPY --from=java /opt/java/openjdk /opt/java/openjdk
ENV JAVA_HOME=/opt/java/openjdk PATH=/opt/java/openjdk/bin:$PATH
RUN npm install -g --no-audit --no-fund firebase-tools@${FIREBASE_TOOLS}
USER node
WORKDIR /home/node
RUN node -p "const e = require('/usr/local/lib/node_modules/firebase-tools/lib/emulator/downloadableEmulatorInfo.json').firestore; e.remoteUrl + ' ' + e.downloadPathRelativeToCacheDir" > emulator.txt \\
  && mkdir -p .cache/firebase/emulators && read url file < emulator.txt \\
  && for i in 1 2 3 4 5 6 7 8; do curl -fsSL -C - --connect-timeout 30 --speed-limit 1000 --speed-time 60 -o ".cache/firebase/emulators/$file" "$url" && break; sleep 3; done \\
  ; firebase setup:emulators:firestore
`;

interface Ran {
  code: number | null;
  output: string;
  /** It was stopped for taking too long. */
  late: boolean;
}

/** The docker commands under way, and when each is over. */
const running = new Map<ChildProcess, { finish: boolean; over: Promise<void> }>();
/** Sentinly was told to stop: nothing new starts, and nothing that was under way goes on. */
let stopping = false;

/**
 * Start a docker command. One that has to finish isn't ended by Ctrl+C, which goes to everything in the
 * terminal: a container that Docker was still making would be there after its command is gone.
 */
function start(args: string[], stdin: "pipe" | "ignore", finish = false): ChildProcess {
  const child = spawn("docker", args, { stdio: [stdin, "pipe", "pipe"], detached: finish && process.platform !== "win32" });
  const over = new Promise<void>((ok) => child.on("error", () => ok()).on("close", () => ok())).then(() => void running.delete(child));
  running.set(child, { finish, over });
  return child;
}

interface DockerOptions {
  stdin?: string;
  minutes?: number;
  /** It's waited for when Sentinly is stopped. */
  finish?: boolean;
  /** Part of the stopping itself. */
  last?: boolean;
}

function docker(args: string[], options: DockerOptions = {}): Promise<Ran> {
  return new Promise((ok) => {
    if (stopping && !options.last) return;
    const child = start(args, options.stdin === undefined ? "ignore" : "pipe", options.finish || options.last);
    let output = "";
    let late = false;
    const timer = options.minutes ? setTimeout(() => ((late = true), child.kill("SIGKILL")), options.minutes * 60_000) : undefined;
    const add = (chunk: Buffer) => {
      // Only the end of a long story is ever shown.
      output = (output + chunk.toString("utf8")).slice(-200_000);
    };
    const end = (code: number | null) => {
      clearTimeout(timer);
      if (!stopping || options.last) ok({ code, output, late });
    };
    child.stdout!.on("data", add);
    child.stderr!.on("data", add);
    child.on("error", (err) => (add(Buffer.from(String(err.message))), end(null)));
    child.on("close", end);
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.stdin);
  });
}

/** How long to wait for Docker to remove something. After that it's left to the next run. */
const PATIENCE = 60_000;

/** The containers whose mark this says yes to. */
async function containersOf(which: (mark: string) => boolean): Promise<string[]> {
  const list = await docker(["ps", "-a", "--filter", `label=${LABEL}`, "--format", `{{.ID}} {{.Label "${LABEL}"}}`], { last: true, minutes: 1 });
  if (list.code !== 0) return [];
  return list.output.split("\n").map((l) => l.trim().split(" ")).filter(([id, mark]) => id && mark && which(mark)).map(([id]) => id!);
}

/** Remove them, with their volumes. A busy Docker says it's done while it's still removing one, so they're looked for until they're gone. */
async function removeContainers(which: (mark: string) => boolean): Promise<void> {
  const until = Date.now() + PATIENCE;
  for (let left = await containersOf(which); left.length && Date.now() < until; left = await containersOf(which)) {
    await docker(["rm", "-f", "-v", ...left], { last: true, minutes: 2 });
    await new Promise((ok) => setTimeout(ok, 200));
  }
}

const SIGNALS = [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const;
/** On Ctrl+C: let the last docker command return, and only then remove this run's containers. Before that there may be one more to come. */
function stopInOrder(mark: string, log: (l: string) => void): () => void {
  let since = 0;
  const handlers = SIGNALS.map(([signal, number]) => {
    const handler = () => {
      // npx passes on what the terminal already sent. Later than that it's somebody who won't wait.
      if (since) return Date.now() - since > 1000 ? process.exit(128 + number) : undefined;
      since = Date.now();
      // With two runs under way, each hears it.
      if (!stopping) log("Stopping, and removing its containers");
      stopping = true;
      const inOrder = async () => {
        for (const [child, { finish }] of running) if (!finish) child.kill("SIGKILL");
        await Promise.all([...running.values()].map((r) => r.over));
        await removeContainers((m) => m === mark);
      };
      void Promise.race([inOrder(), new Promise((ok) => setTimeout(ok, PATIENCE))]).finally(() => process.exit(128 + number));
    };
    process.on(signal, handler);
    return () => process.off(signal, handler);
  });
  return () => handlers.forEach((off) => off());
}

async function must(what: string, args: string[], options?: DockerOptions): Promise<string> {
  const r = await docker(args, options);
  if (r.code !== 0) throw new ContributeError(`Docker couldn't ${what}:\n${tail(r.output, 6)}`);
  return r.output.trim();
}

/** Undefined when Docker is there and can be used. Otherwise why not, in a sentence. */
export async function dockerProblem(): Promise<string | undefined> {
  const r = await docker(["version", "--format", "{{.Server.Os}}"], { minutes: 0.5 });
  if (r.code === null && /ENOENT/.test(r.output)) return "Docker isn't installed.";
  if (r.late) return "Docker is installed, but it doesn't answer.";
  if (r.code !== 0) return /permission denied/i.test(r.output) ? "Docker is installed, but your account isn't allowed to use it." : "Docker is installed, but it isn't running.";
  return /linux/.test(r.output) ? undefined : "Docker is set to Windows containers, and Sentinly needs Linux ones.";
}

/** The one file that goes in: made by the build, or kept inside the single-file download. */
function insideFile(temp: string): string {
  const beside = typeof __SENTINLY_VERSION__ === "string" ? undefined : fileURLToPath(new URL("./inside.cjs", import.meta.url));
  if (beside) {
    if (!existsSync(beside)) throw new Error("dist/contribute/inside.cjs is missing: run npm run build");
    return beside;
  }
  const { getAsset } = createRequire(process.execPath)("node:sea") as { getAsset: (name: string, encoding: string) => string };
  const file = join(temp, "inside.cjs");
  writeFileSync(file, getAsset("inside.cjs", "utf8"));
  return file;
}

async function has(image: string): Promise<boolean> {
  return (await docker(["image", "inspect", "--format", "{{.Id}}", image])).code === 0;
}

async function imageFor(node: 22 | 24, firebase: boolean, log: (l: string) => void): Promise<string> {
  if (!firebase) {
    const image = `node:${node}`;
    if (!(await has(image))) {
      log(`Getting Docker's ${image} image. That's only needed once`);
      await must(`get the ${image} image`, ["pull", "-q", image]);
    }
    return image;
  }
  const image = `sentinly-firebase:${createHash("sha256").update(FIREBASE_IMAGE).digest("hex").slice(0, 12)}`;
  if (!(await has(image))) {
    log("Making a Docker image with Java and Firebase's emulator in it. It's a big download, and only needed once");
    await must("make the image with Firebase's emulator", ["build", "-q", "-t", image, "-"], { stdin: FIREBASE_IMAGE });
  }
  return image;
}

/** Installs go through the relay. Browsers and other big things tests of a screen need are left out. */
const INSTALL_ENV: Record<string, string> = {
  ...Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "YARN_HTTP_PROXY", "YARN_HTTPS_PROXY"].map((n) => [n, "http://127.0.0.1:3128"])),
  NO_PROXY: "localhost,127.0.0.1",
  no_proxy: "localhost,127.0.0.1",
  // Node's own fetch only looks at the ones above when it's told to.
  NODE_USE_ENV_PROXY: "1",
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  PUPPETEER_SKIP_DOWNLOAD: "1",
  PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: "1",
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
  CYPRESS_INSTALL_BINARY: "0",
  ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
  NEXT_TELEMETRY_DISABLED: "1",
  HUSKY: "0",
  // A package named by its place on GitHub is fetched over https: there's no SSH key in here.
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "url.https://github.com/.insteadOf",
  GIT_CONFIG_VALUE_0: "ssh://git@github.com/",
  GIT_CONFIG_KEY_1: "url.https://github.com/.insteadOf",
  GIT_CONFIG_VALUE_1: "git@github.com:",
};

export interface DockerJob {
  /** A folder with the repo's tracked files, and nothing else. */
  files: string;
  node: 22 | 24;
  firebase: boolean;
  steps: Step[];
}

export interface DockerRuns {
  /** Test the repo on a fresh copy. The packages were installed once; everything else starts over. */
  test: (input: TestInput, hooks: Hooks) => Promise<Tested>;
  /** Run the project's own Firebase functions on some records, on a fresh copy too. */
  backend: (input: BackendInput, hooks: Hooks) => Promise<Case[]>;
  /** What a build step said when it failed. The app may start without it. */
  buildFailed?: string;
}

/** Put the repo in a container, install its packages, and give `use` a way to test it as often as it likes. All of it is gone afterwards. */
export async function inDocker<T>(job: DockerJob, log: (l: string) => void, detail: (l: string) => void, use: (runs: DockerRuns) => Promise<T>): Promise<T> {
  const id = randomBytes(6).toString("hex");
  const mark = markOf(id);
  // For an end that nothing can wait for, like process.exit in the middle.
  const forget = stopWithUs(() => removeNow(mark));
  const stopListening = stopInOrder(mark, log);
  const { dir: temp, remove: removeTemp } = tempFolder("docker");
  /** A container that does nothing by itself, with Sentinly's file in it. */
  const box = async (name: string, image: string, options: string[], command: string[] = ["sleep", String(LIFE)]): Promise<string> => {
    const full = `sentinly-${id}-${name}`;
    const [entry, ...args] = command;
    await must("make a container", ["create", "--name", full, "--label", `${LABEL}=${mark}`, ...HELD, ...NO_PROXY_SETTINGS, ...options, "--entrypoint", entry!, image, ...args], { finish: true });
    await must("copy Sentinly into the container", ["cp", "-q", inside, `${full}:/opt/sentinly/`]);
    return full;
  };
  const remove = (name: string) => docker(["rm", "-f", "-v", name], { finish: true });
  let inside = "";
  try {
    // What a run that was killed left behind: its containers would stay for hours, or for good once paused.
    await removeContainers((m) => isLeft(m));
    const image = await imageFor(job.node, job.firebase, log);
    // As a folder, so it can be copied to one that isn't there yet.
    const folder = join(temp, "sentinly");
    mkdirSync(folder, { mode: 0o755 });
    writeFileSync(join(folder, "inside.cjs"), readFileSync(insideFile(temp)), { mode: 0o644 });
    inside = `${folder}/.`;

    let gateway: string | undefined;
    if (job.steps.length) {
      // Its volume is where the socket is that the other container can use. The gateway runs only our own code.
      gateway = await box("gateway", image, ["-u", "0", "-v", "/gateway"], [NODE, INSIDE, "gateway"]);
      await must("start the gateway", ["start", gateway]);
    }
    const work = await box("work", image, ["--network", "none", "-u", "node", "-w", HOME, "-v", KEPT, ...(gateway ? ["--volumes-from", `${gateway}:ro`] : [])]);
    await must("start a container", ["start", work]);
    await must("copy the repo's files into the container", ["cp", "-q", `${job.files}/.`, `${work}:/opt/repo`]);
    // Files copied in belong to root, and nothing in here can change that. Its own copy belongs to the user it runs as.
    await must("copy the repo's files inside the container", ["exec", work, "cp", "-RP", "/opt/repo", REPO]);

    let buildFailed: string | undefined;
    // pnpm and yarn come with Node's image, switched off.
    const otherManager = job.steps.some((s) => s.tries.some((t) => /^(pnpm|yarn) /.test(t)));
    const turnOn = async (name: string) => void (otherManager && (await must("turn on the package manager", ["exec", "-u", "0", "-w", "/", name, "corepack", "enable"])));
    await turnOn(work);
    if (gateway) {
      await must("start the relay", ["exec", "-d", work, NODE, INSIDE, "relay"]);
      for (const step of job.steps) {
        log(step.what === "packages" ? "Installing its packages inside Docker" : "Building it inside Docker");
        const failed = await runStep(work, step, detail);
        if (failed === undefined) continue;
        if (step.what === "packages") throw new (isDownload(failed) ? ContributeError : InstallError)(`Its packages didn't install, so nothing was tested. This is what ${step.tries[0]!.split(" ")[0]} said:\n${failed}`);
        buildFailed = failed;
        detail(`The build failed, so it's tried without:\n${failed}`);
      }
    }
    // The home folder too: that's where package managers keep themselves. Not Docker's own way of keeping a
    // container, commit: it fails now and then when several run at once.
    await must("make room for the installed packages", ["exec", "-u", "0", work, "chmod", "777", KEPT]);
    await must("keep the installed packages", ["exec", work, "cp", "-a", HOME, `${KEPT}/home`]);
    if (gateway) await remove(gateway);
    // Anything an install script left running stops here. The volume stays for as long as the container does.
    await must("stop what the installs left running", ["pause", work]);

    let runs = 0;
    const fresh = async <R>(talk: (name: string) => Promise<R>): Promise<R> => {
      const name = await box(`test${++runs}`, image, ["--network", "none", "-u", "node", "-w", HOME, "--volumes-from", `${work}:ro`]);
      await must("start a container", ["start", name]);
      try {
        await turnOn(name);
        await must("copy the installed repo", ["exec", name, "cp", "-a", `${KEPT}/home/.`, HOME]);
        return await talk(name);
      } finally {
        await remove(name);
      }
    };
    return await use({
      ...(buildFailed ? { buildFailed } : {}),
      test: (input, hooks) => fresh((name) => converse(name, "test", input, hooks, testedIn)),
      backend: (input, hooks) => fresh((name) => converse(name, "backend", input, hooks, (said) => casesIn(said, input.ideas.length))),
    });
  } finally {
    await removeContainers((m) => m === mark);
    forget();
    stopListening();
    removeTemp();
  }
}

const TOO_LONG = "It wasn't done after";
/** Packages that were slow to come, or didn't: another version of Node.js won't change that. */
export const isDownload = (failed: string): boolean => failed.startsWith(TOO_LONG) || /\b(ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_SOCKET_TIMEOUT|ERR_PNPM_META_FETCH_FAIL)\b/.test(failed);

/** Undefined when one of its commands worked, else what the first one said. */
async function runStep(container: string, step: Step, detail: (l: string) => void): Promise<string | undefined> {
  const env = { ...INSTALL_ENV, ...(step.what === "packages" ? { CI: "true" } : {}) };
  const flags = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  let first: string | undefined;
  for (const command of step.tries) {
    detail(`In ${step.folder}: ${command}`);
    const r = await docker(["exec", ...flags, "-w", `${REPO}/${step.folder}`, container, ...command.split(" ")], { minutes: MINUTES[step.what] });
    if (r.code === 0) return undefined;
    // The program outside is gone, but what it started in there isn't.
    if (r.late) return `${TOO_LONG} ${MINUTES[step.what]} minutes, so it was stopped.`;
    first ??= r.code === 137 ? `It ran out of memory.\n${tail(r.output)}` : whatFailed(r.output);
  }
  return first;
}

/** Run something inside, and pass on what it says and asks. Whatever comes out was near the repo's code, so it's only read as data. */
function converse<R>(container: string, what: "test" | "backend", input: TestInput | BackendInput, hooks: Hooks, read: (said: Said) => R | undefined): Promise<R> {
  const mark = randomBytes(12).toString("hex");
  return new Promise((ok, bad) => {
    const child = start(["exec", "-i", "-w", REPO, container, NODE, INSIDE, what], "pipe");
    const [stdin, stdout, stderr] = [child.stdin!, child.stdout!, child.stderr!];
    let errors = "";
    let settled = false;
    const timer = setTimeout(() => end(() => bad(new ContributeError(`Testing it wasn't done after ${MINUTES.test} minutes, so it was stopped.`))), MINUTES.test * 60_000);
    const end = (how: () => void) => {
      if (settled || stopping) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      how();
    };
    stdin.on("error", () => {});
    stdin.write(`${JSON.stringify({ mark, input })}\n`);
    stderr.on("data", (c: Buffer) => (errors = (errors + c.toString("utf8")).slice(-20_000)));
    createInterface({ input: stdout }).on("line", (line) => {
      if (settled || !line.startsWith(mark)) return;
      let said: Said;
      try {
        said = JSON.parse(line.slice(mark.length)) as Said;
      } catch {
        return;
      }
      if (said.type === "log") hooks.log(clean(String(said.line)));
      else if (said.type === "detail") hooks.detail(clean(String(said.line)));
      else if (said.type === "ask") {
        const answer = hooks.ask ? hooks.ask(clean(String(said.question))) : Promise.resolve("");
        void answer.then((a) => stdin.write(`${JSON.stringify({ answer: a })}\n`));
      } else if (said.type === "failed") {
        const message = clean(String(said.message));
        end(() => bad(said.start === true ? new NotStartedError(message) : said.known ? new ContributeError(message) : new Error(message)));
      } else if (said.type === "done" || said.type === "ran") {
        const result = read(said);
        end(() => (result ? ok(result) : bad(new ContributeError("What came out of the container isn't a result Sentinly can read."))));
      }
    });
    child.on("error", (err) => end(() => bad(err)));
    child.on("close", (code) => end(() => bad(new ContributeError(code === 137 ? "The test ran out of memory: Docker gave it 4 GB." : `The test stopped by itself.\n${tail(errors)}`))));
  });
}

function testedIn(said: Said): Tested | undefined {
  if (said.type !== "done") return undefined;
  const { config, ...rest } = said.tested as Tested;
  const tested = { ...clean(rest), config: String(config) };
  return looksRight(tested) ? tested : undefined;
}

function casesIn(said: Said, count: number): Case[] | undefined {
  const cases = said.type === "ran" ? clean(said.cases as Case[]) : undefined;
  const doc = (d: unknown) => typeof (d as { path?: unknown } | undefined)?.path === "string";
  const right = (c: Case) => (c?.result === "shown" ? typeof c.shown?.run === "string" && doc(c.shown.bad) && Array.isArray(c.shown.needs) && c.shown.needs.every(doc) : (c?.result === "nothing" || c?.result === "untested") && typeof c.why === "string");
  return Array.isArray(cases) && cases.length === count && cases.every(right) ? cases : undefined;
}

const looksRight = (t: Tested): boolean => {
  const texts = (o: object, keys: string[]) => keys.every((k) => typeof (o as Record<string, unknown>)[k] === "string");
  return (
    Array.isArray(t.lock?.entries) &&
    t.lock.entries.every((e) => e && typeof e === "object" && texts(e, ["id", "action", "role", "target", "pass", "result", "colour", "why"]) && Array.isArray(e.leaks) && Array.isArray(e.fields)) &&
    Array.isArray(t.assumptions) &&
    t.assumptions.every((a) => a && typeof a === "object" && texts(a, ["about", "kind", "confidence", "by"])) &&
    Array.isArray(t.result?.tries) &&
    Array.isArray(t.result?.skipped)
  );
};
