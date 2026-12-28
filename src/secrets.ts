// Every password, token, cookie and key a run learns is remembered here, so
// it can be hidden from anything Sentinly prints or saves. Apps often repeat a
// request back in an error ("input": {"password": …}), so an answer is never
// shown without going through redact() first.

const HIDDEN = "[hidden]";
const known = new Set<string>();

/** Remember a secret. Very short values are skipped: hiding them would garble ordinary text. */
export function rememberSecret(value: unknown): void {
  if (typeof value !== "string" || value.length < 4) return;
  known.add(value);
  // The same value as it appears inside JSON, a URL or a form body.
  known.add(JSON.stringify(value).slice(1, -1));
  known.add(encodeURIComponent(value));
}

/** Remember every secret inside a set of headers, like "Bearer abc" or "sid=abc; theme=dark". */
export function rememberHeaders(headers: Record<string, string>): void {
  for (const value of Object.values(headers)) {
    rememberSecret(value);
    for (const part of value.split(/[;\s]+/)) {
      // "Bearer" is no secret, and hiding the word would only spoil what's said about it.
      if (/^(bearer|basic|token|jwt|apikey|digest)$/i.test(part)) continue;
      const eq = part.indexOf("=");
      rememberSecret(eq >= 0 ? part.slice(eq + 1) : part);
    }
  }
}

/** Replace every remembered secret in the text. */
export function redact(text: string): string {
  if (known.size === 0) return text;
  let out = text;
  // Longest first, so a secret that contains another is hidden whole.
  for (const secret of [...known].sort((a, b) => b.length - a.length)) {
    if (out.includes(secret)) out = out.split(secret).join(HIDDEN);
  }
  return out;
}

/** The start of an app's answer, for an error message: secrets hidden first, then cut. */
export function snippet(text: string, max = 120): string {
  return redact(text).replace(/\s+/g, " ").trim().slice(0, max);
}

/** For tests. */
export function forgetSecrets(): void {
  known.clear();
}
