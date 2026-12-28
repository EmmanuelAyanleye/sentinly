// Starting the emulator, with a made-up Firebase CLI: that it's Firestore that answers, and this run's own.
import { chmodSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { freePorts } from "../src/copy/copy.js";
import { startEmulator, whoAnswers } from "../src/firebase/emulator.js";
import { tempDir } from "./helpers.js";

const FIRESTORE = `(q, r) => q.method === "PUT" ? r.end("{}") : (r.statusCode = q.url === "/" ? 200 : 404, r.end(q.url === "/" ? "Ok" : JSON.stringify({ error: { code: 404, status: "NOT_FOUND" } })))`;
// Firebase's hub says 200 for "/" as well, and has a page for whatever it doesn't know.
const HUB = `(q, r) => q.url === "/" ? r.end(JSON.stringify({ version: "15.0.0" })) : (r.statusCode = 404, r.end("<!DOCTYPE html><pre>Cannot " + q.method + " " + q.url + "</pre>"))`;

/** A CLI that does something else each time it's started, the last one from then on. */
function cli(times: string[]) {
  const dir = tempDir({
    firebase: `#!/usr/bin/env node
const fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const at = path.join(__dirname, "starts");
const { emulators } = JSON.parse(fs.readFileSync("firebase.json", "utf8"));
const port = emulators.firestore.port;
const n = fs.existsSync(at) ? fs.readFileSync(at, "utf8").trim().split("\\n").length : 0;
fs.appendFileSync(at, port + "\\n");
process.on("SIGINT", () => process.exit(0));
const serve = (how) => http.createServer(how).listen(port, "127.0.0.1");
const ready = () => console.log("All emulators ready! It is now safe to connect your app.");
[${times.map((t) => `() => { ${t} }`).join(", ")}][Math.min(n, ${times.length - 1})]();
`,
  });
  chmodSync(join(dir, "firebase"), 0o755);
  return { tools: { firebase: join(dir, "firebase"), version: "15.0.0" }, starts: () => readFileSync(join(dir, "starts"), "utf8").trim().split("\n") };
}
const GOOD = `serve(${FIRESTORE}); ready();`;

describe.skipIf(process.platform === "win32")("starting the emulator", () => {
  it("starts again on another port when some other program answers", async () => {
    const { tools, starts } = cli([`serve(${HUB});`, GOOD]);
    const emulator = await startEmulator("rules", tools);
    try {
      expect(starts()).toHaveLength(2);
      expect(new Set(starts()).size).toBe(2);
      expect(emulator.origin.endsWith(`:${starts()[1]}`)).toBe(true);
      expect(await emulator.useRules("rules")).toEqual([]);
    } finally {
      await emulator.stop();
    }
  });
  it("starts again when the port was taken, and doesn't use the Firestore of another run there", async () => {
    // Somebody else's Firestore answers, and this run's own can't start.
    const { tools, starts } = cli([`serve(${FIRESTORE}); setTimeout(() => { console.error("Error: Could not start Firestore Emulator, port taken."); process.exit(1); }, 700);`, GOOD]);
    const emulator = await startEmulator("rules", tools);
    await emulator.stop();
    expect(starts()).toHaveLength(2);
  });
  it("gives up after a few times, says why, and never blames the rules", async () => {
    const { tools, starts } = cli([`serve(${HUB}); ready();`]);
    await expect(startEmulator("rules", tools)).rejects.toThrow(/^Firebase's emulator didn't start: another program answers on its port/);
    expect(starts()).toHaveLength(5);
  }, 30_000);
  it("starts once when all is well, and leaves no folder", async () => {
    const { tools, starts } = cli([GOOD]);
    const temp = tempDir({});
    const before = process.env.TMPDIR;
    process.env.TMPDIR = temp;
    try {
      const emulator = await startEmulator("rules", tools);
      await emulator.stop();
    } finally {
      // Linux may have none, and putting nothing back would store the word "undefined".
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(starts()).toHaveLength(1);
    expect(readdirSync(temp)).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("what's beside the emulator", () => {
  it("doesn't take itself for the emulator when it clears up", async () => {
    const { tools } = cli([GOOD]);
    const emulator = await startEmulator("rules", tools);
    try {
      const port = new URL(emulator.origin).port;
      // Only the emulator itself is started with both ports in a row, and this CLI starts none.
      const all = spawnSync("ps", ["-axww", "-o", "command"], { encoding: "utf8" }).stdout.split("\n");
      expect(all.some((c) => c.includes(` ${port} `))).toBe(true);
      expect(all.filter((c) => c.includes(`--port ${port} --websocket_port`))).toEqual([]);
    } finally {
      await emulator.stop();
    }
  });
  it("stops an emulator that the CLI gave up on", async () => {
    // Firebase's CLI waits 4 seconds for the emulator, and then ends without it.
    const slow = `process.on("SIGINT", () => {}); require("node:http").createServer(${FIRESTORE}).listen(Number(process.argv[3]), "127.0.0.1");`;
    const { tools } = cli([`const { websocketPort } = emulators.firestore; fs.writeFileSync(path.join(__dirname, "slow.cjs"), ${JSON.stringify(slow)}); require("node:child_process").spawn(process.execPath, [path.join(__dirname, "slow.cjs"), "--port", String(port), "--websocket_port", String(websocketPort)], { detached: true, stdio: "ignore" }); setTimeout(ready, 300);`]);
    const emulator = await startEmulator("rules", tools);
    const port = new URL(emulator.origin).port;
    const running = () => spawnSync("pgrep", ["-f", "--", `--port ${port} --websocket_port`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
    try {
      expect(running()).toHaveLength(1);
      await emulator.stop();
      await expect.poll(running).toEqual([]);
    } finally {
      for (const pid of running()) process.kill(Number(pid), "SIGKILL");
    }
  });
});

describe("who answers on a port", () => {
  const ask = async (how: Parameters<typeof createServer>[1]) => {
    const server = createServer(how!).listen(0, "127.0.0.1");
    await new Promise((ok) => server.once("listening", ok));
    try {
      return await whoAnswers(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "demo-x");
    } finally {
      server.close();
    }
  };
  it("tells Firestore from the others", async () => {
    expect(await ask((_, r) => void ((r.statusCode = 404), r.end('{"error":{"code":404,"status":"NOT_FOUND"}}')))).toBe("firestore");
    expect(await ask((_, r) => void r.end('{"name":"projects/x/databases/(default)/documents/sentinly/sentinly"}'))).toBe("firestore");
    expect(await ask((_, r) => void ((r.statusCode = 404), r.end("<!DOCTYPE html>Cannot GET")))).toBe("other");
    expect(await ask((_, r) => void r.end('{"version":"15"}'))).toBe("other");
    expect(await ask((_, r) => void ((r.statusCode = 426), r.end("Upgrade Required")))).toBe("other");
    const [port] = await freePorts(1);
    expect(await whoAnswers(`http://127.0.0.1:${port}`, "demo-x")).toBeUndefined();
  });
  it("finds ports that are all different", async () => {
    for (let i = 0; i < 50; i++) expect(new Set(await freePorts(4)).size).toBe(4);
  });
});
