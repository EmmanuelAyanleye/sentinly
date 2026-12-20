#!/usr/bin/env node
import { Command } from "commander";
import { formatDoctor, runDoctor } from "./commands/doctor.js";
import { version } from "./version.js";

export const EXIT = { ok: 0, changes: 1, error: 2 } as const;

const program = new Command()
  .name("sentinly")
  .description("Signs in to your app as every kind of user and maps who can do what.")
  .version(version(), "-v, --version");

program
  .command("doctor")
  .description("Check the config: app is reachable, address is local, action sources can be read")
  .option("--config <path>", "config file", "sentinly.yml")
  .option("--json", "print JSON for CI or an AI coding tool")
  .action(async (opts: { config: string; json?: boolean }) => {
    const result = await runDoctor({ configPath: opts.config });
    console.log(opts.json ? JSON.stringify(result, null, 2) : formatDoctor(result));
    process.exitCode = result.ok ? EXIT.ok : EXIT.error;
  });

program.parseAsync().catch((err: unknown) => {
  console.error((err as Error).message ?? err);
  process.exitCode = EXIT.error;
});
