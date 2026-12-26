// `sentinly review`: the report page on a local server, with Expected and Wrong
// buttons. Each mark is saved straight into sentinly/sentinly.lock.
import { projectName } from "../report/project.js";
import { frameworkOf } from "./init.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { STATE_DIR } from "../config/confirm.js";
import { assumptionsOf } from "../config/assumptions.js";
import { loadConfig } from "../config/load.js";
import { lockPath, readLock, writeLock } from "../lock/file.js";
import type { Verdict } from "../lock/entries.js";
import { renderReport } from "../report/page.js";
import type { RunResult } from "../run/engine.js";
import { ME } from "../version.js";

export class ReviewError extends Error {}

export interface ReviewServer {
  url: string;
  close: () => Promise<void>;
}

/** The newest saved run, for the requests shown in the details. */
function latestRun(projectDir: string): RunResult | undefined {
  const dir = join(projectDir, STATE_DIR, "runs");
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir).filter((f) => /^\d{8}-\d{6}Z-[0-9a-f]+\.json$/.test(f)).sort();
  const last = files.at(-1);
  return last ? (JSON.parse(readFileSync(join(dir, last), "utf8")) as RunResult) : undefined;
}

const VERDICTS: Verdict[] = ["unreviewed", "expected", "wrong"];

export async function startReview(options: { configPath?: string; cwd?: string; env?: NodeJS.ProcessEnv; port?: number } = {}): Promise<ReviewServer> {
  const loaded = loadConfig(options.configPath, options.cwd, options.env);
  const path = lockPath(loaded.dir);
  if (!readLock(path)) throw new ReviewError(`There's no sentinly/sentinly.lock to review yet. Run ${ME} map first.`);
  // A fresh secret per session: the page carries it, and every save must send it back
  // in a header, which other websites can't add to a request to this machine.
  const token = randomBytes(16).toString("hex");
  const tokenOk = (value: string | null | undefined) =>
    typeof value === "string" && value.length === token.length && timingSafeEqual(Buffer.from(value), Buffer.from(token));

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, body: string, type = "application/json") => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(body);
    };
    if (req.method === "GET" && url.pathname === "/") {
      if (!tokenOk(url.searchParams.get("token"))) return send(403, "Open the address sentinly review printed.", "text/plain");
      const lock = readLock(path)!;
      const run = latestRun(loaded.dir) ?? { version: 1, runId: "", startedAt: "", finishedAt: new Date().toISOString(), app: lock.app, roles: lock.roles, accounts: [], actions: [], records: [], tries: [], skipped: [], leftovers: [], reset: { before: false, after: false } };
      return send(200, renderReport({ run, project: projectName(loaded.dir), lock, review: { token }, assumptions: assumptionsOf(loaded.config, lock.entries), framework: frameworkOf(loaded.dir, loaded.config.framework) }), "text/html; charset=utf-8");
    }
    if (req.method === "POST" && url.pathname === "/api/verdict") {
      if (!tokenOk(req.headers["x-sentinly-token"] as string | undefined)) return send(403, '{"error":"wrong token"}');
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 10_000) req.destroy();
      });
      req.on("end", () => {
        let body: { id?: unknown; verdict?: unknown };
        try {
          body = JSON.parse(raw);
        } catch {
          return send(400, '{"error":"not JSON"}');
        }
        const lock = readLock(path)!;
        const entry = lock.entries.find((e) => e.id === body.id);
        if (!entry || !VERDICTS.includes(body.verdict as Verdict)) return send(400, '{"error":"unknown id or verdict"}');
        entry.verdict = body.verdict as Verdict;
        entry.approved = entry.verdict === "expected";
        writeLock(loaded.dir, lock);
        send(200, JSON.stringify({ ok: true, id: entry.id, verdict: entry.verdict, approved: entry.approved }));
      });
      return;
    }
    send(404, '{"error":"not found"}');
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(options.port ?? 0, "127.0.0.1", () => ok());
  });
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}
