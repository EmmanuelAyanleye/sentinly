// What to write in the rules instead, in the rules' own language and with the project's own names.
import { looksTouched } from "./code.js";
import { withoutSecrets } from "./hidden.js";
import { INSTEAD, saidOps, sayLines, type Conditions } from "./instead.js";
import { sayPath, type Allow, type Op } from "./rules.js";
import { waysOf } from "./solve.js";
import type { Locked } from "./stricter.js";
import { aboutCaller, envOf, singular, tiesAt, type Collection, type Kind, type Model, type OwnerField, type Part, type Through, type Tie } from "./model.js";

export type Hole = { op: Op } | { op: Op; owner: string } | { op: Op; raise: string; doc: string; field?: string } | { op: Op; take: string[] } | { op: Op; join: string } | { op: Op; move: string } | { op: Op; drop: string[] } | { op: Op; extra: { create: string[]; update: string[] }; too?: true } | { op: Op; set: string[] } | { op: Op; need: string[] };

const article = (word: string) => (/^[aeiou]/i.test(word) && !/^(us|uni|eu|one)/i.test(word) ? "an" : "a");
const at = (base: string, path: string[]) => path.reduce((s, p) => (/^[A-Za-z_]\w*$/.test(p) ? `${s}.${p}` : `${s}['${p}']`), base);

type Direct = Exclude<Part, Through>;
/** The caller's side of it: request.auth.uid, or where their organisation is written down. */
const sayPart = (p: Direct): string =>
  p.in === "uid" ? "request.auth.uid" : p.in === "email" ? "request.auth.token.email" : p.in === "token" ? at("request.auth.token", p.path) : at(`get(/databases/$(database)/documents/${p.doc.replaceAll("{uid}", "$(request.auth.uid)").replaceAll("{email}", "$(request.auth.token.email)")}).data`, p.path);
const same = (p: Direct, what: string): string => ("list" in p && p.list ? `${what} in ${sayPart(p)}` : p.in === "uid" || p.in === "email" ? `${what} == ${sayPart(p)}` : `${sayPart(p)} == ${what}`);

/** Looking the caller up in the record this id leads to: being among a team's members, or in its list of them. */
function lookedUp({ doc, field }: Through, id: string, data: string): string {
  const path = `/databases/$(database)/documents/${doc.replace(/\{([\w.$]+)\}/g, (_, n: string) => `$(${n === "id" ? id : n === "uid" ? "request.auth.uid" : n === "email" ? "request.auth.token.email" : n.startsWith("data.") ? at(data, n.slice(5).split(".")) : n})`)}`;
  return field ? compared(field, `get(${path}).data`) : `exists(${path})`;
}

const compared = (o: Pick<OwnerField, "path" | "how" | "of">, data: string): string => {
  if (o.of.in === "record") return lookedUp(o.of, at(data, o.path), data);
  const me = sayPart(o.of);
  if (o.how === "list") return `${me} in ${at(data, o.path)}`;
  if (o.how === "map") return `${me} in ${at(data, o.path)}.keys()`;
  return same(o.of, at(data, o.path));
};

/** Is this about which team somebody is in, and not about who they are? */
const byTeam = (o: OwnerField): boolean => "path" in o.of || (o.of.in === "record" && o.of.field?.how !== "is");
const named = (o: OwnerField): string => o.path.join(".");
/** Fields that lead to who may get in, without being anybody's own. */
const teamTies = (c: Collection): Tie[] => c.ties.filter((t) => t.field && !c.owners.some((o) => named(o) === t.by));

/**
 * A record can name a person and a team. Whose it is, is what the rules ask of the ones that are there already,
 * and of those that are read first of all. What's only asked of what's sent may just say who sent it.
 */
function isTeams(c: Collection, person: string, teams: string[]): boolean {
  if (!teams.length) return false;
  const read = c.ties.filter((t) => t.allow.ops.some((o) => o === "get" || o === "list"));
  for (const ties of [read, c.ties.filter((t) => t.old)]) {
    if (ties.some((t) => teams.includes(t.by))) return true;
    if (ties.some((t) => t.by === person)) return false;
  }
  return looksTouched(person);
}

/** A field everybody who changes the record has to put their own name in, like updatedBy: it says who sent it, not whose it is. */
export function namesSender(c: Collection, field: string): boolean {
  if (!c.owners.some((o) => named(o) === field && !byTeam(o))) return false;
  if (!c.ties.some((t) => t.by === field && !t.old && t.allow.ops.includes("update"))) return false;
  const teams = [...new Set([...c.owners.filter(byTeam).map(named), ...teamTies(c).map((t) => t.by)])];
  return teams.length ? isTeams(c, field, teams) : looksTouched(field);
}

/** Whose it is first of all. In a team that's the whole team, and not only whoever made it there. */
const mainOwner = (c: Collection): OwnerField | undefined => {
  const [first, team] = [c.owners[0], c.owners.find(byTeam)];
  return c.owners.find((o) => o.of.in === "record" && byTeam(o)) ?? (first && team && isTeams(c, named(first), [named(team)]) ? team : first);
};

/** The condition that's true only for a record's owner. Undefined when records of this kind belong to nobody. */
export function ownerTest(c: Collection, { collections: all, doors }: Pick<Model, "collections" | "doors">, creating: boolean): string | undefined {
  const names = [...c.shown.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
  const mine = c.byUser.map(Boolean).lastIndexOf(true);
  const main = mainOwner(c);
  if (main && mine !== c.names.length - 1) {
    if (!creating) return compared(main, "resource.data");
    // A new one has to be in a team of theirs, and in their own name.
    const all = byTeam(main) ? [main, ...c.owners.filter((o) => o !== main && o.how === "is" && o.of.in === "uid")] : [main];
    return all.map((o) => compared(o, "request.resource.data")).join(" && ");
  }
  const by = c.byUser[mine];
  if (by) return by.in === "uid" ? `request.auth.uid == ${names[mine]}` : by.in === "record" ? lookedUp(by, names[mine]!, "resource.data") : same(by, names[mine]!);
  // Through a list of who's in it.
  const door = doors.find((d) => `${c.key}/`.startsWith(`${d.slice(0, d.lastIndexOf("/{}/"))}/`) && !(creating && d.split("/{}/").length === c.names.length + 1));
  if (door) {
    const parts = door.split("/{}/");
    return `exists(/databases/$(database)/documents/${parts.map((n, i) => (i < parts.length - 1 ? `${n}/$(${names[i]})` : `${n}/$(request.auth.uid)`)).join("/")})`;
  }
  // Through the record it's under.
  for (let i = c.names.length - 1; i > 0; i--) {
    const parent = all.find((x) => x.key === c.names.slice(0, i).join("/{}/"));
    if (!parent?.owners.length) continue;
    const path = parent.names.map((n, j) => `${n}/$(${names[j]})`).join("/");
    return compared(mainOwner(parent)!, `get(/databases/$(database)/documents/${path}).data`);
  }
  return undefined;
}

/** What comes after "if", ready to have something added to it. */
const conditionOf = (allow: Allow): string => allow.text.replace(/^allow[^:]*:?\s*(if\s+)?/, "").trim();
const both = (a: string, b: string): string => {
  const kept = (s: string) => (/\|\||\?/.test(s) ? `(${s})` : s);
  // What's asked already needn't be asked twice.
  const more = /\|\||\?/.test(a + b) ? b : b.split(" && ").filter((x) => !a.split(" && ").includes(x)).join(" && ");
  return a && a !== "true" ? (more ? `${kept(a)} && ${kept(more)}` : a) : b;
};

/** The whole line again, with these operations asking for something else. Undefined takes them out of it. */
function instead(allow: Allow, ops: Op[], condition: string | undefined): string {
  const all: Conditions = {};
  for (const op of allow.ops) {
    const now = ops.includes(op) ? condition : conditionOf(allow) || "true";
    if (now !== undefined) all[op] = now;
  }
  return `${INSTEAD}${sayLines(all)}`;
}

/** The same rule with more asked for some of its operations. The others go in a line of their own: what's sent isn't there when deleting. */
function asking(allow: Allow, more: Partial<Record<Op, string>>): string {
  const rest = allow.ops.filter((o) => !more[o]);
  const [now, had] = [conditionOf(allow), allow.ops.filter((o) => more[o])];
  return `${INSTEAD}${[...(rest.length ? [`allow ${saidOps(rest)}: if ${now || "true"};`] : []), ...had.map((o) => `allow ${o}: if ${both(now, more[o]!)};`)].join(" ")}`;
}
const unchanged = (field: string): string => `${at("request.resource.data", field.split("."))} == ${at("resource.data", field.split("."))}`;
/** The same, for a field that may not be there at all: comparing a missing one fails the whole rule. */
const untouched = (field: string): string => `!request.resource.data.diff(resource.data).affectedKeys().hasAny(['${field.split(".")[0]}'])`;
const unsaid = (field: string): string => `!('${field.split(".")[0]}' in request.resource.data)`;

/** How the rules ask for staff, when they do so in few enough words to repeat. */
export function staffTest(kinds: Kind[], staff: string[]): string | undefined {
  return kinds.find((k) => staff.includes(k.name) && k.test && k.test.length <= 60)?.test;
}

/** What a new user may write there: nothing, or what makes them an ordinary user, as many apps do when somebody signs up. */
function plainly(field: string, doc: string, raise: string, kinds: Kind[]): string {
  const fact = (k: Kind | undefined) => k?.facts.find((f) => f.in === "doc" && f.doc === doc && f.path.join(".") === field)?.value;
  const [base, raised] = [fact(kinds[0]), fact(kinds.find((k) => k.name.replace(/_/g, " ") === raise))];
  const plain = typeof base === "string" ? `'${base}'` : typeof raised === "boolean" ? String(!raised) : undefined;
  return plain === undefined || field.includes(".") ? unsaid(field) : `request.resource.data.get('${field}', ${plain}) == ${plain}`;
}

/** "line 8 is stricter about /settings/stripe" */
export const sayStricter = ({ by }: Locked): string => `line ${by.line} is stricter about ${sayPath(by.path)}`;

/** What to do about a rule that opens what another one closes. */
function unlocking({ by, ids, name }: Locked, allow: Allow, rest: () => string): string {
  const said = sayStricter({ by, ids });
  const why = `${said.replace(/^l/, "L")}, but Firestore lets people in when any rule does, so this one opens it all the same.`;
  // What the stricter one says nothing about stays as it is.
  const closed = allow.ops.filter((o) => by.ops.includes(o) || (o === "list" && by.ops.includes("get")));
  if (ids.length && name) {
    const kept = both(conditionOf(allow), ids.length === 1 ? `${name} != '${ids[0]}'` : `!(${name} in [${ids.map((id) => `'${id}'`).join(", ")}])`);
    return `${why} Leave ${ids.length === 1 ? "that document" : "those documents"} out of it. ${instead(allow, closed, kept)}${closed.includes("list") ? " Nobody can list the whole collection by this rule then, as a list would have them in it." : ""}`;
  }
  if (sayPath(by.path) === sayPath(allow.path)) return closed.length < allow.ops.length ? `${why} If the stricter one is what you meant, take its part out of this one. ${instead(allow, closed, undefined)}` : `${why} Take this one out if the stricter one is what you meant.`;
  return `${why} ${rest()}`;
}

/** What another rule asks about the record and the caller, for the record as it is, or as it's sent. Only when it can be said again here. */
function askedAgain(tie: Tie, allow: Allow, creating: boolean): string | undefined {
  const { ask } = tie;
  if (!ask || tie.allow.scope !== allow.scope || sayPath(tie.allow.path) !== sayPath(allow.path)) return undefined;
  const [sent, there] = [/\brequest\.resource\b/.test(ask), /(?<![.\w/])resource\b/.test(ask)];
  // It has to be there to be read, unless it's a name in the path.
  if (sent && there) return undefined;
  if (!sent && !there) return tie.field || !allow.path.some((s) => "name" in s && s.name === tie.by) || !new RegExp(`\\b${tie.by}\\b`).test(ask) ? undefined : ask;
  return creating ? ask.replace(/(?<![.\w/])resource\b/g, "request.resource") : ask.replace(/\brequest\.resource\b/g, "resource");
}

/** Records that aren't nobody's, though it takes a person to say whose: go by what the other rules ask. */
function tiedFix(ties: Tie[], allow: Allow, checks: boolean): string {
  const others = ties.filter((t) => t.allow !== allow);
  const best = (list: Tie[]) => list.find((t) => askedAgain(t, allow, false)) ?? list[0];
  const tie = best(others) ?? best(ties)!;
  const all: Conditions = {};
  for (const op of allow.ops) {
    const asked = askedAgain(tie, allow, op === "create");
    const kept = asked && op === "update" && tie.field ? `${asked} && ${unchanged(tie.field.join("."))}` : asked;
    all[op] = !kept ? "false" : checks && tie.allow !== allow ? both(conditionOf(allow), kept) : kept;
  }
  if (tie.allow === allow) return `${tie.ask ? `Some part of this rule lets in more people than its ${tie.by} does. If that isn't meant, take that part out.` : `This rule goes by ${tie.by}, and still lets in everybody who passes the rest of it. If these aren't for everyone, say who they're for.`} ${INSTEAD}${sayLines(all)}`;
  const same = askedAgain(tie, allow, false) ? "ask the same here" : "ask the same here, or do it only from your own server";
  return `Line ${tie.allow.line} goes by ${tie.by} to tell who may get in, and this one doesn't. If these aren't for everyone, ${same}. ${INSTEAD}${sayLines(all)}`;
}

/**
 * What an update has to ask about the record as it is. In a team that's the team: whoever changed it last, or
 * even made it, often has to be in what's sent, and going by them would keep the rest of the team out.
 */
function takenFix(take: string[], allow: Allow, c: Collection, what: string): string {
  const said = (o: OwnerField) => `The rule looks at who the ${what} will belong to, and not at who it belongs to now. ${asking(allow, { update: compared(o, "resource.data") })}`;
  const person = c.owners.find((o) => !byTeam(o) && take.includes(named(o)));
  const teams = [...new Set([...c.owners.filter(byTeam).map(named), ...teamTies(c).map((t) => t.by)])];
  const taken = teams.filter((f) => take.includes(f));
  const record = c.owners.find((o) => byTeam(o) && o.of.in === "record" && taken.includes(named(o)));
  // Unless only its owner may even read it: then it isn't the team's.
  if (record && !(person && c.ties.some((t) => t.by === named(person) && t.allow.ops.includes("get")) && !isTeams(c, named(person), taken))) return said(record);
  if (person && !isTeams(c, named(person), taken.length ? taken : teams)) return said(person);
  const [asked, kept]: [string[], string[]] = [[], []];
  const fields = taken.length ? taken : teams;
  for (const f of fields) {
    const o = c.owners.find((x) => named(x) === f);
    // Somebody in one team can only have sent that one.
    if (!o || o.of.in === "record" || ("list" in o.of && o.of.list) || !taken.length) kept.push(f);
    if (o) asked.push(compared(o, "resource.data"));
    // The old one is right too once they're the same, however it's asked. Not when it asks for the person as well.
    else for (const t of teamTies(c).filter((x) => x.by === f && (x.allow === allow || !taken.length))) {
      const again = c.ties.some((x) => x.allow === t.allow && x.ask === t.ask && c.owners.some((y) => !byTeam(y) && named(y) === x.by)) ? undefined : askedAgain(t, allow, false);
      if (again) asked.push(again);
      if (again && !taken.length) break;
    }
  }
  const [by, keep] = [fields.join(" and "), kept.join(" and ")];
  const more = asking(allow, { update: [...new Set([...asked, ...kept.map(unchanged)])].join(" && ") });
  if (taken.length) return `The rule looks at the ${by} the ${what} will have, and not at what it has now. ${asked.length ? `Check the old record too${keep && `, and keep ${keep} the same`}` : `Keep ${keep} the same`}. ${more}`;
  if (!asked.length) return said(person!);
  return `${named(person!)} only says who sent it: whose the ${what} is goes by its ${by}. Check that in the old record, and keep it the same. ${more}`;
}

export function fixFor(hole: Hole, allow: Allow, c: Collection, model: Model, staff: string[], locked?: Locked): string {
  const plain = () => fixOf(hole, allow, c, model, staff);
  const fix = withoutSecrets(locked ? unlocking(locked, allow, plain) : plain(), model.rules.secrets);
  const hidden = /\[hidden(-\d+)?\]/.exec(fix)?.[0];
  return hidden ? `${fix} Your own value goes where this says ${hidden}.` : fix;
}

function fixOf(hole: Hole, allow: Allow, c: Collection, model: Model, staff: string[]): string {
  const test = staffTest(model.kinds, staff);
  const what = c.probe ? "record" : singular(c.names.at(-1)!).replace(/[-_]/g, " ");
  const [reads, writes] = [allow.ops.filter((o) => o === "get" || o === "list"), allow.ops.filter((o) => o !== "get" && o !== "list")];
  if ("move" in hole) return `Whoever writes this document decides their own ${hole.move}, and other rules go by it. Set it from your own server. ${asking(allow, { create: unsaid(hole.move), update: untouched(hole.move) })}`;
  const quoted = (names: string[]) => `[${names.map((n) => `'${n}'`).join(", ")}]`;
  if ("drop" in hole) {
    const [one, last] = [hole.drop.length === 1, hole.drop.at(-1)!];
    return `The rule lets ${one ? last : `${hole.drop.slice(0, -1).join(", ")} and ${last}`} be missing from what's sent, so people can delete ${one ? "it" : "them"}. Ask that ${one ? "it isn't" : "they aren't"} touched at all. ${asking(allow, { update: `!request.resource.data.diff(resource.data).affectedKeys().hasAny(${quoted(hole.drop)})` })}`;
  }
  if ("extra" in hole) {
    const only = (op: "create" | "update", keys: string) => (allow.ops.includes(op) ? { [op]: `${keys}.hasOnly(${quoted(hole.extra[op])})` } : {});
    const too = hole.too && !allow.ops.includes("update") ? " The rule for changing it lets them in too, so say there which ones may change." : "";
    return `Say which fields may be sent. These are the ones Sentinly knows of, so add any others your app sends.${too} ${asking(allow, { ...only("create", "request.resource.data.keys()"), ...only("update", "request.resource.data.diff(resource.data).affectedKeys()") })}`;
  }
  if ("set" in hole) return `If only your server may set ${hole.set.length > 1 ? "these" : "it"}, refuse ${hole.set.length > 1 ? "them" : "it"} in a new record too. ${asking(allow, { create: `!request.resource.data.keys().hasAny(${quoted(hole.set)})` })}`;
  if ("need" in hole) return `Ask for the fields your app always sends. ${asking(allow, { create: `request.resource.data.keys().hasAll(${quoted(hole.need)})` })}`;
  if ("raise" in hole) {
    if (!hole.field) return `Being in /${hole.doc.slice(0, hole.doc.lastIndexOf("/")).replace(/\{(uid|email)\}/g, "{their own id}")} is what makes somebody ${hole.raise}, so nobody may put themselves there. Only let ${test ? "staff" : "your own server"} write in it. ${instead(allow, writes, test ?? "false")}`;
    if (!aboutCaller(hole.doc)) return `Whoever may write in /${hole.doc} decides who's ${article(hole.raise)} ${hole.raise}. Only let your own server write in it${test ? ", or staff" : ""}. ${instead(allow, writes, test ?? "false")}`;
    return `Whoever writes this document decides their own ${hole.field}. Set it from your own server, or let only staff do it. ${asking(allow, { create: plainly(hole.field, hole.doc, hole.raise, model.kinds), update: untouched(hole.field) })}`;
  }
  if ("take" in hole) return takenFix(hole.take, allow, c, what);
  if ("join" in hole) return `Being in /${c.shownList.split("/").slice(1).join("/")} is what lets somebody into a ${hole.join}, so nobody may put themselves there. Let whoever runs the ${hole.join} add people, or do it from your own server. ${instead(allow, ["create"], "false")}`;
  if ("owner" in hole) return `${article(what).replace(/^a/, "A")} ${what} should stay with whoever it belongs to. ${asking(allow, { update: unchanged(hole.owner) })}`;

  const wide = allow.path.some((s) => "rest" in s && s.rest) || Boolean(c.probe);
  // What only says who sent it doesn't say whose it is, when the rules go by something else.
  const main = mainOwner(c);
  const teams = teamTies(c);
  const tied = main && !byTeam(main) && !c.byUser.at(-1) && isTeams(c, named(main), teams.map((t) => t.by));
  const owned = tied ? undefined : ownerTest(c, model, false);
  const or = test ? ` || ${test}` : "";
  const kept = main && !c.byUser.at(-1) && main.path.length === 1 ? main.path[0] : undefined;
  // What else the rule checks stays: only who it's for changes.
  const checks = waysOf(allow.condition, envOf(allow)).some((w) => w.some((l) => /\bresource\b/.test(model.rules.text.slice(l.expr.at, l.expr.end))));
  const lines = (ops: Op[], now = ""): string[] => {
    // An owner who changes the record may not give it away while they're at it.
    const apart = kept !== undefined && ops.includes("update");
    const reads = ops.filter((o) => o === "get" || o === "list");
    const rest = ops.filter((o) => o === "delete" || (o === "update" && !apart));
    const make = ownerTest(c, model, true);
    const line = (list: Op[], test: string, before: string) => (list.length ? [`allow ${saidOps(list)}: if ${both(before, test)};`] : []);
    const who = `${owned}${or}`;
    if (!now && reads.length) rest.unshift(...reads.splice(0));
    return [...line(reads, who, ""), ...line(rest, who, now), ...(apart ? line(["update"], now.split(" && ").includes(unchanged(kept)) ? who : both(who, unchanged(kept)), now) : []), ...(ops.includes("create") && make ? line(["create"], make, now) : [])];
  };
  if (wide) {
    const own = owned ? `, like match ${c.shown} { ${lines(["get", "list", "update", "delete", "create"]).join(" ")} }` : "";
    return `This rule is for every collection under it, ones you add later too, and a rule can only add to what others allow. Take it out, and give each collection its own${own}.`;
  }
  if (owned && checks && (hole.op === "get" || hole.op === "list")) return `Some part of this rule lets in people the ${what} doesn't belong to. In place of that part, write what only its owner passes: ${owned}`;
  if (owned) return `Compare the owner with whoever asks. ${INSTEAD}${lines(allow.ops, checks ? conditionOf(allow) : "").join(" ")}`;
  const ties = tied ? teams : tiesAt(c, model.collections);
  if (ties.length) return tiedFix(ties, allow, checks);
  const asksWho = waysOf(allow.condition, envOf(allow)).some((w) => w.some((l) => /request\.auth\b/.test(model.rules.text.slice(l.expr.at, l.expr.end))));
  if ((hole.op === "get" || hole.op === "list") && !test && asksWho) return `Nothing in ${article(what)} ${what} says whose it is, so everybody this lets in can read all of them. If that isn't meant, keep the owner's id in each one and compare it with request.auth.uid, or read them only from your own server. ${instead(allow, reads, "false")}`;
  if (hole.op === "get" || hole.op === "list") return `If these aren't for everyone, say who they're for. ${instead(allow, reads, test ?? "request.auth != null")}`;
  return `Nothing in ${article(what)} ${what} says whose it is, so everybody this lets in can write in all of them. ${test ? "Let only staff do it." : "Keep the owner's id in each one and compare it with request.auth.uid, or write them only from your own server."} ${instead(allow, writes, test ?? "false")}`;
}

export const sayRule = (a: Allow): string => sayPath(a.path);
