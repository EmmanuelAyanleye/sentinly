// The questions `sentinly init` asks at a terminal, and what it prints after.
import { createInterface } from "node:readline/promises";
import { detect, InitError, runInit, type Answers, type InitOutcome } from "./init.js";

export { runInit, type Answers };

export class InitCancelled extends Error {}

const list = (v: string) => v.split(",").map((x) => x.trim()).filter(Boolean);

/** Ask what init can't work out. Each question shows its guess; Enter keeps it. */
export async function askInit(dir: string, given: Answers): Promise<Answers> {
  const d = detect(dir);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Ctrl+C ends the question that's waiting, and askInit rejects with InitCancelled for the caller to report.
  const stop = new AbortController();
  rl.on("SIGINT", () => stop.abort());
  const ask = async (question: string, guess: string) => {
    let answer: string;
    try {
      answer = (await rl.question(`${question}${guess ? ` [${guess}]` : ""} `, { signal: stop.signal })).trim();
    } catch (err) {
      if (stop.signal.aborted) throw new InitCancelled("Cancelled. Nothing was written.");
      throw err;
    }
    return answer || guess;
  };
  try {
    console.log(`Looks like ${d.framework === "unknown" ? "an app Sentinly has no helper for" : d.framework}. ${d.routes.length ? `Read ${d.routes.length} routes from the source.` : d.openapi ? `It will read ${d.openapi}.` : ""}`);
    const url = given.url ?? (await ask("Where does the app run on this machine?", d.url));
    const roles = given.roles ?? list(await ask("What kinds of user are there (roles), comma separated?", d.roles.join(", ") || "customer, admin"));
    const canAccessOthers =
      given.canAccessOthers ??
      list(await ask("Which of these may act on other people's records (like staff or admins)? Empty for none.", roles.slice(1).join(", ")));
    const tenants = given.tenants ?? /^y/i.test(await ask("Does every user belong to an organisation or team? (y/n)", "n"));
    const plans = given.plans ?? list(await ask("Any roles that are really plans or feature flags, like pro_customer? Empty for none.", ""));
    const keys = given.keys ?? list(await ask("Any roles that sign in with an API key, like readonly_key? Empty for none.", ""));
    return { url, roles, canAccessOthers, tenants, plans, keys };
  } finally {
    rl.close();
  }
}

export function formatInit(o: InitOutcome): string {
  const lines = [
    o.helper ? `Wrote ${o.path} and the sentinly/ folder with the ${o.helper === "fastapi" ? "FastAPI" : o.helper === "django" ? "Django" : o.helper === "supabase" ? "Supabase" : o.helper} helper: nothing to fill in.` : `Wrote ${o.path} and the sentinly/ folder.`,
    ...(o.helperSkipped ? [`The ${o.framework} helper couldn't set it up (${o.helperSkipped}), so this is the general setup.`] : []),
    `Guessed: ${o.framework === "unknown" ? "no known framework" : o.framework}, ${o.guessed.routes} routes, ${o.guessed.resources} record types, roles ${o.guessed.roles.join(", ") || "(none found)"}.`,
  ];
  if (o.blanks.length) {
    lines.push("", `Fill in these ${o.blanks.length} blanks:`, ...o.blanks.map((b) => `  ${b}`));
  }
  lines.push("", "Then check the guesses and run: sentinly doctor");
  return lines.join("\n");
}

export { InitError };
