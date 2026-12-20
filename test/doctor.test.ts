import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatDoctor, runDoctor } from "../src/commands/doctor.js";
import { minimalConfig, sendJson, startServer, tempDir } from "./helpers.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function fakeApp(openapi: unknown = { openapi: "3.1.0", paths: { "/api/a": {}, "/api/b": {} } }) {
  const app = await startServer((req, res) => {
    if (req.url === "/health") return sendJson(res, 200, { status: "ok" });
    if (req.url === "/openapi.json") return sendJson(res, 200, openapi);
    sendJson(res, 404, {});
  });
  closers.push(app.close);
  return app.url;
}

describe("doctor", () => {
  it("passes every check for a good config and a running app", async () => {
    const url = await fakeApp();
    const dir = tempDir({ "sentinly.yml": minimalConfig(url) });
    const result = await runDoctor({ cwd: dir, env: {} });
    expect(result.checks.map((c) => [c.name, c.ok])).toEqual([
      ["Config is valid", true],
      ["Address is local", true],
      ["App is reachable", true],
      ["OpenAPI file can be read", true],
    ]);
    expect(result.ok).toBe(true);
    expect(formatDoctor(result)).toContain("All checks passed.");
  });

  it("stops at a non-local address before sending any request", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const dir = tempDir({ "sentinly.yml": minimalConfig("https://shop.example.com") });
    const result = await runDoctor({ cwd: dir, env: {}, fetchImpl: fetchSpy });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.checks.at(-1)).toMatchObject({ name: "Address is local", ok: false });
    expect(formatDoctor(result)).toContain("only runs against your own machine");
  });

  it("says how to fix an app that isn't running", async () => {
    const dir = tempDir({ "sentinly.yml": minimalConfig("http://127.0.0.1:9") });
    const result = await runDoctor({ cwd: dir, env: {} });
    expect(result.ok).toBe(false);
    expect(result.checks.at(-1)).toMatchObject({ name: "App is reachable", ok: false });
    expect(result.checks.at(-1)?.fix).toContain("Start your app");
  });

  it("reports config problems with their paths", async () => {
    const dir = tempDir({ "sentinly.yml": "version: 1\napp: { url: http://localhost:1 }\n" });
    const result = await runDoctor({ cwd: dir, env: {} });
    expect(result.ok).toBe(false);
    expect(result.checks[0]?.fix).toContain("roles");
  });

  it("reads OpenAPI and HAR files from disk, relative to the config", async () => {
    const url = await fakeApp();
    const config = minimalConfig(url).replace("openapi: /openapi.json", "openapi: ./api.yaml\n  har: ./rec.har");
    const dir = tempDir({
      "sentinly.yml": config,
      "api.yaml": "openapi: 3.1.0\npaths:\n  /x: {}\n",
      "rec.har": JSON.stringify({ log: { entries: [{}, {}, {}] } }),
    });
    const result = await runDoctor({ cwd: dir, env: {} });
    expect(result.checks.find((c) => c.name.startsWith("OpenAPI"))?.detail).toContain("1 paths");
    expect(result.checks.find((c) => c.name.startsWith("Browser"))?.detail).toContain("3 requests");
    expect(result.ok).toBe(true);
  });

  it("fails an OpenAPI file with no paths", async () => {
    const url = await fakeApp({ hello: "world" });
    const dir = tempDir({ "sentinly.yml": minimalConfig(url) });
    const result = await runDoctor({ cwd: dir, env: {} });
    expect(result.checks.find((c) => c.name.startsWith("OpenAPI"))?.ok).toBe(false);
  });

  it("fails when there's no source of actions at all", async () => {
    const url = await fakeApp();
    const dir = tempDir();
    writeFileSync(join(dir, "sentinly.yml"), minimalConfig(url).replace("actions:\n  openapi: /openapi.json\n", ""));
    const result = await runDoctor({ cwd: dir, env: {} });
    expect(result.checks.at(-1)).toMatchObject({ name: "Actions have a source", ok: false });
  });
});
