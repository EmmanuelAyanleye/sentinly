// A tiny in-memory app for testing sign-in and accounts. Not one of the demos.
import { randomBytes } from "node:crypto";
import { sendJson, startServer } from "./helpers.js";

interface User {
  id: number;
  email: string;
  password: string;
  role: string;
  plan?: string;
  org_id?: number;
}

export interface FakeApp {
  url: string;
  users: User[];
  orgs: Array<{ id: number; name: string }>;
  requests: string[];
  close: () => Promise<void>;
}

export async function startFakeApp(): Promise<FakeApp> {
  const users: User[] = [{ id: 1, email: "admin@demo.local", password: "admin-pass", role: "admin" }];
  const tokens = new Map<string, number>();
  const keys = new Map<string, { userId: number; scope: string }>();
  const orgs: Array<{ id: number; name: string }> = [];
  const requests: string[] = [];

  const parseBody = (body: string, type: string | undefined): Record<string, string> => {
    if (!body) return {};
    if (type?.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(body));
    return JSON.parse(body) as Record<string, string>;
  };

  const server = await startServer((req, res, raw) => {
    const url = req.url ?? "/";
    requests.push(`${req.method} ${url}`);
    const body = parseBody(raw, req.headers["content-type"]);
    const auth = req.headers.authorization?.replace(/^Bearer /, "") ?? /sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
    const apiKey = req.headers["x-api-key"];
    const keyed = typeof apiKey === "string" ? keys.get(apiKey) : undefined;
    const me = keyed
      ? users.find((u) => u.id === keyed.userId)
      : auth
        ? users.find((u) => u.id === tokens.get(auth))
        : undefined;

    if (url === "/health" || url === "/") return sendJson(res, 200, { status: "ok" });
    if (url === "/openapi.json") return sendJson(res, 200, { openapi: "3.1.0", paths: { "/api/x": { get: {} } } });

    if (url === "/api/signup" && req.method === "POST") {
      const user: User = { id: users.length + 1, email: body.email!, password: body.password!, role: "customer" };
      if (body.org_id !== undefined) user.org_id = Number(body.org_id);
      users.push(user);
      return sendJson(res, 201, { id: user.id, email: user.email });
    }
    if ((url === "/api/login" || url === "/form-login") && req.method === "POST") {
      const user = users.find((u) => u.email === body.email && u.password === body.password);
      if (!user) return sendJson(res, 401, { error: "Wrong email or password" });
      const token = randomBytes(8).toString("hex");
      tokens.set(token, user.id);
      if (url === "/form-login") {
        res.writeHead(302, { Location: "/", "Set-Cookie": [`sid=${token}; HttpOnly; Path=/`, "theme=dark; Path=/"] });
        return res.end();
      }
      return sendJson(res, 200, { data: { access_token: token } }, { "Set-Cookie": `sid=${token}; HttpOnly; Path=/` });
    }
    const roleMatch = /^\/api\/admin\/users\/(\d+)$/.exec(url);
    if (roleMatch && req.method === "PATCH") {
      if (!me) return sendJson(res, 401, {});
      if (me.role !== "admin") return sendJson(res, 403, {});
      const user = users.find((u) => u.id === Number(roleMatch[1]));
      if (!user) return sendJson(res, 404, {});
      if (body.role) user.role = body.role;
      if (body.plan) user.plan = body.plan;
      return sendJson(res, 200, { id: user.id, role: user.role });
    }
    if (url === "/api/orgs" && req.method === "POST") {
      if (me?.role !== "admin") return sendJson(res, 403, {});
      const org = { id: orgs.length + 10, name: body.name! };
      orgs.push(org);
      return sendJson(res, 201, org);
    }
    if (url === "/api/keys" && req.method === "POST") {
      if (!me || keyed) return sendJson(res, 401, {});
      const key = `k_${randomBytes(6).toString("hex")}`;
      keys.set(key, { userId: me.id, scope: body.scope ?? "read" });
      return sendJson(res, 201, { key });
    }
    if (url === "/api/me") {
      if (!me) return sendJson(res, 401, {});
      return sendJson(res, 200, { id: me.id, role: me.role, ...(me.plan ? { plan: me.plan } : {}), ...(me.org_id ? { org_id: me.org_id } : {}), ...(keyed ? { scope: keyed.scope } : {}) });
    }
    sendJson(res, 404, {});
  });

  return { url: server.url, users, orgs, requests, close: server.close };
}
