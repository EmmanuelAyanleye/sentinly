// Reading lines of shell, and what the guard does with the ones an app runs.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeCopy, startCopy, type Copy, type CopyFiles } from "../src/copy/copy.js";
import { copyLimits } from "../src/copy/run.js";
import { cantGuard } from "../src/copy/scripts.js";
import { readShell } from "../src/copy/shell.js";
import { smallApp, TASKS } from "./small-app.js";

const windows = process.platform === "win32";

describe("reading a line of shell", () => {
  const read = (text: string, vars = {}, win = false) => readShell(text, vars, win).filter((c) => !c.scope).map((c) => [c.words.map((w) => w.text).join("|"), ...c.writes.map((w) => `> ${w.text}`)].join(" "));
  it("finds every command", () => {
    expect(read("a 1 && b; c || d | e & f\ng")).toEqual(["a|1", "b", "c", "d", "e", "f", "g"]);
    expect(read("if a; then b; else c; fi; while d; do e; done; for x in 1 2; do f; done")).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(read("echo $(a b) `c`; (d; e)")).toEqual(["a|b", "c", "echo|$(a b)|`c`", "d", "e"]);
    expect(read("f() { a; }; f # b; c")).toEqual(["a", "f"]);
    expect(read("a <(b) <<END\nc; d > e\nEND\nf")).toEqual(["b", "a|<(b)", "f"]);
  });
  it("finds every file it writes", () => {
    expect(read("a >x 2>&1 >>'y z' &>w 2>v >|u <t")).toEqual(["a > x > y z > w > v > u"]);
    expect(read("> x")).toEqual([" > x"]);
    expect(read(`a "> x" '> y' \\> z`)).toEqual(["a|> x|> y|>|z"]);
  });
  it("puts in what it knows, and says what it doesn't", () => {
    expect(read('X=/a; b $X/c "${Y:-d}" > "$X"', {})).toEqual(["X=/a", "b|/a/c|d > /a"]);
    expect(readShell("a $X b{1,2} $(c)", {}, false).at(-1)!.words.map((w) => w.known)).toEqual([true, false, false, false]);
    expect(read('a "%X%\\b" ^& c>NUL & d', { X: "C:" }, true)).toEqual(["a|C:\\b|&|c > NUL", "d"]);
  });
});

describe("what a start script really runs", () => {
  const why = (dev: string) => cantGuard("npm run dev", ".", smallApp("", { "package.json": JSON.stringify({ name: "s", scripts: { dev } }) }));
  it("is told from the whole line", () => {
    for (const fine of ["node a.js > out.log 2>&1", "node a.js 2>/dev/null", 'echo "a > /b" && node a.js']) expect([fine, why(fine)]).toEqual([fine, undefined]);
    for (const bad of ["node a.js | tee /srv/log", "echo $(python x.py) && node a.js", "node a.js > /srv/log", 'nodemon --exec "python api.py"']) expect([bad, why(bad)]).toEqual([bad, expect.stringContaining("The script")]);
  });
});

describe("commands the app's own code runs", () => {
  /** The developer's things, outside the temp folder. */
  let theirs: string;
  let files: CopyFiles;
  let copy: Copy;
  const git = (...args: string[]) => execFileSync("git", ["-C", join(theirs, "repo"), "-c", "user.name=a", "-c", "user.email=a@example.com", ...args], { stdio: "pipe" }).toString().trim();
  beforeAll(async () => {
    const base = join(process.cwd(), "node_modules", ".cache");
    mkdirSync(base, { recursive: true });
    theirs = mkdtempSync(join(base, "theirs-"));
    mkdirSync(join(theirs, "repo"));
    execFileSync("git", ["init", "-q", join(theirs, "repo")]);
    git("commit", "--allow-empty", "-qm", "first");
    const app = smallApp(
      TASKS(`
import cp from "node:child_process";
const run = (how, c) => new Promise((ok) => {
  const said = (e, out, err) => ok({ failed: Boolean(e), says: String(err || (e && e.message) || "") });
  try {
    if (how === "exec") cp.exec(c, said);
    else if (how === "spawn") cp.execFile(c[0], c.slice(1), said);
    else if (how === "execSync") { cp.execSync(c, { stdio: "pipe" }); said(); }
    else { const r = cp.spawnSync(c, { shell: true }); said(r.status, "", r.stderr); }
  } catch (e) { said(e); }
});
app.post("/run", async (req, res) => res.json(200, await run(req.body.how, req.body.c)));`),
      { "package.json": JSON.stringify({ name: "small", type: "module", scripts: { dev: "node src/main.js", note: "echo hi | tee note.txt", away: `echo gone | tee ${join(theirs, "file").replace(/\\/g, "/")}` } }), "deploy.sh": "echo hi\n" },
    );
    files = makeCopy(app);
    if (!windows) {
      symlinkSync(join(theirs, "file"), join(files.root, "to-file"));
      symlinkSync(theirs, join(files.root, "to-folder"));
      mkdirSync(join(files.root, "links"));
      symlinkSync(join(theirs, "file"), join(files.root, "links", "file"));
    }
    copy = await startCopy(files, { command: "npm run dev", folder: ".", env: {} });
  }, 30_000);
  afterAll(async () => {
    await copy?.stop();
    files?.remove();
    rmSync(theirs, { recursive: true, force: true });
  });
  beforeEach(() => writeFileSync(join(theirs, "file"), "precious"));

  /** Run one, and say what was written down about it. What it's given in place of FILE is the developer's file. */
  async function run(c: string | string[], how = Array.isArray(c) ? "spawn" : "exec") {
    const real = (s: string) => s.replaceAll("FILE", join(theirs, "file")).replaceAll("THEIRS", theirs);
    const control = join(files.temp, "control");
    for (const f of ["blocked", "unwatched"]) rmSync(join(control, f), { force: true });
    const res = await fetch(`${copy.origin}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ how, c: Array.isArray(c) ? c.map(real) : real(c) }) });
    const { failed, says } = (await res.json()) as { failed: boolean; says: string };
    return { failed, says, blocked: copy.blocked(), unwatched: copy.unwatched() };
  }
  const untouched = () => expect(readFileSync(join(theirs, "file"), "utf8")).toBe("precious");

  // The four that were missed.
  it("can't send output to the developer's file", async () => {
    const got = await run("echo gone > FILE");
    untouched();
    expect(got).toMatchObject({ failed: true, blocked: [join(theirs, "file")] });
    expect(got.says).toContain("can't change anything outside itself");
  });
  it("are checked after a pipe", async () => {
    const got = await run("cat package.json | tee FILE");
    untouched();
    expect(got).toMatchObject({ failed: true, blocked: [join(theirs, "file")] });
  });
  it("are checked after another command", async () => {
    const got = await run(windows ? "echo start& copy package.json FILE" : "echo start; cp package.json FILE");
    untouched();
    expect(got).toMatchObject({ failed: true, blocked: [join(theirs, "file")] });
  });
  it("are named when git changes something", async () => {
    const got = await run("git -C THEIRS/repo -c user.name=a -c user.email=a@example.com commit --allow-empty -m x");
    expect(got.unwatched).toEqual(["git commit"]);
    expect(copyLimits(got)[0]).toContain("git commit");
  });

  it("stop the developer's file from changing, however it's written", async () => {
    const [up, name] = [dirname(theirs), basename(theirs)];
    const posix = [
      "echo gone >> FILE", "echo gone >| FILE", "echo gone &> FILE", "ls nothing 2> FILE", "> FILE", "(echo gone) > FILE", "F=FILE; echo gone > $F", 'echo gone > "$(echo FILE)"',
      "cd THEIRS && echo gone > file", "cd THEIRS; echo gone > file", "true || cd THEIRS; cd THEIRS; rm file", "sh -c 'echo gone > FILE'", "bash -c \"sh -c 'echo gone > FILE'\"", "eval 'echo gone > FILE'",
      "if true; then echo gone > FILE; fi", "for i in 1; do echo gone > FILE; done", "f() { echo gone > FILE; }; f", "echo $(echo gone > FILE)", "cat <<END > FILE\ngone\nEND", "echo a\necho gone > FILE",
      "rm -f FILE", "mv FILE x", "mv package.json FILE", "cp -t THEIRS package.json", "ln FILE hard", "ln -s THEIRS link", "exec rm FILE", "cp -s FILE l; echo gone > l", "cp -fl FILE l; echo gone > l", "cp --symbolic-link FILE l; echo gone > l", "cp -P to-file l; echo gone > l", "mv to-file l; echo gone > l", "cp -R links l; echo gone > l/file", "mv links l; echo gone > l/file", "mv lin* l; echo gone > l/file",
      // Inside a folder that was a link with another name, and links read from where they are.
      "mv to-folder l; rm l/file", "cp -P to-folder l; rm l/file", "cp -P to-file l; cp package.json l", "ln -s ../to-file src/l; echo gone > src/l", "ln -s ../to-folder src; rm src/to-folder/file", "ln -st src ../to-file; echo gone > src/to-file", "ln -s --target-directory=src ../to-file; echo gone > src/to-file", "mkdir -p a/b; ln -s ../../to-file a/b; echo gone > a/b/to-file",
      // Where cd goes is up to HOME and CDPATH.
      "HOME=THEIRS; cd; echo gone > file", "export HOME=THEIRS && cd; echo gone > file", "HOME=THEIRS sh -c 'cd; echo gone > file'", 'N=HO; eval "${N}ME=THEIRS"; cd; echo gone > file', "unset HOME; : ${HOME:=THEIRS}; cd; echo gone > file",
      `CDPATH=${up}; cd ${name}; echo gone > file`, `CDPATH=${up} cd ${name} && echo gone > file`, `export CDPATH=${up}; sh -c 'cd ${name}; echo gone > file'`,
      // A ( … ) starts in the folder it's in, and leaves it as it was.
      "(cd src); (cd THEIRS; echo gone > file)", "cd THEIRS; (cd /tmp); echo gone > file", "cd THEIRS; (rm file)",
      // Through a link, and not the link itself.
      "echo gone > to-file", "cp package.json to-file", "mv package.json to-folder", "rm to-folder/file",
      "X=NODE_; unset ${X}OPTIONS; node -v", 'X=NODE_; export "${X}OPTIONS="; node -v', "env A=1 rm FILE", "command rm FILE", "touch ok && rm FILE", "truncate -s 0 FILE",
    ];
    for (const c of windows ? ["echo gone> FILE", "echo a& echo gone> FILE", "del /q FILE", "copy /y package.json FILE", "cd /d THEIRS && echo gone> file", 'cmd /c "echo gone> FILE"'] : posix) {
      const got = await run(c);
      expect([c, readFileSync(join(theirs, "file"), "utf8")]).toEqual([c, "precious"]);
      expect([c, got.failed, got.blocked.length]).toEqual([c, true, 1]);
    }
    for (const how of ["execSync", "spawnSync"]) {
      // Reported the way each one reports a failure.
      expect(await run("echo gone > FILE", how)).toMatchObject({ failed: true, blocked: [join(theirs, "file")] });
      untouched();
    }
    if (!windows) {
      for (const c of [["cp", "package.json", "FILE"], ["sh", "-c", "echo gone > FILE"], ["env", "rm", "FILE"], ["tee", "FILE"]]) {
        expect([c, (await run(c)).blocked]).toEqual([c, [join(theirs, "file")]]);
        untouched();
      }
    }
    // A shell for every line, one after another: a busy machine needs a while.
  }, 240_000);

  it.skipIf(windows)("may remove or rename a link, which leaves what it leads to alone", async () => {
    const link = join(files.root, "mine");
    for (const c of ["rm mine", "unlink mine", "mv mine moved && rm moved"]) {
      symlinkSync(join(theirs, "file"), link);
      const got = await run(c);
      expect([c, got.failed, got.blocked, got.unwatched]).toEqual([c, false, [], []]);
      expect([c, lstatSync(link, { throwIfNoEntry: false })]).toEqual([c, undefined]);
      untouched();
    }
  }, 60_000);

  // Refused or read before anything starts, so this holds where there's no cmd.exe too.
  it("are read in Windows's own shell, however its options are given", async () => {
    for (const flags of [["/c"], ["/d", "/s", "/c"], ["/d /s /c"], ["/V:ON", "/C"], ["/k"]]) {
      const got = await run(["cmd.exe", ...flags, '"echo hi& echo gone> FILE"']);
      expect([flags, got.failed, got.blocked, got.unwatched]).toEqual([flags, true, [join(theirs, "file")], []]);
      untouched();
      // /k stays open after its command, so it's only given ones that never start.
      if (flags.includes("/k")) continue;
      expect([flags, (await run(["cmd.exe", ...flags, '"node -v"'])).unwatched]).toEqual([flags, []]);
      expect([flags, (await run(["cmd.exe", ...flags, "python x.py"])).unwatched]).toEqual([flags, ["python"]]);
    }
    expect((await run(["cmd.exe", "/cecho gone> FILE"])).blocked).toEqual([join(theirs, "file")]);
    untouched();
  }, 60_000);

  it("are named when Sentinly can't watch them", async () => {
    const cases: Array<[string | string[], string[]]> = [
      ["git commit --allow-empty -m x", ["git commit"]], ["git log --output=x.txt", ["git log"]], [["git", "push"], ["git push"]], ["git -c core.fsmonitor=x status", ["git status"]],
      ["openssl genrsa -out key.pem", ["openssl"]], ["npm config set a b --location=project", ["npm config"]],
      ...(windows ? [] : ([
        ["echo start; hostname", ["hostname"]], ["cat package.json | hostname", ["hostname"]], ["echo hi | sh", ["sh"]], ["sh deploy.sh", ["deploy.sh"]], [". ./deploy.sh", ["deploy.sh"]], ["sh -c 'echo a && hostname'", ["hostname"]],
        ["find . -name nothing -delete", ["find"]], ["echo | xargs echo", ["xargs"]], ["sed -i.bak s/a/a/ deploy.sh", ["sed"]], ['P=hostname; "$P"', ["hostname"]], ["rm -f $(echo nothing)", ["rm"]], ["$NOTHING_HERE", ["$NOTHING_HERE"]],
        // Which setting it is can't be read.
        ["unset $(echo NODE_)X", ["unset"]], ['export "$(echo A)=1"', ["export"]], ["set $(echo -e)", ["set"]], ["cp $(echo -f) package.json x.json", ["cp"]],
      ] as Array<[string, string[]]>)),
    ];
    for (const [c, names] of cases) expect([c, (await run(c)).unwatched]).toEqual([c, names]);
  }, 60_000);

  it("pass without a word when they only look, or stay in the copy", async () => {
    const both = ["git --version", "git -C THEIRS/repo rev-parse HEAD", "git -C THEIRS/repo log --oneline", "git -C THEIRS/repo status --porcelain", "node -v", "npm -v", "echo hi > own.txt", "npm config get registry"];
    const posix = [
      "git describe --always 2>/dev/null || echo none", "mkdir -p a/b && cp package.json a/b/ && rm -rf a", "echo hi | tee own.txt", "cat THEIRS/file > own.txt", "cp THEIRS/file own.txt", "rm -rf dist/*", "cd src && ls > ../own.txt",
      "(cd THEIRS); echo hi > own.txt", "cd src; (cd THEIRS); echo hi > ../own.txt", "echo $HOME > own.txt", "export HOME=/tmp/h && cd src && ls > ../own.txt", "export A=$(echo 1) B=2; unset A; echo hi > own.txt", "set -e; echo hi > own.txt", "CDPATH=/ ; cd ./src && ls > ../own.txt",
      "cp -R src copied; echo hi > copied/x; rm -rf copied", "echo hi > a.txt; mv a.txt b.txt; echo hi > b.txt; rm b.txt",
      "ln -s ../package.json src/l; rm src/l", "ln -s package.json l; rm l", "ln package.json l; rm l",
      "npm run note", "uname -a | grep -i x || true", 'echo "a > FILE; rm FILE"', "echo hi 2>&1", 'T="$TMPDIR"; echo hi > "${T:-/tmp}/sentinly-shell-test"; rm -f "${T:-/tmp}/sentinly-shell-test"',
    ];
    for (const c of windows ? both : [...both, ...posix]) {
      const got = await run(c);
      expect([c, got.blocked, got.unwatched]).toEqual([c, [], []]);
      if (!/none|dist|grep/.test(c)) expect([c, got.failed, got.says]).toEqual([c, false, expect.any(String)]);
    }
    untouched();
    expect(existsSync(join(theirs, "own.txt"))).toBe(false);
  }, 60_000);

  it("are checked in the scripts npm runs for the app too", async () => {
    const got = await run("npm run away");
    untouched();
    expect(got).toMatchObject({ failed: true, blocked: [expect.stringMatching(/file$/)] });
  }, 30_000);
});
