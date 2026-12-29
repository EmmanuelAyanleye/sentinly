// Builds one file that runs Sentinly with no Node installed: the CLI bundled into a single
// script, put inside a copy of the Node binary with Node's own single-executable support.
// Usage: npm run build && node scripts/build-binary.mjs   → bin/sentinly-<os>-<arch>[.exe]
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = join(root, "bin");
const work = join(out, "work");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const os = { darwin: "macos", linux: "linux", win32: "windows" }[process.platform] ?? process.platform;
const name = `sentinly-${os}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`;

// 1. One CommonJS script with every dependency in it.
await build({
  entryPoints: [join(root, "dist", "cli.js")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  outfile: join(work, "sentinly.cjs"),
  define: { __SENTINLY_VERSION__: JSON.stringify(version) },
  logLevel: "warning",
});

// 2. Node's single-executable blob from it, with the file sentinly contribute puts into its containers.
const config = join(work, "sea-config.json");
writeFileSync(config, JSON.stringify({ main: join(work, "sentinly.cjs"), output: join(work, "sea.blob"), disableExperimentalSEAWarning: true, assets: { "inside.cjs": join(root, "dist", "contribute", "inside.cjs") } }));
execFileSync(process.execPath, ["--experimental-sea-config", config], { stdio: "inherit" });

// 3. A copy of this Node with the blob inside.
const target = join(out, name);
copyFileSync(process.execPath, target);
if (process.platform === "darwin") {
  // A universal Node holds two architectures, so the blob's marker is in it twice: keep this one.
  const archs = execFileSync("lipo", ["-archs", target], { encoding: "utf8" }).trim().split(/\s+/);
  if (archs.length > 1) execFileSync("lipo", ["-thin", process.arch === "x64" ? "x86_64" : process.arch, target, "-output", target]);
  execFileSync("codesign", ["--remove-signature", target]);
}
const postject = join(root, "node_modules", "postject", "dist", "cli.js");
execFileSync(process.execPath, [postject, target, "NODE_SEA_BLOB", join(work, "sea.blob"), "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", ...(process.platform === "darwin" ? ["--macho-segment-name", "NODE_SEA"] : [])], { stdio: "inherit" });
if (process.platform === "darwin") execFileSync("codesign", ["--sign", "-", target]);
rmSync(work, { recursive: true, force: true });
console.log(`Built ${join("bin", name)} (Sentinly ${version}, Node ${process.versions.node})`);
