// A whole run on a project's Firestore rules: read them, start the emulator, try everything, stop it.
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { newRunId } from "../auth/accounts.js";
import type { LoadedConfig } from "../config/load.js";
import { findApi } from "../copy/project.js";
import type { Scope } from "../lock/scope.js";
import type { RunResult } from "../run/engine.js";
import type { Sent } from "../run/results.js";
import { codeIn, readCode } from "./code.js";
import { EmulatorError, findTools, startEmulator } from "./emulator.js";
import { modelOf, type Model } from "./model.js";
import { findFirebase, NoRulesError } from "./project.js";
import { readRules, RulesError, type Rules } from "./rules.js";
import { actionsOf, RulesRun } from "./run.js";
import { ME } from "../version.js";

/** Read a project's rules, with everything worked out from them. The errors say which line. */
export function readProject(dir: string, rulesPath: string): { rules: Rules; model: Model } {
  const path = join(dir, rulesPath);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new NoRulesError(`There's no ${rulesPath} here. firebase.rules in sentinly.yml says where your Firestore rules are.`);
  const files = codeIn(dir);
  try {
    const rules = readRules(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    return { rules, model: modelOf(rules, readCode(files), files) };
  } catch (err) {
    if (err instanceof RulesError) throw new EmulatorError(`Sentinly can't read ${rulesPath}: line ${err.line}: ${err.message}. Nothing was started or changed.`);
    // Out of room: one condition so long that following it takes more than there is.
    if (err instanceof RangeError) throw new EmulatorError(`Sentinly can't read ${rulesPath}: a condition in it is too long or too deeply nested to follow. Splitting it into functions helps. Nothing was started or changed.`);
    throw err;
  }
}

/** What a run on the rules leaves out, in sentences. */
export function leftOut(dir: string, rulesPath: string, model: Model, roles: string[]): string[] {
  const out: string[] = [];
  const project = (() => {
    try {
      return findFirebase(dir);
    } catch {
      return undefined;
    }
  })();
  const { uses = [], others = [] } = project ?? {};
  if (uses.length) out.push(`${uses.join(" and ")}: your project uses ${uses.length === 1 ? "it" : "them"}, and only Firestore's rules are tested so far`);
  const more = [...others, ...(project && project.rules !== rulesPath ? [project.rules] : [])].filter((r) => r !== rulesPath);
  if (more.length) out.push(`${more.join(" and ")}: Sentinly tests one set of rules at a time, and this time it was ${basename(rulesPath)}`);
  const api = findApi(dir);
  if (api) out.push(`Your API${api.folder === "." ? "" : ` in ${api.folder}/`}, which goes by its own checks and not by these rules. ${api.folder === "." ? `To test that instead, remove sentinly.yml and run: ${ME} --folder .` : `To test that too, run ${ME} inside ${api.folder}/`}`);
  if (model.innerRoles.length) out.push(`Roles inside one record or team, in ${model.innerRoles.slice(0, 3).join(", ")}${model.innerRoles.length > 3 ? " and others" : ""}: whether somebody with a small role there, like a viewer, can give themselves a bigger one. Check who may write where those roles are kept`);
  const names = [...model.kinds.map((k) => k.name), ...model.moreKinds];
  const missing = names.filter((n) => !roles.includes(n));
  if (missing.length) out.push(`Everything as ${missing.join(" or ")}: your rules name ${missing.length === 1 ? "this kind" : "these kinds"} of user. To try ${missing.length === 1 ? "it" : "them"}, add ${missing.length === 1 ? "it" : "them"} to roles in sentinly.yml`);
  const gone = roles.filter((r) => !names.includes(r));
  if (gone.length) out.push(`What only ${gone.join(" or ")} may do: your rules don't name ${gone.length === 1 ? "this kind" : "these kinds"} of user, so ${gone.length === 1 ? "it was" : "they were"} tried as anybody who's signed in`);
  return out;
}

export async function runFirebase(loaded: LoadedConfig, options: { scope?: Scope; keepAnswers?: boolean; again?: Sent[]; log?: (line: string) => void }): Promise<RunResult> {
  const { config, dir } = loaded;
  const log = options.log ?? (() => {});
  const file = config.firebase!.rules;
  const { rules, model } = readProject(dir, file);
  const tools = await findTools(dir);
  const startedAt = new Date().toISOString();
  log("Starting Firebase's Firestore emulator on this computer, with a copy of your rules");
  const emulator = await startEmulator(rules.text, tools, log);
  try {
    const warnings = await emulator.useRules(rules.text);
    if (options.keepAnswers) emulator.watch();
    const run = new RulesRun({ rulesText: rules.text, file, model, roles: config.roles, staff: config.can_access_others ?? [], emulator, scope: options.scope ?? {}, log, keepAnswers: Boolean(options.keepAnswers) });
    const { tries, people, partly, halves, about, wild, locked } = await run.run();
    loaded.firestore = { about, wild, locked };
    // Last: each of these empties the database first.
    const again: number[] = [];
    for (const sent of options.again ?? []) again.push(await emulator.repeat(sent));
    const actions = model.collections.flatMap((c) => actionsOf(c).map((a) => a.action));
    return {
      version: 1,
      runId: newRunId(),
      startedAt,
      finishedAt: new Date().toISOString(),
      app: file,
      roles: ["anonymous", ...config.roles],
      accounts: people.map((p) => ({ label: p.label, role: p.role, tenant: 1 as const })),
      actions,
      records: [],
      ...(again.length ? { again } : {}),
      tries,
      skipped: [],
      ...(partly.length ? { partly } : {}),
      notTested: [...leftOut(dir, file, model, config.roles), ...halves],
      ...(warnings.length ? { warnings } : {}),
      leftovers: [],
      reset: { before: false, after: false },
    };
  } finally {
    await emulator.stop();
  }
}
