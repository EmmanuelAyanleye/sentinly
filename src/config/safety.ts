// The safety lock: Sentinly only ever talks to the developer's own machine.

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type LocalCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** True only for http(s) URLs on localhost, 127.0.0.1 or ::1. */
export function checkLocalAddress(address: string): LocalCheck {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return { ok: false, reason: `"${address}" isn't a valid address. Use something like http://localhost:8000` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `"${address}" must start with http:// or https://` };
  }
  if (!LOCAL_HOSTS.has(url.hostname)) {
    return {
      ok: false,
      reason:
        `Sentinly only runs against your own machine. ${url.host} isn't localhost, 127.0.0.1 or ::1. ` +
        "Start a local copy of your app with a test database and point app.url at it.",
    };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "Put sign-in details in the auth and accounts sections, not in the address" };
  }
  return { ok: true, url };
}

export class SafetyError extends Error {}

/** Throws SafetyError unless the address is local. Call before any request. */
export function assertLocalAddress(address: string): URL {
  const result = checkLocalAddress(address);
  if (!result.ok) throw new SafetyError(result.reason);
  return result.url;
}
