// Puts what `sentinly contribute` runs inside a container into one file, dist/contribute/inside.cjs,
// so that's all that has to go in. Part of npm run build.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
await build({
  entryPoints: [join(root, "dist", "contribute", "inside.js")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outfile: join(root, "dist", "contribute", "inside.cjs"),
  define: { __SENTINLY_VERSION__: JSON.stringify(version), "import.meta.url": '"file:///"' },
  logLevel: "warning",
});
