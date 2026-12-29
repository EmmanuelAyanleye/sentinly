// AI in setting up, only where Sentinly's own guesses aren't sure: a word of advice beside a question the
// developer gets anyway, and how an app may start when Sentinly couldn't tell. The developer answers the
// question, and starting the app shows whether that's how.
import { z } from "zod";
import { plain } from "../said.js";
import type { Ai } from "./ask.js";
import { fitting, type Shared } from "./share.js";

/** Files that say something about these words, most first, after the ones that always matter. */
export function filesAbout(files: Map<string, string>, words: string[], always: RegExp, most?: number): Shared[] {
  const own = words.filter((w) => w.length > 1).map((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi"));
  const about = [...files]
    .filter(([file]) => !/(^|\/)(tests?|__tests__|e2e|examples?|migrations)\/|\.(test|spec|stories)\.|\.d\.ts$/.test(file))
    .map(([file, text]) => ({ file, text, first: always.test(file), hits: own.reduce((n, re) => n + Math.min(text.match(re)?.length ?? 0, 20), 0) }))
    .filter((f) => f.first || f.hits)
    .sort((a, b) => Number(b.first) - Number(a.first) || b.hits - a.hits || a.text.length - b.text.length);
  return fitting(about.map((f) => [f.file, f.text]), most);
}

/** One line, of a length somebody reads. */
export const line = (text: string, most = 240): string => {
  const t = plain(text).replace(/\s+/g, " ").trim();
  return t.length > most ? `${t.slice(0, most - 3).trimEnd()}...` : t;
};

const ADVICE = z.object({ answer: z.enum(["yes", "no", "unsure"]), why: z.string().min(1) });

/** What an AI makes of a question from the test, as a line above it. The developer still answers. */
export async function adviceOn(ai: Ai, question: string, files: Map<string, string>): Promise<string | undefined> {
  const route = /\(([A-Z]+) (\/[^)]*)\)/.exec(question);
  const words = route ? route[2]!.split("/").filter((p) => p && !p.startsWith("{") && !/^(api|v\d+)$/.test(p)) : [/\bIs an? ([\w-]+)/.exec(question)?.[1] ?? ""];
  const got = await ai.ask({
    to: "help with a question about this app",
    task: "Sentinly is about to ask the developer the question below. What do the app's files say about it? Answer yes or no only when they show it, else unsure. In why, say in one short sentence which file shows it and how. Something being possible doesn't make it on purpose.",
    shape: '{"answer": "yes", "why": "README.md calls this a public board"}',
    about: question.trim(),
    files: filesAbout(files, words, /(^|\/)(readme\.md|firestore\.rules)$/i, 60_000),
    answer: ADVICE,
  });
  if (!got) return undefined;
  return got.answer === "unsure" ? `  ${plain(ai.settings.name)} isn't sure either: ${line(got.why)}` : `  ${plain(ai.settings.name)} thinks ${got.answer}: ${line(got.why)} Check that before you answer.`;
}

export interface How {
  start?: string;
  folder?: string;
}
/** One program with plain arguments. Sentinly still decides whether it can run it. */
const COMMAND = /^[\w@][\w@./:-]*( [\w@./:=-]+){0,12}$/;
const FOLDER = /^(\.|(?!\.\.?(\/|$))[\w@.-]+(\/(?!\.\.?(\/|$))[\w@.-]+){0,6})$/;
const HOW = z.object({ start: z.string().regex(COMMAND).nullish(), folder: z.string().regex(FOLDER).nullish() });

/** How the app may start, for one more go. */
export async function howToStart(ai: Ai, why: string, files: Map<string, string>): Promise<How | undefined> {
  const got = await ai.ask({
    to: "find out how this app starts",
    task: "Sentinly tried to start this app's API and couldn't. Which command starts its server, and in which folder of the repo? It has to run the server itself with Node.js, like node server.js or npm start. No environment settings in front, nothing for the shell, no Docker, and no server for web pages only. Leave out what the files don't show.",
    shape: '{"start": "node src/server.js", "folder": "backend"}',
    about: why,
    files: filesAbout(files, ["listen", "createServer"], /(^|\/)(package\.json|readme\.md)$/i, 80_000),
    answer: HOW,
  });
  const how: How = { ...(got?.start ? { start: got.start } : {}), ...(got?.folder ? { folder: got.folder } : {}) };
  return how.start || how.folder ? how : undefined;
}
