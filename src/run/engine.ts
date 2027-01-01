// A whole run: check it's safe, make accounts, run every pass, clean up.
import { collectActions } from "../actions/collect.js";
import { compareActions } from "../actions/types.js";
import { helpIn, listedAccounts, newRunId, prepareAccounts, removeHelperAccounts, runCommand, signInAll, type Session, type TestAccount } from "../auth/accounts.js";
import type { Credentials } from "../auth/signin.js";
import { WHOSE_NOT_SAID } from "../auth/whose.js";
import { CsrfError, prepareCsrf } from "../auth/csrf.js";
import { ensureTestDatabaseConfirmed, type ConfirmOptions } from "../config/confirm.js";
import type { LoadedConfig } from "../config/load.js";
import { assertLocalAddress } from "../config/safety.js";
import { cleansUp, type Config } from "../config/schema.js";
import { HttpClient, joinUrl } from "../http.js";
import { signIn } from "../auth/signin.js";
import { dropLeftJournal, Journal, readLeftJournal, setLeftJournalAside, type HelperItem, type JournalData } from "./journal.js";
import { removeItems, supabaseStatus } from "../helpers/supabase.js";
import { ANONYMOUS, endsOwnAccount, MainPass, RunStopped, type RecordRef, type StopFlag } from "./main-pass.js";
export { endsOwnAccount };
import { CheckedRun } from "./checks.js";
import { actionInScope, type Scope } from "../lock/scope.js";
import { supabaseChecks, type SupabaseCaller } from "../helpers/supabase-checks.js";
import { prepareSupabase, supabaseActions } from "../helpers/supabase-run.js";

export { ANONYMOUS, type RecordRef, type StopFlag };
import { signupPassword } from "./keys.js";
import type { Try, Unanswered } from "./results.js";
import { ME } from "../version.js";

export class RunError extends Error {}

/** --role or --action names something the app doesn't have. */
export class ScopeError extends RunError {}

export interface RunOptions {
  confirm?: ConfirmOptions;
  runId?: string;
  /** Progress lines, for the terminal. */
  log?: (line: string) => void;
  /** How long to wait for app.ready, in milliseconds. */
  readyTimeoutMs?: number;
  /** --role and --action: run part of the app. */
  scope?: Scope;
  /** For a run of only some roles: the tries the lock's CORS note is on, as "action\nrole\ntarget". */
  corsMarked?: string[];
  /** For replay: keep the start of each answer. */
  keepAnswers?: boolean;
}

export interface RunResult {
  version: 1;
  runId: string;
  startedAt: string;
  finishedAt: string;
  app: string;
  /** "anonymous" first, then the config's roles. */
  roles: string[];
  accounts: Array<{ label: string; role: string; tenant: 1 | 2; keyOf?: string; /** With keepAnswers: the id its records and paths name it by. */ userId?: string | number }>;
  actions: string[];
  records: RecordRef[];
  tries: Try[];
  /** For security rules: the answers to the requests that were asked for once more. */
  again?: number[];
  /** Actions not tried at all, and why. */
  skipped: Array<{ action: string; reason: string }>;
  /** Routes in the code that sentinly.yml doesn't have yet, tried or not. */
  fresh?: string[];
  /** Kinds of user the code names that nothing was tried as. */
  rolesNotTried?: string[];
  /** Actions tried, but not in every way, and why. */
  partly?: Array<{ action: string; reason: string }>;
  /** Nothing in the app says whose account a sign-in link opened. */
  whoseUnknown?: true;
  /** Parts of the project this kind of run doesn't test, in sentences. */
  notTested?: string[];
  /** The app stopped answering before the run was over, and at which request. What came after wasn't tried. */
  gone?: string;
  /** Requests it gave no answer to, while it did answer others. What those did, nobody can tell. */
  unanswered?: Unanswered[];
  /** With a lock file, once the app stopped: how many of its entries weren't tried again, and stay as they were. */
  kept?: number;
  /** What Firebase says is wrong in the rules, though it takes them. */
  warnings?: string[];
  /** Other services the throwaway copy tried to reach, and was kept from. */
  refused?: string[];
  /** Files and programs outside itself that the copy tried to use, and was kept from. */
  blocked?: string[];
  /** What the copy ran that Sentinly can't see inside. */
  unwatched?: string[];
  /** Things Sentinly made and couldn't remove. */
  leftovers: string[];
  reset: { before: boolean; after: boolean };
}

/** Wait until app.ready answers 2xx. */
async function waitReady(config: Config, http: HttpClient, timeoutMs: number): Promise<void> {
  if (!config.app.ready) return;
  const url = joinUrl(config.app.url, config.app.ready);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await http.request("GET", url, { timeoutMs: 2_000, starting: true });
      if (res.status >= 200 && res.status <= 299) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new RunError(`${url} didn't answer with 2xx within ${Math.round(timeoutMs / 1000)} seconds`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

const KIND_ORDER = { plain: 0, create: 1, record: 2, unmatched: 3 } as const;


/** Reset if set, otherwise delete what this run made. Returns what's left. */
async function finishCleanUp(loaded: LoadedConfig, pass: MainPass | undefined, journal: Journal | undefined, log: (line: string) => void): Promise<string[]> {
  // The whole copy is about to be deleted.
  if (loaded.copy) return [];
  if (loaded.config.reset && !loaded.copy) {
    log(`Resetting: ${loaded.config.reset}`);
    await runCommand(loaded.config.reset, loaded.dir);
    return [];
  }
  const left = pass ? await pass.cleanUp() : [];
  journal?.close();
  return left;
}

/** Delete what an interrupted earlier run noted, as each record's owner. Returns what couldn't be removed. */
async function cleanUpEarlierRun(loaded: LoadedConfig, http: HttpClient, left: JournalData, log: (line: string) => void): Promise<string[]> {
  const { config } = loaded;
  // A journal from another app is never acted on: set it aside and say so.
  if (left.app !== config.app.url) {
    const kept = setLeftJournalAside(loaded.dir, left.runId);
    log(`An unfinished run's journal is for ${left.app}, not ${config.app.url}. Nothing was deleted; it's kept as ${kept}`);
    return [`an unfinished run (${left.runId}) for another app, ${left.app}: its journal is kept as ${kept} and nothing was deleted`];
  }
  log(`Cleaning up after an earlier run that didn't finish (${left.runId}): ${left.records.length} records`);
  const listed = new Map(listedAccounts(config).map((a) => [a.label, a]));
  const loginFor = (owner: { label: string; email?: string }): Credentials | undefined => {
    if (config.accounts.method === "signup" || config.accounts.method === "helper") {
      return owner.email ? { email: owner.email, password: signupPassword(loaded.dir, left.runId, owner.email) } : undefined;
    }
    return listed.get(owner.label);
  };
  const out: string[] = [];
  const signedIn = new Map<string, Record<string, string> | undefined>();
  for (const rec of [...left.records].reverse()) {
    const what = `${rec.resource} ${rec.id} from run ${left.runId}`;
    if (!rec.deletePath || !rec.owner) {
      out.push(`${what} (${rec.owner ? "no delete action" : "made signed out"})`);
      continue;
    }
    if (!signedIn.has(rec.owner.label)) {
      const login = loginFor(rec.owner);
      signedIn.set(rec.owner.label, login ? await signIn(http, config.app.url, config.auth, login, helpIn(loaded)).catch(() => undefined) : undefined);
    }
    const headers = signedIn.get(rec.owner.label);
    const answer = headers ? await http.request("DELETE", joinUrl(config.app.url, rec.deletePath), { headers }).catch(() => undefined) : undefined;
    if (!answer || ((answer.status < 200 || answer.status > 299) && answer.status !== 404)) {
      out.push(`${what} (delete as ${rec.owner.label} answered ${answer?.status ?? (headers ? "nothing" : "no sign-in")})`);
    }
  }
  const made = [...(left.accounts ? [`${left.accounts} test accounts`] : []), ...(left.orgs ? [`${left.orgs} test organisations`] : [])];
  if (made.length) out.push(`${made.join(" and ")} from run ${left.runId} (set reset to remove them)`);
  // Files and rows the Supabase checks made, then accounts a helper made, the way they were made.
  if (left.helper?.length) {
    try {
      out.push(...(await removeItems(supabaseStatus(loaded.dir), left.helper)));
    } catch (err) {
      out.push(`what the Supabase checks of run ${left.runId} made (${(err as Error).message})`);
    }
  }
  out.push(...(await removeHelperAccounts(loaded, left.runId)));
  dropLeftJournal(loaded.dir);
  return out;
}

/** Run the main pass from start to finish. */
export async function runMainPass(loaded: LoadedConfig, http: HttpClient, options: RunOptions = {}): Promise<RunResult> {
  const { config } = loaded;
  const log = options.log ?? (() => {});
  const runId = options.runId ?? newRunId();
  const startedAt = new Date().toISOString();

  // 0. A typo in --role would try nothing and pass: stop first.
  const scope = options.scope ?? {};
  const knownRoles = [ANONYMOUS, ...config.roles, "broken_token"];
  const unknownRoles = (scope.roles ?? []).filter((r) => !knownRoles.includes(r));
  if (unknownRoles.length) {
    throw new ScopeError(`No role called ${unknownRoles.map((r) => `"${r}"`).join(", ")}. The roles are: ${knownRoles.join(", ")}`);
  }

  // 1. Local only, a test database, the app is up, and a clean start.
  assertLocalAddress(config.app.url);
  const supabase = prepareSupabase(loaded, http);
  // A config with start only ever runs on its own copy. Anything else is the developer's app.
  if (config.start && !loaded.copy) throw new RunError("This config starts its own copy of the app, and the copy isn't running");
  if (!loaded.copy) await ensureTestDatabaseConfirmed(loaded.dir, config.app.url, options.confirm ?? {});
  await waitReady(config, http, options.readyTimeoutMs ?? 30_000);
  if (config.reset && !loaded.copy) {
    log(`Resetting: ${config.reset}`);
    await runCommand(config.reset, loaded.dir);
    await waitReady(config, http, options.readyTimeoutMs ?? 30_000);
  }

  // 2. Actions.
  const found = await collectActions(loaded, http);
  const known = [...found.actions.map((a) => a.key), ...found.skipped.map((a) => a.key), ...(supabase ? supabaseActions(supabase) : [])];
  const unknownActions = (scope.actions ?? []).filter((a) => !known.some((k) => actionInScope({ actions: [a] }, k)));
  if (unknownActions.length) {
    throw new ScopeError(`No action found matching ${unknownActions.map((a) => `"${a}"`).join(", ")}. ${ME} doctor lists the actions it finds`);
  }
  const map = { ...found, actions: found.actions.filter((a) => actionInScope(scope, a.key)) };
  log(`${map.actions.length} actions to try, ${map.skipped.length} skipped`);

  // Without reset, finish what an interrupted earlier run left, then note
  // everything this run makes as it goes.
  const earlier: string[] = [];
  let journal: Journal | undefined;
  if (!cleansUp(config)) {
    const left = readLeftJournal(loaded.dir);
    if (left && "unreadable" in left) earlier.push(`an unfinished run's journal that couldn't be read: it's kept as ${left.unreadable}, and nothing it lists was removed`);
    else if (left) earlier.push(...(await cleanUpEarlierRun(loaded, http, left, log)));
    journal = new Journal(loaded.dir, { runId, startedAt, app: config.app.url, orgs: 0, records: [] });
  }

  const stop: StopFlag = { requested: false };
  const onSignal = () => {
    if (stop.requested) process.exit(130);
    stop.requested = true;
    log("Stopping: cleaning up what this run made. Press Ctrl+C again to quit at once.");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let pass: MainPass | undefined;
  let accounts: TestAccount[] = [];
  let sessions: Session[] = [];
  const madeByRun = () => {
    if (loaded.copy) return [];
    const made = config.accounts.method === "signup" ? accounts.filter((a) => !a.keyOf).length : 0;
    const orgs = config.accounts.method === "signup" && config.tenants?.create ? 2 : 0;
    const parts = [...(made ? [`${made} test accounts`] : []), ...(orgs ? [`${orgs} test organisations`] : [])];
    return parts.length ? [`${parts.join(" and ")} (set reset to remove them)`] : [];
  };
  let leftovers: string[] = [];
  try {
    // 3. Accounts. Behind a CSRF guard, each signup and login fetches a token of its own.
    accounts = await prepareAccounts(loaded, http, runId);
    if (journal && config.accounts.method === "signup") {
      journal.setMade(accounts.filter((a) => !a.keyOf).length, config.tenants?.create ? 2 : 0);
    }
    if (stop.requested) throw new RunStopped();
    const signedIn = await signInAll(loaded, http, accounts);
    sessions = signedIn.sessions;
    if (signedIn.failures.length) {
      throw new RunError(
        `These accounts couldn't sign in: ${signedIn.failures.map((f) => `${f.account.label}: ${f.reason}`).join("; ")}. Run ${ME} doctor`,
      );
    }
    log(`${sessions.length} accounts signed in${sessions.some((s) => s.unknown) ? `. ${WHOSE_NOT_SAID}` : ""}`);
    // Signed out's own CSRF token, only now: no signup or login can sign its session in.
    try {
      await prepareCsrf(http, config.app.url, config.auth);
    } catch (err) {
      if (err instanceof CsrfError) throw new RunError(err.message);
      throw err;
    }

    // 4. Records, then every action.
    const run = new CheckedRun(loaded, http, runId, sessions, found.actions, log, stop, journal);
    if (scope.roles?.length) {
      run.onlyRoles = new Set(scope.roles);
      run.corsMarked = new Set(options.corsMarked ?? []);
    }
    if (scope.actions?.length) run.onlyActions = new Set(map.actions.map((a) => a.key));
    run.keepAnswers = Boolean(options.keepAnswers);
    pass = run;
    await pass.createAll();
    await pass.learnProfiles();
    if (options.keepAnswers && !options.scope) await pass.readOwn();

    const ordered = [...map.actions].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || compareActions(a, b));
    const lastOfAll: typeof ordered = [];
    for (const action of ordered) {
      if (action.needsBody) {
        pass.skipped.push({ action: action.key, reason: `no body for this edit (see ${ME} doctor)` });
        continue;
      }
      // Without reset, a write that isn't aimed at a record Sentinly made can't be undone.
      if (!cleansUp(config) && action.kind === "plain" && action.method !== "GET") {
        pass.skipped.push({ action: action.key, reason: "a write Sentinly can't undo without reset: set reset to have it tried" });
        continue;
      }
      if (action.kind === "plain" && endsOwnAccount(action.method, action.path)) lastOfAll.push(action);
      else if (action.kind === "plain") await pass.tryPlainAction(action);
      else if (action.kind === "create") await pass.tryCreateAction(action);
      else if (action.kind === "record") await pass.tryRecordAction(action);
      else await pass.tryUnmatchedAction(action);
    }
    await run.trySeen();
    log(`main pass: ${run.tries.length} tries`);

    // 5. The extra passes. Extra fields go last: they may change the test accounts themselves.
    await run.variantsPass();
    log(`variants: ${run.tries.length} tries in all`);
    await run.brokenTokenPass();
    log(`broken tokens: ${run.tries.length} tries in all`);
    await run.paramSwapPass();
    await run.fileLinkPass();
    log(`parameter swaps and file links: ${run.tries.length} tries in all`);

    // 6. Answer checks that need a request of their own, then the repeat of every
    //    likely hole, before extra fields can change the test accounts themselves.
    await run.corsCheck();
    await run.nothingShownCheck();
    await run.existsCheck();
    await run.countsCheck();
    run.guessableCheck();
    await run.repeatPass();
    // Extra fields go last; each one that sticks on a record is repeated on the spot.
    await run.extraFieldsPass();
    if (options.keepAnswers && !options.scope) await run.ownEditsCheck();
    // Supabase: row-level security, storage and edge functions, which only the helper can reach.
    if (supabase) {
      const asCaller = (c: Session | undefined): SupabaseCaller =>
        c ? { label: c.label, role: c.role, userId: String(c.userId), token: (c.headers.Authorization ?? "").replace(/^Bearer /, ""), index: c.index } : { label: "signed out", role: ANONYMOUS };
      const checks = await supabaseChecks({
        ...supabase,
        callers: run.callers().filter((c) => !c?.keyOf).map(asCaller),
        owners: sessions.filter((s) => !s.keyOf).map(asCaller),
        runId,
        ...(config.can_access_others ? { mayCross: config.can_access_others } : {}),
        ...(journal ? { track: { add: (i: HelperItem) => journal!.addHelper(i), remove: (i: HelperItem) => journal!.removeHelper(i) } } : {}),
        ...(scope.actions?.length ? { onlyActions: new Set(supabaseActions(supabase).filter((a) => actionInScope(scope, a))) } : {}),
        log,
      });
      run.tries.push(...checks);
    }
    // Last of all: actions that delete the caller's own account. Nothing after them signs in.
    for (const action of lastOfAll) {
      const before = run.tries.length;
      await pass.tryPlainAction(action);
      await run.repeatClosing(run.tries.slice(before));
      pass.partly.push({ action: action.key, reason: "tried last, since it closes the account it's sent as: no variants, broken tokens or extra fields, and only signed out's results were repeated" });
    }
    if (lastOfAll.length) log(`tried last, since they close the account: ${lastOfAll.map((a) => a.key).join(", ")}`);
    log(`${run.tries.length} tries`);
  } catch (err) {
    if (!(err instanceof RunStopped)) {
      await finishCleanUp(loaded, pass, journal, log).catch(() => []);
      if (!cleansUp(config)) await removeHelperAccounts(loaded, runId).catch(() => []);
      throw err;
    }
    const left = await finishCleanUp(loaded, pass, journal, log);
    const all = [...left, ...madeByRun(), ...(cleansUp(config) ? [] : await removeHelperAccounts(loaded, runId))];
    throw new RunError(`Stopped before the end. ${all.length ? `Still in the app: ${all.join("; ")}` : "Everything this run made was removed."}`);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  // 7. Clean up.
  leftovers = [...earlier, ...(await finishCleanUp(loaded, pass, journal, log))];
  if (!cleansUp(config)) leftovers.push(...madeByRun(), ...(await removeHelperAccounts(loaded, runId)));

  const roleRank = new Map([ANONYMOUS, ...config.roles].map((r, i) => [r, i]));
  const tries = [...pass.tries].sort((a, b) => {
    const [ma, pa] = [a.action.slice(0, a.action.indexOf(" ")), a.action.slice(a.action.indexOf(" ") + 1)];
    const [mb, pb] = [b.action.slice(0, b.action.indexOf(" ")), b.action.slice(b.action.indexOf(" ") + 1)];
    return (
      compareActions({ method: ma, path: pa }, { method: mb, path: pb }) ||
      roleRank.get(a.role)! - roleRank.get(b.role)! ||
      (a.target < b.target ? -1 : a.target > b.target ? 1 : 0) ||
      (a.request.path < b.request.path ? -1 : a.request.path > b.request.path ? 1 : 0)
    );
  });

  return {
    version: 1,
    runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    app: loaded.copy ? (loaded.urlInFile ?? config.app.url) : config.app.url,
    roles: [ANONYMOUS, ...config.roles],
    accounts: sessions.map((s) => ({ label: s.label, role: s.role, tenant: s.tenant, ...(s.keyOf ? { keyOf: s.keyOf } : {}), ...(options.keepAnswers && s.userId !== undefined ? { userId: s.userId } : {}) })),
    actions: map.actions.map((a) => a.key),
    records: pass.records,
    tries,
    skipped: [...map.skipped.map((s) => ({ action: s.key, reason: s.reason })), ...pass.skipped].sort((a, b) =>
      a.action < b.action ? -1 : a.action > b.action ? 1 : 0,
    ),
    ...(pass.gone ? { gone: pass.gone } : {}),
    ...(sessions.some((s) => s.unknown) ? { whoseUnknown: true as const } : {}),
    ...(((all) => (all.length ? { unanswered: all } : {}))(pass.withoutAnswer())),
    ...(pass.partly.length ? { partly: [...pass.partly] } : {}),
    ...(((fresh) => (fresh.length ? { fresh } : {}))(found.fresh.filter((a) => actionInScope(scope, a)))),
    ...(config.roles_not_tried.length ? { rolesNotTried: config.roles_not_tried } : {}),
    leftovers,
    reset: { before: cleansUp(config), after: cleansUp(config) },
  };
}
