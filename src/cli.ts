#!/usr/bin/env node
import { Command } from "commander";
import { formatDoctor, runDoctor } from "./commands/doctor.js";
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
  .action(async (opts: { config: string; json?: boolean; yes?: boolean }) => {
    const result = await runDoctor({
      configPath: opts.config,
      confirm: { yes: opts.yes, interactive: opts.json ? false : undefined },
    });
    console.log(redact(opts.json ? JSON.stringify(result, null, 2) : formatDoctor(result)));
    process.exitCode = result.ok ? EXIT.ok : EXIT.error;
  });

program.parseAsync().catch((err: unknown) => {
  console.error(redact(String((err as Error).message ?? err)));
  process.exitCode = EXIT.error;
});
