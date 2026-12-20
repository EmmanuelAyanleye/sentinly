#!/usr/bin/env node
import { version } from "./version.js";

// Placeholder entry point until the real commands are added.
const args = process.argv.slice(2);

if (args.includes("--version") || args.includes("-v")) {
  console.log(version());
} else {
  console.log(`sentinly ${version()}\nNothing to run yet.`);
}
