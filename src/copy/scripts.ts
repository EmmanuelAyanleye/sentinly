// What a start command really runs, read from the project's scripts before anything is started.
// The guard is loaded by Node.js, through NODE_OPTIONS. A script that replaces that setting, or
// runs something other than Node.js, would run without it, so Sentinly doesn't start it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { readShell, type ShellWord } from "./shell.js";

/** Bun or Deno as a command of its own in a line of shell. They don't read NODE_OPTIONS. */
export const ANOTHER_RUNTIME = /(?:^|[\s;&|("'`/\\])(?:bunx?|deno)(?:\.exe)?(?=$|[\s;&|)"'`])/;
/** Setting or clearing the option the guard is loaded with. */
export const SKIPS_GUARD = /NODE_OPTIONS|node[-_]options|\benv\s+(?:-\S*\s+)*-(?:i\b|\s|-ignore-environment)/;

const NODE_TOOLS = /^(node|nodejs|npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack)$/i;
/** Package managers' own commands that install something, or fetch a package to run it. */
export const INSTALLS = /^(i|install|ci|cit|add|update|up|upgrade|remove|rm|uninstall|link|unlink|rebuild|dedupe|prune|dlx|install-ci-test|import)$/i;
/** Shell words that change nothing but the shell itself, or only print. */
const SHELL_WORDS = /^(cd|echo|printf|true|false|:|exit|export|set|sleep|wait|test|\[|clear|if|then|else|fi)$/i;
/** These change files, so only by a path inside the copy. */
const FILE_WORDS = /^(mkdir|cp|mv|rm|touch|ln|copy|xcopy|del|rmdir|md|rd)$/i;
/** Packages that stop whatever listens on a port: the developer's own server, most likely. */
const STOPS_OTHERS = /^(kill-port|fkill|fkill-cli|kill-my-port|npx-kill-port)$/i;
const RUNS_COMMANDS = /^(cross-env|cross-env-shell|env|exec|time|nice|dotenv|dotenvx|npx|concurrently|conc|run-p|run-s|npm-run-all|start-server-and-test|--|-[-\w=]*)$/i;

interface Scripts {
  dir: string;
  scripts: Record<string, string>;
}

const scriptsOf = (dir: string): Record<string, string> => {
  try {
    return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    return {};
  }
};

function packagesUnder(dir: string, depth = 0, out: Scripts[] = []): Scripts[] {
  if (existsSync(join(dir, "package.json"))) out.push({ dir, scripts: scriptsOf(dir) });
  if (depth === 4) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith(".")) packagesUnder(join(dir, e.name), depth + 1, out);
  }
  return out;
}

/** A command an installed package brings: JavaScript, so Node.js runs it. */
function installed(name: string, dir: string): boolean {
  for (let at = dir; ; at = dirname(at)) {
    if (["", ".cmd"].some((ext) => existsSync(join(at, "node_modules", ".bin", name + ext)))) return true;
    if (dirname(at) === at) return false;
  }
}

const leavesFolder = (word: string) => /^(\/|~|[A-Za-z]:|\\)|(^|[\\/])\.\.([\\/]|$)|[$%`]/.test(word);

/** A file or folder of the developer's given in full, like node /me/app/server.js or npm --prefix /me/app. */
const fullPath = (words: string[]): string | undefined =>
  words.map((w) => w.replace(/^--?[\w-]+=/, "")).find((w) => /^(~|[A-Za-z]:[\\/]|\/.)/.test(w) && (w.startsWith("~") || existsSync(w)));

/** nodemon's options that take a value, and the ones of Node.js's it passes on. */
const NODEMON_VALUE = /^(-w|--watch|-e|--ext|-i|--ignore|-d|--delay|-s|--signal|--config|--cwd|-r|--require|--import|--loader|--env-file)$/;
/** Files nodemon gives to another program when it isn't told which. */
const NOT_NODES = /\.(py|rb|php|pl|sh)$/i;

/** What nodemon runs: the command after --exec, with whatever isn't an option of nodemon's own, or else a file for Node.js. */
function underNodemon(words: ShellWord[]): { line: string } | { command: string[] } | undefined {
  let exec: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const { text } = words[i]!;
    if (/^(-x|--exec)$/.test(text)) exec = words[++i]?.text;
    else if (text.startsWith("--exec=")) exec = text.slice("--exec=".length);
    else if (NODEMON_VALUE.test(text)) i++;
    else if (!text.startsWith("-")) rest.push(text);
  }
  if (exec !== undefined) return /\s/.test(exec) ? { line: exec } : { command: [exec, ...rest] };
  if (!rest.length) return undefined;
  return { command: NOT_NODES.test(rest[0]!) ? rest : ["node", ...rest] };
}

/** Where the command starts after dotenv or dotenvx, whose options name a file or a setting. */
function afterDotenv(words: ShellWord[], from: number): number {
  const end = words.findIndex((w, n) => n >= from && w.text === "--");
  if (end !== -1) return end + 1;
  let i = from;
  while (i < words.length && (words[i]!.text.startsWith("-") || words[i]!.text === "run")) i += /^(-e|-f|-v|-p|--env|--env-file)$/.test(words[i]!.text) ? 2 : 1;
  return i;
}

/** Every command in a line of shell, as words, and every file the shell writes. Commands given in quotes (concurrently "a" "b") count too. */
function commandsIn(text: string): { commands: string[][]; writes: string[] } {
  const commands: string[][] = [];
  const writes: string[] = [];
  const read = (line: string) => {
    // Single quotes mean nothing to Windows's shell, so a script with them is written for the other kind.
    for (const { words, writes: files } of readShell(line, {}, process.platform === "win32" && !line.includes("'"))) {
      writes.push(...files.map((f) => f.text));
      let i = 0;
      let runner = false;
      let nodemon = false;
      while (i < words.length) {
        const w = words[i]!;
        if (/^[A-Za-z_]\w*=/.test(w.text)) i++;
        else if (/(^|[\\/])nodemon(\.cmd)?$/i.test(w.text)) {
          nodemon = true;
          break;
        } else if (/^dotenvx?$/i.test(w.text) && !w.quoted) i = afterDotenv(words, i + 1);
        else if (RUNS_COMMANDS.test(w.text) && !w.quoted) {
          runner ||= /^(concurrently|conc|run-p|run-s|npm-run-all|start-server-and-test)$/i.test(w.text);
          i++;
        } else break;
      }
      const whole = (w: (typeof words)[number]) => w.quoted && /\s/.test(w.text);
      if (nodemon) {
        const runs = underNodemon(words.slice(i + 1));
        if (runs && "line" in runs) read(runs.line);
        else if (runs) commands.push(runs.command);
      } else if (runner) for (const w of words.slice(i)) whole(w) && !/^(npm|pnpm|yarn):/.test(w.text) && read(w.text);
      else if (i > 0 && i < words.length && whole(words[i]!)) read(words[i]!.text);
      else if (i < words.length) commands.push(words.slice(i).map((w) => w.text));
    }
  };
  read(text);
  return { commands, writes };
}

/**
 * Why a command can't be run in the copy, in words, or undefined when it can. It follows the
 * scripts the command names, in the folder it runs in and, for a workspace, in the others.
 */
export function cantGuard(command: string, folder: string, projectDir: string): string | undefined {
  const all = packagesUnder(projectDir);
  const start = resolve(projectDir, folder);
  const here = all.find((p) => p.dir === start) ?? { dir: start, scripts: scriptsOf(start) };
  const queue: Array<{ text: string; name?: string; from: Scripts }> = [{ text: command, from: here }];
  const seen = new Set<string>();
  while (queue.length) {
    const { text, name, from } = queue.shift()!;
    const id = `${from.dir}\n${text}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const says = name ? `The script "${name}" (${text})` : `The command ${text}`;
    if (SKIPS_GUARD.test(text)) return `${says} sets Node's options itself, which would leave out the protection Sentinly runs your app under`;
    if (ANOTHER_RUNTIME.test(text)) return `${says} runs ${/deno/.test(ANOTHER_RUNTIME.exec(text)![0]) ? "Deno" : "Bun"}, and the protection Sentinly runs your app under only works in Node.js`;
    // The shell writes these itself, where no guard sees it.
    const { commands, writes } = commandsIn(text);
    const into = writes.find((f) => leavesFolder(f) && !/^(\/dev\/(null|stdout|stderr|tty)|\$null|%NUL%)$/i.test(f));
    if (into) return `${says} writes to ${into}, outside the copy Sentinly makes`;
    let moved = false;
    for (const [first, ...rest] of commands) {
      const program = basename(first!.replace(/\\/g, "/")).replace(/\.(exe|cmd)$/i, "");
      if (STOPS_OTHERS.test(program)) return `${says} runs ${program}, which could stop a server of yours that's running`;
      if (/^(npm|pnpm|pnpx|yarn|yarnpkg)$/i.test(program)) {
        const word = rest.find((w) => !w.startsWith("-"));
        // Plain yarn installs too.
        if (program === "pnpx" || (word ? INSTALLS.test(word) && !(word in from.scripts && !/^(npm|pnpm)$/i.test(program)) : /^yarn/i.test(program))) return `${says} installs packages, and those could end up in your own project`;
      }
      if (/^(cd|pushd|chdir)$/i.test(program) && rest.some(leavesFolder)) {
        // Another folder of the workspace is fine, but from there a file command could reach anything.
        if (rest.some((w) => !/^\.\.?([\\/]|$)/.test(w) && leavesFolder(w))) return `${says} moves to ${rest.join(" ")}, outside the copy Sentinly makes`;
        moved = true;
        continue;
      }
      if (!SHELL_WORDS.test(program) && !FILE_WORDS.test(program)) {
        const own = fullPath(rest);
        if (own) return `${says} names ${own} by its full path, so it would run your own and not the copy's. Write it from the project's folder`;
      }
      if (NODE_TOOLS.test(program) || SHELL_WORDS.test(program)) continue;
      if (FILE_WORDS.test(program) && !moved && !rest.some(leavesFolder)) continue;
      if (!/[\\/]/.test(first!) && installed(program, from.dir)) continue;
      if (/(^|\/)node_modules\/\.bin\//.test(first!.replace(/\\/g, "/")) || /\.[cm]?[jt]s$/.test(first!)) continue;
      // Packages that aren't installed yet still say what they are.
      if (/^(tsx|ts-node|ts-node-dev|tsc|nodemon|next|vite|prisma|drizzle-kit|knex|sequelize|sequelize-cli|typeorm|rimraf|turbo|nx|lerna|wait-on)$/.test(program)) continue;
      return `${says} runs ${program}, and Sentinly can only watch what Node.js programs do`;
    }
    const words = text.split(/[\s"'`;&|()=]+/).filter(Boolean).map((w) => w.replace(/^(npm|pnpm|yarn):/, ""));
    const elsewhere = /\b(turbo|nx|lerna|wsrun|ultra|workspaces?|cd)\b|--(filter|prefix|cwd|recursive)\b|\s-[wrFC]\b/.test(text);
    for (const p of elsewhere ? all : [from]) {
      for (const [n, body] of Object.entries(p.scripts)) {
        const named = words.some((w) => w === n || (/[*{]/.test(w) && n.startsWith(w.replace(/[*{].*$/, ""))) || (/^(pre|post)/.test(n) && w === n.replace(/^(pre|post)/, "")));
        if (named) queue.push({ text: body, name: n, from: p });
      }
    }
  }
  return undefined;
}
