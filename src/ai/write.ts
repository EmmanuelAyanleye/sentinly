// AI in writing: a clearer draft, and a fix for that code. The steps, the request and the answer stay as
// the test left them, and so does whether it's a hole. The developer reads all of it before it goes anywhere.
import { z } from "zod";
import type { Draft, Place } from "../contribute/draft.js";
import { outsideBlocks } from "../contribute/markdown.js";
import { clean } from "../contribute/text.js";
import type { Ai } from "./ask.js";
import { filesAbout } from "./setup.js";

const outsideCode = (text: string): string => outsideBlocks(text).lines.join("\n").replace(/(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, "");
/** Nothing in a report that leads somewhere, calls somebody or loads something. A closed block of code is code. */
const isPlain = (text: string): boolean => outsideBlocks(text).open === undefined && !/https?:\/\/|www\.|!\[|\]\(|<\/?[a-z!]|(^|\s)@[\w-]+/i.test(outsideCode(text));
const words = (most: number) => z.string().trim().min(10).max(most).refine(isPlain, "no links, HTML or @names outside code");

const WORDS = z.object({ wrong: words(400).refine((t) => !t.includes("\n"), "one paragraph"), matters: words(1200), fix: words(4000) });
export type Words = z.infer<typeof WORDS>;

export async function clearer(ai: Ai, finding: { sentence: string; action: string; place?: Place; draft: Draft; level: string }, files: Map<string, string>): Promise<Words | undefined> {
  const { draft, place, action } = finding;
  const nouns = action.split(/[ /]/).filter((p) => p && !p.startsWith("{") && !/^(GET|HEAD|POST|PUT|PATCH|DELETE|api|v\d+)$/.test(p));
  const always = place ? new RegExp(`^${place.file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) : /(^|\/)firestore\.rules$/;
  const got = await ai.ask({
    to: "write a clearer draft and suggest a fix",
    task: `Rewrite three parts of a report to the people who maintain this repo. A test already showed what happens, and only that is known.
wrong: what's wrong, in one or two plain sentences that somebody who knows the app understands at once.
matters: why it matters for this app, in a few sentences. Only what follows from the test and the code. No scores, no guesses about what attackers did.
fix: how to fix it in this code. Name the file and line, and show the smallest change that does it in one block of code, written the way the code around it is.
Write plainly and shortly. No greetings, no headings, no links, no praise, and nothing about yourself.${finding.level === "judge" ? "\nIt may be on purpose, so don't call it a mistake for sure." : ""}`,
    shape: '{"wrong": "...", "matters": "...", "fix": "..."}',
    about: JSON.stringify({ finding: finding.sentence, ...(place ? { place: `${place.file} line ${place.line}` } : {}), proof: draft.proof, now: { wrong: draft.wrong, matters: draft.matters, fix: draft.fix } }, null, 1),
    files: filesAbout(files, nouns, always, 80_000),
    answer: WORDS,
  });
  return got && clean(got);
}
