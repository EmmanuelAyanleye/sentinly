// A tiny in-memory app for testing sign-in and accounts. Not one of the demos.
import { randomBytes } from "node:crypto";
import { sendJson, startServer } from "./helpers.js";

interface User {
  id: number;
  email: string;
  password: string;
  role: string;
}

export interface FakeApp {
  url: string;
  users: User[];
  requests: string[];
  close: () => Promise<void>;
}

export async function startFakeApp(): Promise<FakeApp> {
  const users: User[] = [{ id: 1, email: "admin@demo.local", password: "admin-pass", role: "admin" }];
  const tokens = new Map<string, number>();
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
    const me = auth ? users.find((u) => u.id === tokens.get(auth)) : undefined;

    if (url === "/health" || url === "/") return sendJson(res, 200, { status: "ok" });
    if (url === "/openapi.json") return sendJson(res, 200, { openapi: "3.1.0", paths: { "/api/x": {} } });

    if (url === "/api/signup" && req.method === "POST") {
      const user = { id: users.length + 1, email: body.email!, password: body.password!, role: "customer" };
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
      user.role = body.role!;
      return sendJson(res, 200, { id: user.id, role: user.role });
    }
    if (url === "/api/me") return me ? sendJson(res, 200, { id: me.id, role: me.role }) : sendJson(res, 401, {});
    sendJson(res, 404, {});
  });

  return { url: server.url, users, requests, close: server.close };
}
