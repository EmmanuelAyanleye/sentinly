// Records made with a broken token belong to no one: they must be listed when
// they can't be deleted, not noted under the account whose token was broken.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/load.js";
import { HttpClient } from "../src/http.js";
import { runMainPass } from "../src/run/engine.js";
import { sendJson, startServer, tempDir } from "./helpers.js";

interface Thing {
  id: number;
  owner: number | null;
  note: string;
}

/** Token sign-in; a token that doesn't check out counts as signed out, and signed-out creates work. */
async function startThings() {
  const users = [{ id: 1, email: "admin@demo.local", password: "admin-pass", role: "admin" }];
  const things: Thing[] = [];
  const tokens = new Map<string, number>();
  let next = 1;
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const server = await startServer((req, res, raw) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const method = req.method ?? "GET";
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const uid = tokens.get(req.headers.authorization?.replace(/^Bearer /, "") ?? "");
    const me = users.find((u) => u.id === uid);
    let m: RegExpExecArray | null;
    if (path === "/health") return sendJson(res, 200, {});
    if (path === "/api/signup" && method === "POST") {
      const user = { id: users.length + 1, email: String(body.email), password: String(body.password), role: "customer" };
      users.push(user);
      return sendJson(res, 201, { id: user.id });
    }
    if (path === "/api/login" && method === "POST") {
      const user = users.find((u) => u.email === body.email && u.password === body.password);
      if (!user) return sendJson(res, 401, {});
      const t = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: user.id, role: user.role, exp: 4102444800 })}.${randomBytes(16).toString("base64url")}`;
      tokens.set(t, user.id);
      return sendJson(res, 200, { access_token: t });
    }
    if ((m = /^\/api\/admin\/users\/(\d+)$/.exec(path)) && method === "PATCH") {
      if (me?.role !== "admin") return sendJson(res, 403, {});
      users.find((u) => u.id === Number(m![1]))!.role = String(body.role);
      return sendJson(res, 200, {});
    }
    if (path === "/api/things" && method === "POST") {
      // HOLE: signed out (or a broken token) still creates, with no owner.
      const t = { id: next++, owner: me?.id ?? null, note: String(body.note ?? "") };
      things.push(t);
      return sendJson(res, 201, t);
    }
    if ((m = /^\/api\/things\/(\d+)$/.exec(path))) {
      const t = things.find((x) => x.id === Number(m![1]));
      // Everyone else, admins included, gets "not found".
      if (!t || !me || t.owner !== me.id) return sendJson(res, 404, {});
      if (method === "GET") return sendJson(res, 200, t);
      if (method === "DELETE") {
        things.splice(things.indexOf(t), 1);
        return res.writeHead(204).end();
      }
    }
    sendJson(res, 404, {});
  });
  return { ...server, things };
}

let app: Awaited<ReturnType<typeof startThings>> | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("records made with a broken token", () => {
  it("are noted as made signed out and listed when they're still there", async () => {
    app = await startThings();
    const dir = tempDir({
      "sentinly.yml": `version: 1
app:
  url: ${app.url}
  ready: /health
resources:
  things:
    create: POST /api/things
    body: { note: "{marker}" }
    routes: ["GET /api/things/{id}", "DELETE /api/things/{id}"]
auth:
  type: token
  login: POST /api/login
  body: { email: "{email}", password: "{password}" }
accounts:
  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  signup_role: customer
  set_role: PATCH /api/admin/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: admin@demo.local, password: admin-pass }
roles: [customer]
`,
    });
    const result = await runMainPass(loadConfig("sentinly.yml", dir, {}), new HttpClient(), { confirm: { yes: true }, runId: "b1" });
    const broken = result.tries.filter((t) => t.pass.startsWith("broken_token") && t.action === "POST /api/things" && t.status === 201);
    expect(broken.length).toBeGreaterThan(0);

    // Every ownerless thing still in the app is listed, and none is noted under an account.
    const ownerless = app.things.filter((t) => t.owner === null).map((t) => t.id);
    expect(ownerless.length).toBeGreaterThan(broken.length - 1);
    for (const id of ownerless) {
      expect(result.leftovers).toContain(`things ${id} (made signed out)`);
      expect(result.records.find((r) => String(r.id) === String(id))?.owner).toBe("signed out");
    }
    // What the accounts made themselves was deleted.
    expect(app.things.filter((t) => t.owner !== null)).toEqual([]);
  });
});
