import { readFileSync } from "node:fs";

// Read the version from package.json so there is only one place to change it.
export function version(): string {
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return pkg.version;
}
