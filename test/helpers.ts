import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OURS } from "./temp.js";

/** A fresh temporary folder, optionally with files in it. test/temp.ts removes it when the run is over. */
export function tempDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), process.env[OURS] ?? "sentinly-test-"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

export type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

/** Start a throwaway local HTTP server. Returns its base URL and a close function. */
export async function startServer(handler: Handler): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => handler(req, res, body));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/** A minimal valid config, as YAML, for a given app address. */
export function minimalConfig(url: string, extra = ""): string {
  return `version: 1
app:
  url: ${url}
  ready: /health
actions:
  openapi: /openapi.json
auth:
  type: token
  login: POST /api/login
  body: { email: "{email}", password: "{password}" }
accounts:
  method: manual
  accounts:
    customer:
      - { email: a@test.local, password: pw1 }
      - { email: b@test.local, password: pw2 }
roles: [customer]
${extra}`;
}
