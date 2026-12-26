// Which project a report belongs to, for somebody with several of them open.
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface ProjectName {
  name: string;
  /** Its folder, when that's called something else. Only the last part: the path would say whose computer it is. */
  folder?: string;
}

// Names that starters and tools give every project say nothing about this one.
const ANYONES = /^(?:(?:my|test|new|vite|react|next|nextjs|nest|express|vue|svelte|temp|sample|example)[-_ ]?)*(?:app|project|starter|template|boilerplate|web|website|site|server|backend|frontend|client|api|monorepo|workspace|root|main|package|functions|src)?$/i;
const plain = (s: string) => s.toLowerCase().replace(/^@[^/]+\//, "").replace(/[^\p{L}\p{N}]+/gu, "");

/** The name in package.json or pyproject.toml, or else the folder's. */
export function projectName(dir: string): ProjectName {
  const folder = basename(resolve(dir)) || "project";
  const read = (file: string) => {
    try {
      return readFileSync(join(dir, file), "utf8");
    } catch {
      return "";
    }
  };
  let name: unknown;
  try {
    name = (JSON.parse(read("package.json")) as { name?: unknown } | null)?.name;
  } catch {
    // No package.json, or one that can't be read.
  }
  name ??= /^\[(?:project|tool\.poetry)\]\s*$(?:\n(?!\[).*)*?\n\s*name\s*=\s*["']([^"'\n]+)["']/m.exec(read("pyproject.toml").replaceAll("\r\n", "\n"))?.[1];
  if (typeof name !== "string" || !name.trim() || ANYONES.test(name.trim().replace(/^@[^/]+\//, ""))) return { name: folder };
  name = name.trim().slice(0, 100);
  return plain(name as string) === plain(folder) ? { name: name as string } : { name: name as string, folder };
}
