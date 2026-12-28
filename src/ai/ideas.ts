// AI in reading the code: what else is worth trying, going by what Sentinly wasn't sure of and the code
// that uses it. An idea is only that. Sentinly makes a test out of it (src/contribute/ideas.ts), and one
// it can't test is a place to read, never a finding.
import { z } from "zod";
import { saysWho, type JobIdea } from "../firebase/backend.js";
import type { Place } from "../contribute/draft.js";
import { clean } from "../contribute/text.js";
import type { Ai } from "./ask.js";
import { filesAbout, line } from "./setup.js";

/** What Sentinly does with an idea. */
export type Way =
  /** Send these fields along too. */
  | { kind: "field"; fields: string[] }
  /** Try an action nobody knew the body of. */
  | { kind: "body"; action: string; body: Record<string, unknown> }
  /** Try an action that wasn't on the list. */
  | { kind: "route"; action: string }
  /** Run one of the project's own Firebase functions on a record. */
  | { kind: "job"; job: JobIdea }
  /** Nothing: it can't be tested. */
  | { kind: "read" };

export interface Idea {
  why: string;
  place?: Place;
  way: Way;
}

const MOST = 8;
const NAME = /^[A-Za-z][\w]{0,59}$/;
const action = z
  .string()
  .max(200)
  .transform((a) => a.trim().replace(/:([A-Za-z_]\w*)/g, "{$1}"))
  .pipe(z.string().regex(/^(GET|POST|PUT|PATCH|DELETE) \/(?!.*\.\.)[\w\-./~]*(\{\w+\}[\w\-./~]*)*$/));
const small = (most: number) => z.record(z.string(), z.unknown()).refine((o) => JSON.stringify(o).length <= most && !/"(__proto__|constructor|prototype)":/.test(JSON.stringify(o)), "too long");

const PART = "[\\w.{}@-]+";
const filled = (most: number) => small(most).refine((o) => Object.keys(o).length > 0 && Object.keys(o).every((k) => NAME.test(k)), "fields by their names");
const JOB = z
  .object({
    run: z.string().regex(/^[A-Za-z][\w.-]{0,80}$/),
    tries: z.enum(["fake", "stops"]),
    collection: z.string().max(200).regex(new RegExp(`^${PART}(/${PART}/${PART})*$`)),
    good: filled(4000),
    needs: z.array(z.object({ path: z.string().max(200).regex(new RegExp(`^${PART}/${PART}(/${PART}/${PART})*$`)), fields: small(3000) })).max(10).default([]),
    add: filled(2000).nullish(),
    leave_out: z.array(z.string().regex(NAME)).max(20).nullish(),
    set: filled(2000).nullish(),
  })
  // The bad one has to be bad in the way that's tried.
  .refine((j) => (j.tries === "fake" ? Object.entries(j.add ?? {}).some(([k, v]) => v === "{other}" && saysWho(k) && !(k in j.good)) : Boolean(j.leave_out?.some((f) => f in j.good) || j.set)), "nothing's wrong with it")
  .transform(({ add, leave_out, set, ...j }): JobIdea => ({ ...j, ...(j.tries === "fake" ? { add: add! } : { ...(leave_out?.length ? { leave_out: leave_out.filter((f) => f in j.good) } : {}), ...(set ? { set } : {}) }) }));

const WAYS = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("job"), job: JOB }),
  z.object({ kind: z.literal("field"), fields: z.array(z.string().regex(NAME)).min(1).max(5) }),
  z.object({ kind: z.literal("body"), action, body: small(3000) }),
  z.object({ kind: z.literal("route"), action }),
  z.object({ kind: z.literal("read") }),
]);
const ABOUT = z.object({ why: z.string().trim().min(10), file: z.string().nullish(), line: z.number().int().positive().nullish() });
const IDEAS = z.object({ ideas: z.array(z.unknown()).max(50) });

/** What came back, without what isn't an idea. One that can't be made into a test is still something to read. */
export function ideasIn(given: unknown[], files: Map<string, string>): Idea[] {
  const out: Idea[] = [];
  for (const one of given) {
    const about = ABOUT.safeParse(one);
    if (!about.success) continue;
    const { why, file, line: at } = about.data;
    const way = WAYS.safeParse(one);
    const text = file ? files.get(file) : undefined;
    // A line that isn't there is a sign of the rest, but the file may still be right.
    const place = text === undefined ? undefined : { file: file!, line: at && at <= text.split("\n").length ? at : 1 };
    const idea: Idea = { why: line(why, 300), ...(place ? { place } : {}), way: way.success ? clean(way.data) : { kind: "read" } };
    // With no way to test it and no place to look, there's nothing for anybody to do.
    if (idea.way.kind === "read" && !place) continue;
    if (!out.some((o) => JSON.stringify(o.way) === JSON.stringify(idea.way) && (idea.way.kind !== "read" || o.why === idea.why))) out.push(idea);
  }
  return out.slice(0, MOST);
}

const FOR_ALL = `Sentinly ran this app and tried what it knows as two accounts of each kind of user, and signed out. You get what it did, what it wasn't sure of, and the code.
Suggest up to ${MOST} other things to try, where the code gives a reason to think that somebody could read or change what isn't theirs, act in somebody else's name, or break the app for others. Start with what Sentinly wasn't sure of: read the code that uses that data. Leave out what it already tried, and what the code clearly prevents. No ideas is a fine answer.
In why, say in one or two plain sentences what could go wrong and what in the code makes you think so. Give the file and line. Don't say that it is a hole: that's for the test to show.
Each idea has a kind, which says how Sentinly tries it:`;

/** For an API. */
export const API_WAYS = `- "field": fields that the server should decide, sent along when a record is made or changed. Give fields, their names in the body.
- "body": an action from the "not tried" list, with a body that the code accepts. Give action and body. Write {marker} for a piece of text and {unique} for something that has to be different each time.
- "route": an action in the code that isn't in the "tried" or "not tried" list. Give action, with {id} for ids.
- "read": anything else. Sentinly can't test it, so a person reads it.`;
export const API_SHAPE = '{"ideas": [{"kind": "field", "fields": ["featured"], "why": "...", "file": "src/notes.js", "line": 12}, {"kind": "body", "action": "POST /notes/{id}/share", "body": {"email": "{unique}@example.com"}, "why": "...", "file": "src/share.js", "line": 4}, {"kind": "read", "why": "...", "file": "src/jobs.js", "line": 30}]}';

/** For Firestore rules, and the functions beside them. */
export const JOB_WAYS = `- "job": a Cloud Function that runs at set times or when a document is added, and reads records that people add themselves. Sentinly adds an ordinary record first, then a bad one the rules still take, and runs the function on each. Only suggest one the rules would let a signed-in user add. Give job:
  run: the name the function is exported with.
  tries: "fake" when the function would write something in somebody else's name, since it copies fields that the app never sends. "stops" when a scheduled function would fail on the bad record, before it gets to other people's.
  collection: where the record goes. good: an ordinary record, with every field the app sends. needs: documents that have to be there first, with their path and fields.
  For fake, add: the fields the bad record has more, one of them saying who it's from, with "{other}" in it, by names that the code uses when it shows it. For stops, leave_out: names of fields it hasn't, or set: fields with something in them that the function can't use.
  Write {me} for the ID of whoever adds the record, {other} for somebody else's, {text} for a piece of text, and {now} for the time it's added.
- "read": anything else, like a function that runs on a request, or a way to misuse something that needs more than one record. Sentinly can't test it, so a person reads it.`;
export const JOB_SHAPE = '{"ideas": [{"kind": "job", "job": {"run": "publishComments", "tries": "stops", "collection": "comments", "good": {"authorId": "{me}", "postId": "post1", "text": "{text}"}, "needs": [{"path": "posts/post1", "fields": {"title": "A post"}}], "leave_out": ["postId"]}, "why": "...", "file": "functions/index.js", "line": 12}, {"kind": "read", "why": "...", "file": "functions/mail.js", "line": 30}]}';

export async function ideasFor(ai: Ai, saw: object, about: { ways: string; shape: string; words: string[]; always: RegExp }, files: Map<string, string>): Promise<Idea[]> {
  const got = await ai.ask({
    to: "read the code for more things to test",
    task: `${FOR_ALL}\n${about.ways}`,
    shape: about.shape,
    about: JSON.stringify(saw, null, 1),
    files: filesAbout(files, about.words, about.always),
    answer: IDEAS,
  });
  return got ? ideasIn(got.ideas, files) : [];
}
