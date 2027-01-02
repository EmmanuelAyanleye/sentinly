#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Command } from "commander";
import { formatActions, formatDoctor, runDoctor } from "./commands/doctor.js";
import { formatApprove, runApprove } from "./commands/approve.js";
import { askInTerminal, formatAuto, runAuto } from "./commands/auto.js";
import { alreadyThere, nothingToSetUp } from "./commands/init.js";
import { askInit, formatInit, InitCancelled, roleNameOf, runInit, type Answers } from "./commands/init-cli.js";
import { formatContribute, formatShow, rewordDraft, runContribute, runShow } from "./commands/contribute.js";
import { formatPr, formatVerify, runPr, runVerify } from "./commands/contribute-fix.js";
import { formatCheck, runCheck, unsureOf } from "./commands/check.js";
import { sentence } from "./report/hints.js";
import { formatMap, runMap } from "./commands/map.js";
import { formatReplay, runReplay } from "./commands/replay.js";
import { startReview } from "./commands/review.js";
import type { Scope } from "./lock/scope.js";
import { openInBrowser, shouldOpen } from "./report/write.js";
import { ConfigError } from "./config/load.js";
import { redact } from "./secrets.js";
import { ME, version } from "./version.js";

export const EXIT = { ok: 0, changes: 1, error: 2 } as const;

const program = new Command()
  .name(ME)
  .description("Signs in to your app as every kind of user and maps who can do what.")
  .version(version(), "-v, --version")
  .showHelpAfterError(`To see every command and option: ${ME} --help`);

program
  .command("run", { isDefault: true })
  .description(`The one command: map this app on a throwaway copy of it (or its Firestore rules in Firebase's local emulator), or, from the second time, show what changed. The first run exits with 0 whatever it finds, unsure or not, and later ones with 1 when something changed. Exit code 2 when it couldn't test the app, or the app stopped answering before the end. Same as plain: ${ME}`)
  .option("--yes", "don't ask anything: what Sentinly isn't sure is public counts as not public. If your sentinly.yml has no start, this also says your running app uses a test database")
  .option("--fix <ids...>", "say these guesses of Sentinly's are wrong, save that in sentinly.yml, and run again. The report has their ids")
  .option("--right <ids...>", "say these guesses are right, so they're no longer guesses")
  .option("--start <command>", 'how the app starts, when Sentinly can\'t tell, like "node server.js"')
  .option("--folder <path>", "the folder to start it in")
  .option("--no-open", "don't open the report in the browser")
  .option("--verbose", "say everything it's doing")
  .option("--json", "print JSON for CI or an AI coding tool")
  .action(async (opts: { yes?: boolean; fix?: string[]; right?: string[]; start?: string; folder?: string; open?: boolean; verbose?: boolean; json?: boolean }) => {
    const say = (line: string) => console.error(redact(line));
    const outcome = await runAuto({
      yes: opts.yes,
      ...(opts.fix ? { fix: opts.fix.flatMap((i) => i.split(",")).filter(Boolean) } : {}),
      ...(opts.right ? { right: opts.right.flatMap((i) => i.split(",")).filter(Boolean) } : {}),
      ...(opts.start ? { start: opts.start } : {}),
      ...(opts.folder ? { folder: opts.folder } : {}),
      ...(opts.json ? {} : { log: say }),
      ...(opts.verbose && !opts.json ? { detail: say } : {}),
      ...(!opts.json && process.stdin.isTTY && process.stderr.isTTY ? { ask: askInTerminal } : {}),
    });
    const { check, map } = outcome;
    console.log(
      redact(
        opts.json
          ? JSON.stringify(
              check
                ? { copy: outcome.copy, assumptions: outcome.assumptions, ...(outcome.saved ? { saved: outcome.saved } : {}), changes: check.changes, open: check.open, fixed: check.fixed, untried: check.untried, exit: check.exit, ...(check.result.gone ? { gone: check.result.gone } : {}), ...(check.result.kept ? { kept: check.result.kept } : {}), ...(check.result.unanswered ? { unanswered: check.result.unanswered } : {}), ...unsureOf(check.result), report: check.report, leftovers: check.result.leftovers }
                : { copy: outcome.copy, assumptions: outcome.assumptions, lock: map!.written.path, report: map!.report, entries: map!.written.lock.entries, ...map!.result, ...unsureOf(map!.result) },
              null,
              2,
            )
          : formatAuto(outcome),
      ),
    );
    if (shouldOpen(opts)) openInBrowser(resolve(process.cwd(), outcome.report));
    process.exitCode = outcome.exit;
  });

program
  .command("init")
  .description("Look at this project, ask a few questions, and write sentinly.yml with guesses filled in and clear blanks for the rest")
  .option("--file <path>", "where to write the config", "sentinly.yml")
  .option("--force", "write over an existing sentinly.yml")
  .option("--yes", "don't ask: use the guesses and the options given")
  .option("--url <url>", "the app's local address")
  .option("--roles <roles>", "roles, comma separated, like customer,staff,admin")
  .option("--can-access-others <roles>", "roles allowed to act on other people's records, comma separated")
  .option("--tenants", "every user belongs to an organisation")
  .option("--plans <roles>", "roles that are really plans or flags, like pro_customer")
  .option("--keys <roles>", "roles that sign in with an API key, like readonly_key")
  .option("--json", "print JSON")
  .action(async (opts: { file: string; force?: boolean; yes?: boolean; url?: string; roles?: string; canAccessOthers?: string; tenants?: boolean; plans?: string; keys?: string; json?: boolean }) => {
    const list = (v?: string) => (v === undefined ? undefined : v.split(",").map(roleNameOf).filter(Boolean));
    const given: Answers = {
      ...(opts.url ? { url: opts.url } : {}),
      ...(opts.roles !== undefined ? { roles: list(opts.roles)! } : {}),
      ...(opts.canAccessOthers !== undefined ? { canAccessOthers: list(opts.canAccessOthers)! } : {}),
      ...(opts.tenants ? { tenants: true } : {}),
      ...(opts.plans !== undefined ? { plans: list(opts.plans)! } : {}),
      ...(opts.keys !== undefined ? { keys: list(opts.keys)! } : {}),
    };
    try {
      // Before any question, so no answer is typed for nothing.
      if (!opts.force && existsSync(resolve(process.cwd(), opts.file))) throw new InitCancelled(alreadyThere(opts.file));
      const none = nothingToSetUp(process.cwd());
      if (none) throw new InitCancelled(none);
      const answers = opts.yes || opts.json || !process.stdin.isTTY ? given : await askInit(process.cwd(), given);
      const outcome = runInit(process.cwd(), answers, { force: opts.force, file: opts.file, log: (line) => console.error(redact(line)) });
      console.log(opts.json ? JSON.stringify(outcome, null, 2) : formatInit(outcome));
      process.exitCode = EXIT.ok;
    } catch (err) {
      if (!(err instanceof InitCancelled)) throw err;
      console.error(err.message);
      process.exitCode = EXIT.error;
    }
  });

program
  .command("doctor")
  .description("Check the config: address is local, app is reachable, action sources can be read, every account can sign in")
  .option("--config <path>", "config file", "sentinly.yml")
  .option("--url <address>", "the app's address this time, instead of app.url (must still be local)")
  .option("--json", "print JSON for CI or an AI coding tool")
  .option("--yes", "confirm the app runs against a test database without asking")
  .option("--actions", "also list every action found and what it was matched to")
  .action(async (opts: { config: string; json?: boolean; yes?: boolean; actions?: boolean }) => {
    const result = await runDoctor({
      configPath: opts.config,
      confirm: { yes: opts.yes, interactive: opts.json ? false : undefined },
    });
    if (opts.json) {
      console.log(redact(JSON.stringify(result, null, 2)));
    } else {
      if (opts.actions && result.actions) console.log(redact(formatActions(result.actions) + "\n"));
      console.log(redact(formatDoctor(result)));
    }
    process.exitCode = result.ok ? EXIT.ok : EXIT.error;
  });

program
  .command("map")
  .description("Sign in as every account, try every action, and write the lock file (or sentinly.lock.new if one exists). Exit code 0 whatever it finds, or 2 when the app stopped answering before the end")
  .option("--config <path>", "config file", "sentinly.yml")
  .option("--url <address>", "the app's address this time, instead of app.url (must still be local)")
  .option("--json", "print JSON for CI or an AI coding tool")
  .option("--yes", "confirm the app runs against a test database without asking")
  .option("--force", "overwrite sentinly.lock even when it exists")
  .option("--no-open", "don't open the report in the browser")
  .option("--role <roles...>", "only send requests as these roles (anonymous for signed out)")
  .option("--action <actions...>", 'only try these actions, like "GET /api/bookings/{id}"')
  .action(async (opts: { config: string; json?: boolean; yes?: boolean; force?: boolean; open?: boolean } & ScopeOpts) => {
    const outcome = await runMap({
      force: opts.force,
      scope: scopeOf(opts),
      configPath: opts.config,
      confirm: { yes: opts.yes, interactive: opts.json ? false : undefined },
      log: opts.json ? undefined : (line) => console.error(redact(line)),
    });
    console.log(
      redact(
        opts.json
          ? JSON.stringify({ saved: outcome.saved, lock: outcome.written.path, report: outcome.report, entries: outcome.written.lock.entries, ...outcome.result, ...unsureOf(outcome.result) }, null, 2)
          : formatMap(outcome),
      ),
    );
    if (shouldOpen(opts)) openInBrowser(resolve(dirname(resolve(opts.config)), outcome.report));
    process.exitCode = outcome.result.gone ? EXIT.error : EXIT.ok;
  });

program
  .command("check")
  .description("Run again and report only what changed since the lock file, plus entries still marked wrong. Never changes the lock. Exit code 0 when nothing did, 1 when something did, 2 when it couldn't test the app or the app stopped answering before the end")
  .option("--config <path>", "config file", "sentinly.yml")
  .option("--url <address>", "the app's address this time, instead of app.url (must still be local)")
  .option("--json", "print JSON for CI or an AI coding tool")
  .option("--yes", "confirm the app runs against a test database without asking")
  .option("--role <roles...>", "only send requests as these roles (anonymous for signed out)")
  .option("--action <actions...>", 'only try these actions, like "GET /api/bookings/{id}"')
  .action(async (opts: { config: string; json?: boolean; yes?: boolean } & ScopeOpts) => {
    const outcome = await runCheck({
      configPath: opts.config,
      scope: scopeOf(opts),
      confirm: { yes: opts.yes, interactive: opts.json ? false : undefined },
      log: opts.json ? undefined : (line) => console.error(redact(line)),
    });
    const { result: run, now: _now, ...rest } = outcome;
    // Each change and open entry with its plain sentence, for a pull request comment or an AI tool.
    const json = {
      ...rest,
      ...(run.gone ? { gone: run.gone } : {}),
      ...(run.kept ? { kept: run.kept } : {}),
      ...(run.unanswered ? { unanswered: run.unanswered } : {}),
      ...unsureOf(run),
      changes: rest.changes.map((c) => ({ ...c, sentence: sentence(c.entry) })),
      open: rest.open.map((e) => ({ ...e, sentence: sentence(e) })),
    };
    console.log(redact(opts.json ? JSON.stringify(json, null, 2) : formatCheck(outcome)));
    process.exitCode = outcome.exit;
  });

program
  .command("approve")
  .description("Accept changes from the last check (or map) into the lock file as expected")
  .argument("[ids...]", "entry ids to approve")
  .option("--all", "approve every change from the last check")
  .option("--config <path>", "config file", "sentinly.yml")
  .option("--url <address>", "the app's address this time, instead of app.url (must still be local)")
  .option("--json", "print JSON")
  .option("--yes", "accepted so scripts can pass it to every command; approve asks nothing")
  .action((ids: string[], opts: { all?: boolean; config: string; json?: boolean }) => {
    const outcome = runApprove({ ids, all: opts.all, configPath: opts.config });
    console.log(redact(opts.json ? JSON.stringify(outcome, null, 2) : formatApprove(outcome)));
    process.exitCode = EXIT.ok;
  });

program
  .command("review")
  .description("Open a page on this machine to mark each entry expected or wrong; marks save straight into the lock file")
  .option("--config <path>", "config file", "sentinly.yml")
  .option("--url <address>", "the app's address this time, instead of app.url (must still be local)")
  .option("--port <port>", "port on 127.0.0.1 (default: any free one)")
  .option("--no-open", "don't open the page in the browser")
  .option("--json", "print the address as JSON")
  .action(async (opts: { config: string; port?: string; open?: boolean; json?: boolean }) => {
    const server = await startReview({ configPath: opts.config, ...(opts.port ? { port: Number(opts.port) } : {}) });
    console.log(opts.json ? JSON.stringify({ url: server.url }) : `Review page: ${server.url}\nPress Ctrl+C when you're done.`);
    if (shouldOpen(opts)) openInBrowser(server.url);
    await new Promise<void>((done) => process.once("SIGINT", () => done()));
    await server.close();
    process.exitCode = EXIT.ok;
  });

program
  .command("replay")
  .description("Send the request behind one entry again and show the answer, with a curl command")
  .argument("<id>", "entry id, from check, the report or the lock file")
  .showHelpAfterError(`Give it the id of one result, from the report or from check: ${ME} replay <id>`)
  .option("--config <path>", "config file", "sentinly.yml")
  .option("--url <address>", "the app's address this time, instead of app.url (must still be local)")
  .option("--json", "print JSON")
  .option("--yes", "confirm the app runs against a test database without asking")
  .action(async (id: string, opts: { config: string; json?: boolean; yes?: boolean }) => {
    const outcome = await runReplay(id, {
      configPath: opts.config,
      confirm: { yes: opts.yes, interactive: opts.json ? false : undefined },
      log: opts.json ? undefined : (line) => console.error(redact(line)),
    });
    console.log(redact(opts.json ? JSON.stringify(outcome, null, 2) : formatReplay(outcome)));
    process.exitCode = EXIT.ok;
  });

const contribute = program
  .command("contribute")
  .description("Look for access holes in somebody else's project: run it in a clone. Its code runs inside Docker, everything is tried twice, and nothing is sent to anyone. Exit code 1 when there are holes to report, 0 when there are none, which includes Unsure, and 2 when it couldn't test the project or the app stopped answering before the end")
  .option("--yes", "don't ask before running a repo for the first time inside Docker. It isn't a yes to running it without Docker, or to sending files to an AI")
  .option("--without-docker", "run the repo's code on this computer itself, where it could reach your files. Only for code you trust")
  .option("--start <command>", 'how the app starts, when Sentinly can\'t tell, like "node server.js"')
  .option("--folder <path>", "the folder to start it in")
  .option("--no-ai", "leave the AI out of it this time, though SENTINLY_AI_KEY is set")
  .option("--verbose", "say everything it's doing")
  .option("--json", "print JSON for a script or an AI coding tool")
  .action(async (opts: { yes?: boolean; withoutDocker?: boolean; start?: string; folder?: string; ai: boolean; verbose?: boolean; json?: boolean }) => {
    const say = (line: string) => console.error(redact(line));
    const outcome = await runContribute({
      ...(opts.ai ? {} : { env: {} }),
      yes: opts.yes,
      withoutDocker: opts.withoutDocker,
      ...(opts.start ? { start: opts.start } : {}),
      ...(opts.folder ? { folder: opts.folder } : {}),
      ...(opts.json ? {} : { log: say }),
      ...(opts.verbose && !opts.json ? { detail: say } : {}),
      ...(!opts.json && !opts.yes && process.stdin.isTTY && process.stderr.isTTY ? { ask: askInTerminal } : {}),
      // Asked with --yes too: that was a yes to something else.
      ...(!opts.json && process.stdin.isTTY && process.stderr.isTTY ? { askAi: askInTerminal } : {}),
    });
    console.log(redact(opts.json ? JSON.stringify(outcome, null, 2) : formatContribute(outcome)));
    process.exitCode = outcome.exit;
  });
contribute
  .command("show <number>")
  .description("One finding from the last contribute run here: the proof, commands that show it happen, a draft of the report, and where to send it. Exit code 0, or 2 when there's no such finding")
  .option("--no-ai", "leave the AI out of it this time, though SENTINLY_AI_KEY is set")
  .option("--json", "print JSON for a script or an AI coding tool")
  .action(async (n: string, own: { ai: boolean }, command: Command) => {
    const opts = command.optsWithGlobals<{ yes?: boolean; json?: boolean }>();
    if (own.ai && contribute.opts<{ ai: boolean }>().ai) {
      await rewordDraft(n, {
        ...(opts.json ? {} : { log: (line: string) => console.error(redact(line)) }),
        ...(!opts.json && process.stdin.isTTY && process.stderr.isTTY ? { askAi: askInTerminal } : {}),
      });
    }
    const outcome = runShow(n);
    console.log(redact(opts.json ? JSON.stringify(outcome, null, 2) : formatShow(outcome)));
  });

contribute
  .command("verify <number>")
  .description("After you changed the code: try that finding again, and everything else too. Exit code 0 when it's closed and nothing else opened or stopped working, 1 when not, 2 when it couldn't be tested")
  .option("--without-docker", "run the repo's code on this computer itself, where it could reach your files. Only for code you trust")
  .option("--verbose", "say everything it's doing")
  .option("--json", "print JSON for a script or an AI coding tool")
  .action(async (n: string, _opts: unknown, command: Command) => {
    const opts = command.optsWithGlobals<{ yes?: boolean; withoutDocker?: boolean; verbose?: boolean; json?: boolean }>();
    const say = (line: string) => console.error(redact(line));
    const outcome = await runVerify(n, {
      yes: opts.yes,
      withoutDocker: opts.withoutDocker,
      ...(opts.json ? {} : { log: say }),
      ...(opts.verbose && !opts.json ? { detail: say } : {}),
      ...(!opts.json && !opts.yes && process.stdin.isTTY && process.stderr.isTTY ? { ask: askInTerminal } : {}),
    });
    console.log(redact(opts.json ? JSON.stringify(outcome, null, 2) : formatVerify(outcome)));
    process.exitCode = outcome.exit;
  });
contribute
  .command("pr <number>")
  .description("The text of a pull request for your fix, with the results before and after it. Exit code 0, or 2 when verify hasn't passed on the code as it is now")
  .option("--json", "print JSON for a script or an AI coding tool")
  .action((n: string, _opts: unknown, command: Command) => {
    const outcome = runPr(n);
    console.log(redact(command.optsWithGlobals<{ json?: boolean }>().json ? JSON.stringify(outcome, null, 2) : formatPr(outcome)));
  });

type ScopeOpts = { role?: string[]; action?: string[] };
function scopeOf(opts: ScopeOpts): Scope {
  const roles = (opts.role ?? []).flatMap((r) => r.split(",")).map((r) => r.trim()).filter(Boolean);
  return { ...(roles.length ? { roles } : {}), ...(opts.action?.length ? { actions: opts.action } : {}) };
}

// --url on any command: the config's app.url is replaced for this run (see loadConfig).
program.hook("preAction", (_program, command) => {
  const url = command.opts<{ url?: string }>().url;
  if (url) process.env.SENTINLY_URL = url;
});

program.parseAsync().catch((err: unknown) => {
  // A config problem names each thing to fix on its own line.
  const problems = err instanceof ConfigError ? err.problems : [];
  const message = redact([String((err as Error).message ?? err), ...problems.map((p) => `  ${p}`)].join("\n"));
  // With --json, the error is JSON on stdout too, so a script never gets nothing.
  if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  console.error(message);
  process.exitCode = EXIT.error;
});
