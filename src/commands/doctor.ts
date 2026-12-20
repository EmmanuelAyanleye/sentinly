// `sentinly doctor`: check the config before a run, one line per check.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { ConfigError, loadConfig, type LoadedConfig } from "../config/load.js";
import { checkLocalAddress } from "../config/safety.js";
import { HttpClient, joinUrl, type FetchLike } from "../http.js";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export interface DoctorOptions {
  configPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
}

export interface DoctorResult {
  ok: boolean;
  checks: Check[];
}

function describeError(err: unknown): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string } };
  if (e.name === "TimeoutError") return "it didn't answer within 10 seconds";
  if (e.cause?.code === "ECONNREFUSED") return "nothing is listening there";
  return e.message ?? String(err);
}

function hasPaths(doc: unknown): doc is { paths: Record<string, unknown> } {
  return typeof doc === "object" && doc !== null && typeof (doc as { paths?: unknown }).paths === "object";
}

async function checkOpenApi(loaded: LoadedConfig, http: HttpClient, source: string): Promise<Check> {
  const name = "OpenAPI file can be read";
  try {
    let doc: unknown;
    if (source.startsWith("/") || /^https?:\/\//.test(source)) {
      const url = source.startsWith("/") ? joinUrl(loaded.config.app.url, source) : source;
      const local = checkLocalAddress(url);
      if (!local.ok) return { name, ok: false, detail: local.reason };
      const res = await http.request("GET", url);
      if (res.status < 200 || res.status > 299) {
        return { name, ok: false, detail: `${url} answered ${res.status}`, fix: "Check actions.openapi" };
      }
      doc = res.json ?? parse(res.text);
    } else {
      doc = parse(readFileSync(resolve(loaded.dir, source), "utf8"));
    }
    if (!hasPaths(doc)) {
      return { name, ok: false, detail: `${source} has no "paths"`, fix: "Point actions.openapi at an OpenAPI file" };
    }
    return { name, ok: true, detail: `${source}: ${Object.keys(doc.paths).length} paths` };
  } catch (err) {
    return { name, ok: false, detail: `${source}: ${describeError(err)}`, fix: "Check actions.openapi" };
  }
}

function checkHar(loaded: LoadedConfig, source: string): Check {
  const name = "Browser recording can be read";
  try {
    const doc = JSON.parse(readFileSync(resolve(loaded.dir, source), "utf8")) as { log?: { entries?: unknown[] } };
    if (!Array.isArray(doc.log?.entries)) {
      return { name, ok: false, detail: `${source} isn't a HAR file`, fix: "Save it from the browser's Network tab" };
    }
    return { name, ok: true, detail: `${source}: ${doc.log.entries.length} requests` };
  } catch (err) {
    return { name, ok: false, detail: `${source}: ${describeError(err)}`, fix: "Check actions.har" };
  }
}

/** Checks that need a valid, local config. Later sections add more. */
export type ExtraCheck = (loaded: LoadedConfig, http: HttpClient) => Promise<Check[]>;
const extraChecks: ExtraCheck[] = [];
export function addDoctorCheck(check: ExtraCheck): void {
  extraChecks.push(check);
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const checks: Check[] = [];
  const done = (): DoctorResult => ({ ok: checks.every((c) => c.ok), checks });

  // 1. The config itself.
  let loaded: LoadedConfig;
  try {
    loaded = loadConfig(options.configPath, options.cwd, options.env);
    checks.push({ name: "Config is valid", ok: true, detail: loaded.path });
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    checks.push({ name: "Config is valid", ok: false, detail: err.message, fix: err.problems.join("; ") || undefined });
    return done();
  }
  const { config } = loaded;

  // 2. The safety lock, before any request is sent.
  const local = checkLocalAddress(config.app.url);
  if (!local.ok) {
    checks.push({ name: "Address is local", ok: false, detail: local.reason });
    return done();
  }
  checks.push({ name: "Address is local", ok: true, detail: config.app.url });

  // 3. The app answers.
  const http = new HttpClient(options.fetchImpl);
  const readyUrl = joinUrl(config.app.url, config.app.ready ?? "/");
  try {
    const res = await http.request("GET", readyUrl);
    const healthy = config.app.ready ? res.status >= 200 && res.status <= 299 : true;
    checks.push(
      healthy
        ? { name: "App is reachable", ok: true, detail: `${readyUrl} answered ${res.status}` }
        : { name: "App is reachable", ok: false, detail: `${readyUrl} answered ${res.status}`, fix: "Check app.ready" },
    );
  } catch (err) {
    checks.push({
      name: "App is reachable",
      ok: false,
      detail: `${readyUrl}: ${describeError(err)}`,
      fix: "Start your app locally, then run doctor again",
    });
    return done();
  }

  // 4. Every action source can be read.
  const { openapi, har, extra } = config.actions;
  if (openapi) checks.push(await checkOpenApi(loaded, http, openapi));
  if (har) checks.push(checkHar(loaded, har));
  if (extra.length > 0) {
    checks.push({ name: "Extra actions are listed", ok: true, detail: `${extra.length} in actions.extra` });
  }
  if (!openapi && !har && extra.length === 0) {
    checks.push({
      name: "Actions have a source",
      ok: false,
      detail: "No OpenAPI file, browser recording or extra actions",
      fix: "Set actions.openapi, actions.har or actions.extra",
    });
  }

  for (const extraCheck of extraChecks) checks.push(...(await extraCheck(loaded, http)));
  return done();
}

export function formatDoctor(result: DoctorResult): string {
  const lines = result.checks.map((c) => {
    const head = `${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`;
    return c.fix && !c.ok ? `${head}\n    Fix: ${c.fix}` : head;
  });
  const failed = result.checks.filter((c) => !c.ok).length;
  lines.push("", failed === 0 ? "All checks passed." : `${failed} check${failed === 1 ? "" : "s"} failed.`);
  return lines.join("\n");
}
