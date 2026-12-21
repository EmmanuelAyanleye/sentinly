#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { Command } from "commander";
import { formatActions, formatDoctor, runDoctor } from "./commands/doctor.js";
import { formatMap, runMap } from "./commands/map.js";
import { openInBrowser, shouldOpen } from "./report/write.js";
import { redact } from "./secrets.js";
import { version } from "./version.js";

export const EXIT = { ok: 0, changes: 1, error: 2 } as const;

const program = new Command()
  .name("sentinly")
  .description("Signs in to your app as every kind of user and maps who can do what.")
  .version(version(), "-v, --version");

program
  .command("doctor")
  .description("Check the config: address is local, app is reachable, action sources can be read, every account can sign in")
  .option("--config <path>", "config file", "sentinly.yml")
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
  .description("Sign in as every account, try every action, and write the lock file (or sentinly.lock.new if one exists)")
  .option("--config <path>", "config file", "sentinly.yml")
  .option("--json", "print JSON for CI or an AI coding tool")
  .option("--yes", "confirm the app runs against a test database without asking")
  .option("--force", "overwrite sentinly.lock even when it exists")
  .option("--no-open", "don't open the report in the browser")
  .action(async (opts: { config: string; json?: boolean; yes?: boolean; force?: boolean; open?: boolean }) => {
    const outcome = await runMap({
      force: opts.force,
      configPath: opts.config,
      confirm: { yes: opts.yes, interactive: opts.json ? false : undefined },
      log: opts.json ? undefined : (line) => console.error(redact(line)),
    });
    console.log(
      redact(
        opts.json
          ? JSON.stringify({ saved: outcome.saved, lock: outcome.written.path, report: outcome.report, entries: outcome.written.lock.entries, ...outcome.result }, null, 2)
          : formatMap(outcome),
      ),
    );
    if (shouldOpen(opts)) openInBrowser(resolve(dirname(resolve(opts.config)), outcome.report));
    process.exitCode = EXIT.ok;
  });

program.parseAsync().catch((err: unknown) => {
  const message = redact(String((err as Error).message ?? err));
  // With --json, the error is JSON on stdout too, so a script never gets nothing.
  if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  console.error(message);
  process.exitCode = EXIT.error;
});
