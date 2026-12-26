import { readFileSync } from "node:fs";

// Set by the single-file build (scripts/build-binary.mjs), which has no package.json beside it.
declare const __SENTINLY_VERSION__: string | undefined;

// Read the version from package.json so there is only one place to change it.
export function version(): string {
  if (typeof __SENTINLY_VERSION__ === "string") return __SENTINLY_VERSION__;
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

/**
 * How to run Sentinly, for every command it tells somebody to type. The single-file download is a
 * program of its own, called sentinly. From npm it's only there through npx: plain sentinly isn't found.
 */
export const ME = typeof __SENTINLY_VERSION__ === "string" ? "sentinly" : "npx sentinly";
