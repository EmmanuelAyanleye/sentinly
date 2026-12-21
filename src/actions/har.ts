// Read actions from a HAR file: a recording of web requests saved from the browser's developer tools.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeAction, METHODS, type Action, type Method } from "./types.js";

export class HarError extends Error {}

interface HarEntry {
  _resourceType?: string;
  request?: {
    method?: string;
    url?: string;
    postData?: { mimeType?: string; text?: string };
  };
}

const ASSET_TYPES = new Set(["stylesheet", "script", "image", "font", "media", "manifest", "texttrack", "websocket"]);
const ASSET_EXT = /\.(js|mjs|cjs|map|css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|txt|xml|wasm)$/i;
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Does this path segment look like a record id rather than a word? */
export function looksLikeId(segment: string): boolean {
  if (/^\d+$/.test(segment)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true;
  if (/^[0-9a-f]{16,}$/i.test(segment) && /\d/.test(segment)) return true;
  return /^[A-Za-z0-9_-]{20,}$/.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment);
}

function singular(word: string): string {
  if (word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ses")) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** /api/bookings/42/items/7 → /api/bookings/{booking_id}/items/{id} */
export function templatePath(path: string): string {
  const parts = path.split("/");
  const idPositions = parts.map((p, i) => (p && looksLikeId(decodeURIComponent(p)) ? i : -1)).filter((i) => i >= 0);
  const last = idPositions.at(-1);
  let unnamed = 0;
  for (const i of idPositions) {
    if (i === last) {
      parts[i] = "{id}";
      continue;
    }
    const before = parts[i - 1];
    parts[i] = before && !before.startsWith("{") ? `{${singular(before).replace(/[^A-Za-z0-9_]/g, "_")}_id}` : `{id${++unnamed}}`;
  }
  return parts.join("/");
}

function sameOrigin(entry: URL, app: URL): boolean {
  if (entry.protocol !== app.protocol || entry.port !== app.port) return false;
  return entry.hostname === app.hostname || (LOCAL.has(entry.hostname) && LOCAL.has(app.hostname));
}

function parseBody(postData: { mimeType?: string; text?: string } | undefined): unknown {
  if (!postData?.text || !(postData.mimeType ?? "").includes("json")) return undefined;
  try {
    const body: unknown = JSON.parse(postData.text);
    return typeof body === "object" && body !== null ? body : undefined;
  } catch {
    return undefined;
  }
}

export function readHar(path: string, configDir: string): HarEntry[] {
  let doc: { log?: { entries?: HarEntry[] } };
  try {
    doc = JSON.parse(readFileSync(resolve(configDir, path), "utf8"));
  } catch (err) {
    throw new HarError(`${path}: ${(err as Error).message.split("\n")[0]}`);
  }
  if (!Array.isArray(doc.log?.entries)) throw new HarError(`${path} isn't a HAR file`);
  return doc.log.entries;
}

/** The app's own requests from a recording, as actions with real ids turned into {placeholders}. */
export function actionsFromHar(entries: HarEntry[], appUrl: string, alsoUrl?: string): Action[] {
  const app = new URL(appUrl);
  // With --url, the recording was still made on the config's own address: both count.
  const also = alsoUrl && alsoUrl !== appUrl ? new URL(alsoUrl) : undefined;
  const basePath = app.pathname.replace(/\/+$/, "");
  const byKey = new Map<string, Action>();

  for (const entry of entries) {
    const req = entry.request;
    const method = req?.method?.toUpperCase() as Method | undefined;
    if (!req?.url || !method || !METHODS.includes(method)) continue;
    if (entry._resourceType && ASSET_TYPES.has(entry._resourceType)) continue;

    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      continue;
    }
    if (!(sameOrigin(url, app) || (also && sameOrigin(url, also))) || ASSET_EXT.test(url.pathname)) continue;

    let path = url.pathname;
    if (basePath && path.startsWith(`${basePath}/`)) path = path.slice(basePath.length);
    const action = makeAction(method, templatePath(path), "har");
    const existing = byKey.get(action.key);
    const body = parseBody(req.postData);
    if (existing) {
      existing.exampleBody ??= body;
      continue;
    }
    if (body !== undefined) action.exampleBody = body;
    byKey.set(action.key, action);
  }
  return [...byKey.values()];
}
