// Where things are: the folder a copy is made of, and whether a folder is in it.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** Where a path really is, through links and with Windows's short names (RUNNER~1) written out, so two spellings compare equal. */
export const realpath = (path: string): string => realpathSync.native(path);

/** The folder to copy: the workspace root the project belongs to, else the project itself. */
export function copyRootOf(dir: string): string {
  let at = resolve(dir);
  for (;;) {
    const up = dirname(at);
    if (up === at || existsSync(join(at, ".git"))) return resolve(dir);
    const pkg = join(up, "package.json");
    if (existsSync(join(up, "pnpm-workspace.yaml")) || (existsSync(pkg) && /"workspaces"\s*:/.test(readFileSync(pkg, "utf8")))) return up;
    at = up;
  }
}

/**
 * The folder to start the app in, from the project's and with /, whether it was given that way
 * or as a full path. Undefined when it isn't in what's copied: starting there would run the
 * developer's own app, not the copy.
 */
export function startFolder(projectDir: string, folder: string): string | undefined {
  const full = resolve(projectDir, folder);
  // A folder that isn't there is looked for in the copy, which says so.
  const at = existsSync(full) ? realpath(full) : full;
  const project = realpath(projectDir);
  const root = realpath(copyRootOf(projectDir));
  for (const [r, p] of [[root, project], [copyRootOf(projectDir), resolve(projectDir)]] as const) {
    if (at !== r && !at.startsWith(r + sep)) continue;
    // Installed packages are links to the developer's own.
    if (relative(r, at).split(sep).includes("node_modules")) return undefined;
    return relative(p, at).split(sep).join("/") || ".";
  }
  return undefined;
}
