import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { recordConfirmation } from "../src/config/confirm.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatDoctor, runDoctor } from "../src/commands/doctor.js";
import { startFakeApp } from "./fake-app.js";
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
    const app = await startFakeApp();
    closers.push(app.close);
    const config = minimalConfig(app.url).replace(
      /accounts:[\s\S]*?roles: \[customer\]/,
      `accounts:
  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  signup_role: customer
  set_role: PATCH /api/admin/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: admin@demo.local, password: admin-pass }
roles: [customer, staff]`,
    );
    const dir = tempDir({ "sentinly.yml": config.replace("auth:\n  type: token", "auth:\n  type: cookie") });
    const result = await runDoctor({ cwd: dir, env: {}, confirm: { yes: true } });
    expect(result.checks.map((c) => [c.name, c.ok])).toEqual([
      ["Config is valid", true],
      ["Address is local", true],
      ["App is reachable", true],
      ["OpenAPI file can be read", true],
      ["Actions found", true],
      ["Every account can sign in", true],
      ["Test accounts removed", true],
    ]);
    expect(result.checks.at(-2)?.detail).toBe("4 of 4 signed in (customer ×2, staff ×2), accounts by signup");
    expect(result.checks.at(-1)?.detail).toBe("left 4 test accounts in the app. Set reset in sentinly.yml to have them removed");
    expect(result.ok).toBe(true);
    expect(formatDoctor(result)).toContain("All checks passed.");
  });

  it("keeps state.json out of git after doctor alone, in a fresh folder", async () => {
    const app = await startFakeApp();
    closers.push(app.close);
    const config = minimalConfig(app.url).replace(
      /accounts:[\s\S]*?roles: \[customer\]/,
      `accounts:
  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  signup_role: customer
  set_role: PATCH /api/admin/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: admin@demo.local, password: admin-pass }
roles: [customer]`,
    );
    const dir = tempDir({ "sentinly.yml": config.replace("auth:\n  type: token", "auth:\n  type: cookie") });
    await runDoctor({ cwd: dir, env: {}, confirm: { yes: true } });
    // doctor made signup accounts, so the project key exists, and so must the .gitignore.
    expect(readFileSync(join(dir, "sentinly", "state.json"), "utf8")).toContain('"key"');
    expect(readFileSync(join(dir, "sentinly", ".gitignore"), "utf8").split("\n")).toContain("state.json");
    // And git really leaves it out.
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: dir, encoding: "utf8" }).trim().split("\n");
    expect(staged).toEqual(["sentinly.yml", "sentinly/.gitignore"]);
  });

  it("adds what's missing to an older sentinly/.gitignore and keeps the rest", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "sentinly"));
    writeFileSync(join(dir, "sentinly", ".gitignore"), "runs/\nmy-notes.txt");
    recordConfirmation(dir, "http://localhost:1");
    const lines = readFileSync(join(dir, "sentinly", ".gitignore"), "utf8").split("\n");
    expect(lines).toEqual(expect.arrayContaining(["runs/", "my-notes.txt", "state.json", "report.html", "sentinly.lock.new"]));
    expect(lines.filter((l) => l === "runs/")).toHaveLength(1);
    expect(existsSync(join(dir, "sentinly", "state.json"))).toBe(true);
  });

  it("runs reset after the account check, so doctor leaves nothing behind", async () => {
    const app = await startFakeApp();
    closers.push(app.close);
    const config = minimalConfig(app.url, "reset: echo done >> resets.txt").replace(
      /accounts:[\s\S]*?roles: \[customer\]/,
      `accounts:
  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  signup_role: customer
  set_role: PATCH /api/admin/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: admin@demo.local, password: admin-pass }
roles: [customer]`,
    );
    const dir = tempDir({ "sentinly.yml": config.replace("auth:\n  type: token", "auth:\n  type: cookie") });
    const result = await runDoctor({ cwd: dir, env: {}, confirm: { yes: true } });
    expect(result.checks.at(-1)).toEqual({ name: "Test accounts removed", ok: true, detail: "ran reset: echo done >> resets.txt" });
    expect(readFileSync(join(dir, "resets.txt"), "utf8")).toBe("done\n");
    expect(result.ok).toBe(true);
  });

  it("won't create accounts until the test database is confirmed", async () => {
    const app = await startFakeApp();
    closers.push(app.close);
    const config = minimalConfig(app.url).replace(
      /accounts:[\s\S]*?roles: \[customer\]/,
      `accounts:
  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  set_role: PATCH /api/admin/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: admin@demo.local, password: admin-pass }
roles: [customer]`,
    );
    const result = await runDoctor({ cwd: tempDir({ "sentinly.yml": config }), env: {}, confirm: { interactive: false } });
    expect(result.checks.at(-1)).toMatchObject({ name: "Test database confirmed", ok: false });
    expect(app.requests.some((r) => r.startsWith("POST /api/signup"))).toBe(false);
  });

  it("lists every manual account that can't sign in", async () => {
    const url = await fakeApp();
    const result = await runDoctor({ cwd: tempDir({ "sentinly.yml": minimalConfig(url) }), env: {} });
    expect(result.checks.at(-1)).toMatchObject({ name: "Every account can sign in", ok: false, detail: "0 of 2 signed in" });
    expect(result.checks.at(-1)?.fix).toContain("customer 1 (a@test.local)");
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
      "api.yaml": "openapi: 3.1.0\npaths:\n  /x:\n    get: {}\n",
      "rec.har": JSON.stringify({
        log: {
          entries: [
            { request: { method: "GET", url: `${url}/api/things/12` } },
            { request: { method: "GET", url: `${url}/api/things/13` } },
            { request: { method: "DELETE", url: `${url}/api/things/12` } },
          ],
        },
      }),
    });
    const result = await runDoctor({ cwd: dir, env: {} });
    expect(result.checks.find((c) => c.name.startsWith("OpenAPI"))?.detail).toBe("./api.yaml: 1 actions");
    expect(result.checks.find((c) => c.name.startsWith("Browser"))?.detail).toBe("./rec.har: 2 actions");
    expect(result.actions?.actions.map((a) => a.key)).toEqual(["GET /api/things/{id}", "DELETE /api/things/{id}", "GET /x"]);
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
    expect(result.checks.find((c) => c.name === "Actions have a source")).toMatchObject({ ok: false });
  });
});
