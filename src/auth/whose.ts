// Whose account is this? A link that's opened signs somebody in, and nothing in the link says it was the one who
// asked for it. So the app is asked: what it says right after, what's in its token, and the account's own page.
import { HttpClient, joinUrl } from "../http.js";
import { isTestEmail } from "./test-email.js";

/** Undefined when nothing says. */
export type Whose = "theirs" | "somebody else's" | undefined;

/** What to say then. */
export const WHOSE_NOT_SAID = "Your app signs people in with a link, and nothing in it says whose account a link opened. So when somebody signed in got something, Sentinly can't tell if it was their own or another account's. What would be a hole is marked unsure.";
/** In place of "nothing looks risky", which nobody can say then. */
export const WHOSE_NO_VERDICT = "Sentinly can't say if this is safe, because it couldn't judge what anybody signed in got";

/** The account's own page, by the last word of its address. */
const OWN_PAGE = /^(me|self|whoami|user|account|profile|session|current[-_]?user|my[-_](account|profile))$/i;
/** What an answer keeps a person under: { user: { email } }. */
const PERSON = /^(user|account|profile|me|member|customer|person|session|current_?user|data|result|payload|response)$/i;
const MAIL = /^(e_?mail(_?address)?)$/i;
const USER_ID = /^(user_?id|uid)$/i;
const MOST = 12;

export interface Known {
  email: string;
  /** From a sign-up of its own, and never from the sign-in that's being looked at. */
  userId?: string | number | undefined;
  /** The other test accounts' ids, from signing them up. */
  others?: Array<string | number> | undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** What an answer about whoever is signed in says. `own`: it's sure to be about them, and not about somebody they can see. */
export function whoseIs(json: unknown, who: Known, own: boolean): Whose {
  const within = (v: unknown, deep = 0): Array<Record<string, unknown>> => (isObject(v) && deep < 4 ? [v, ...Object.entries(v).flatMap(([k, x]) => (PERSON.test(k) ? within(x, deep + 1) : []))] : []);
  const people = within(json);
  for (const person of people) {
    for (const [k, v] of Object.entries(person)) {
      if (typeof v === "string" && MAIL.test(k)) {
        if (v.toLowerCase() === who.email.toLowerCase()) return "theirs";
        // The address of the app's own help desk says nothing.
        if (own && isTestEmail(v)) return "somebody else's";
      }
    }
  }
  // Only ids that are a person's: { id } at the top can be a profile's own.
  const ids = people.flatMap((person, at) => Object.entries(person).filter(([k, v]) => (USER_ID.test(k) || (at > 0 && /^_?id$/i.test(k))) && (typeof v === "string" || typeof v === "number")).map(([, v]) => String(v)));
  if (!own || who.userId === undefined) return undefined;
  if (ids.includes(String(who.userId))) return "theirs";
  return who.others?.some((o) => ids.includes(String(o))) ? "somebody else's" : undefined;
}

/** What a token says itself, when it's a JWT. */
function inToken(headers: Record<string, string>): unknown[] {
  return Object.values(headers).flatMap((h) =>
    [...h.matchAll(/\beyJ[\w-]+\.([\w-]+)\.[\w-]*/g)].flatMap((m) => {
      try {
        const said = JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
        const sub = said.sub;
        return [{ ...said, ...(typeof sub === "string" && sub.includes("@") ? { email: said.email ?? sub } : sub === undefined ? {} : { user_id: sub }) }];
      } catch {
        return [];
      }
    }),
  );
}

/**
 * Ask the app, until something says it's theirs. `reads`: pages with nothing to fill in, like /api/me.
 * Another test account's address isn't the end of it: an account's page may have the one who pays for it on it.
 */
export async function whoseSession(http: HttpClient, appUrl: string, headers: Record<string, string>, who: Known, answer: unknown, reads: string[]): Promise<Whose> {
  let another = false;
  for (const said of [answer, ...inToken(headers)]) {
    const whose = whoseIs(said, who, true);
    if (whose === "theirs") return whose;
    if (whose) another = true;
  }
  const own = (path: string) => OWN_PAGE.test(path.split("?")[0]!.split("/").filter(Boolean).at(-1) ?? "");
  const pages = reads.filter((p) => !p.includes("{")).sort((a, b) => Number(own(b)) - Number(own(a)));
  for (const path of pages.slice(0, MOST)) {
    const read = async (as: Record<string, string>) => {
      const res = await http.request("GET", joinUrl(appUrl, path), { headers: as }).catch(() => undefined);
      return res && res.status >= 200 && res.status <= 299 ? whoseIs(res.json, who, own(path)) : undefined;
    };
    const whose = await read(headers);
    // What anybody gets there, like the newest member, isn't about who's asking.
    if (!whose || (await read({})) === whose) continue;
    // One says it's theirs, and it isn't the account's own page: that doesn't outweigh one that is.
    if (whose === "theirs") return another && !own(path) ? undefined : whose;
    another = true;
  }
  return another ? "somebody else's" : undefined;
}
