// What to write in the rules instead, in the rules' own language and with the project's own names.
import { withoutSecrets } from "./hidden.js";
import { INSTEAD, saidOps, sayLines, type Conditions } from "./instead.js";
import { sayPath, type Allow, type Op } from "./rules.js";
import { waysOf } from "./solve.js";
import type { Locked } from "./stricter.js";
import { aboutCaller, envOf, singular, type Collection, type Kind, type Model, type OwnerField, type Part } from "./model.js";

export type Hole = { op: Op } | { op: Op; owner: string } | { op: Op; raise: string; doc: string; field?: string } | { op: Op; take: string } | { op: Op; join: string } | { op: Op; move: string };

const article = (word: string) => (/^[aeiou]/i.test(word) && !/^(us|uni|eu|one)/i.test(word) ? "an" : "a");
const at = (base: string, path: string[]) => path.reduce((s, p) => (/^[A-Za-z_]\w*$/.test(p) ? `${s}.${p}` : `${s}['${p}']`), base);

/** The caller's side of it: request.auth.uid, or where their organisation is written down. */
const sayPart = (p: Part): string =>
  p.in === "uid" ? "request.auth.uid" : p.in === "email" ? "request.auth.token.email" : p.in === "token" ? at("request.auth.token", p.path) : at(`get(/databases/$(database)/documents/${p.doc.replaceAll("{uid}", "$(request.auth.uid)").replaceAll("{email}", "$(request.auth.token.email)")}).data`, p.path);
const same = (p: Part, what: string): string => ("list" in p && p.list ? `${what} in ${sayPart(p)}` : p.in === "uid" || p.in === "email" ? `${what} == ${sayPart(p)}` : `${sayPart(p)} == ${what}`);

const compared = (o: OwnerField, data: string): string => {
  const me = sayPart(o.of);
  if (o.how === "list") return `${me} in ${at(data, o.path)}`;
  if (o.how === "map") return `${me} in ${at(data, o.path)}.keys()`;
  return same(o.of, at(data, o.path));
};

/** The condition that's true only for a record's owner. Undefined when records of this kind belong to nobody. */
export function ownerTest(c: Collection, { collections: all, doors }: Pick<Model, "collections" | "doors">, creating: boolean): string | undefined {
  const names = [...c.shown.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
  const mine = c.byUser.map(Boolean).lastIndexOf(true);
  if (c.owners.length && !(mine === c.names.length - 1)) return compared(c.owners[0]!, creating ? "request.resource.data" : "resource.data");
  if (mine >= 0) return c.byUser[mine]!.in === "uid" ? `request.auth.uid == ${names[mine]}` : same(c.byUser[mine]!, names[mine]!);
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
    return compared(parent.owners[0]!, `get(/databases/$(database)/documents/${path}).data`);
  }
  return undefined;
}

/** What comes after "if", ready to have something added to it. */
const conditionOf = (allow: Allow): string => allow.text.replace(/^allow[^:]*:?\s*(if\s+)?/, "").trim();
const both = (a: string, b: string): string => {
  const kept = (s: string) => (/\|\||\?/.test(s) ? `(${s})` : s);
  return a && a !== "true" ? `${kept(a)} && ${kept(b)}` : b;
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
  if ("raise" in hole) {
    if (!hole.field) return `Being in /${hole.doc.slice(0, hole.doc.lastIndexOf("/")).replace(/\{(uid|email)\}/g, "{their own id}")} is what makes somebody ${hole.raise}, so nobody may put themselves there. Only let ${test ? "staff" : "your own server"} write in it. ${instead(allow, writes, test ?? "false")}`;
    if (!aboutCaller(hole.doc)) return `Whoever may write in /${hole.doc} decides who's ${article(hole.raise)} ${hole.raise}. Only let your own server write in it${test ? ", or staff" : ""}. ${instead(allow, writes, test ?? "false")}`;
    return `Whoever writes this document decides their own ${hole.field}. Set it from your own server, or let only staff do it. ${asking(allow, { create: plainly(hole.field, hole.doc, hole.raise, model.kinds), update: untouched(hole.field) })}`;
  }
  if ("take" in hole) {
    const o = c.owners.find((x) => x.path.join(".") === hole.take)!;
    return `The rule looks at who the ${what} will belong to, and not at who it belongs to now. ${asking(allow, { update: compared(o, "resource.data") })}`;
  }
  if ("join" in hole) return `Being in /${c.shownList.split("/").slice(1).join("/")} is what lets somebody into a ${hole.join}, so nobody may put themselves there. Let whoever runs the ${hole.join} add people, or do it from your own server. ${instead(allow, ["create"], "false")}`;
  if ("owner" in hole) return `${article(what).replace(/^a/, "A")} ${what} should stay with whoever it belongs to. ${asking(allow, { update: unchanged(hole.owner) })}`;

  const wide = allow.path.some((s) => "rest" in s && s.rest) || Boolean(c.probe);
  const owned = ownerTest(c, model, false);
  const or = test ? ` || ${test}` : "";
  const kept = c.owners[0] && !c.byUser.at(-1) && c.owners[0].path.length === 1 ? c.owners[0].path[0] : undefined;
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
  const asksWho = waysOf(allow.condition, envOf(allow)).some((w) => w.some((l) => /request\.auth\b/.test(model.rules.text.slice(l.expr.at, l.expr.end))));
  if ((hole.op === "get" || hole.op === "list") && !test && asksWho) return `Nothing in ${article(what)} ${what} says whose it is, so everybody this lets in can read all of them. If that isn't meant, keep the owner's id in each one and compare it with request.auth.uid, or read them only from your own server. ${instead(allow, reads, "false")}`;
  if (hole.op === "get" || hole.op === "list") return `If these aren't for everyone, say who they're for. ${instead(allow, reads, test ?? "request.auth != null")}`;
  return `Nothing in ${article(what)} ${what} says whose it is, so everybody this lets in can write in all of them. ${test ? "Let only staff do it." : "Keep the owner's id in each one and compare it with request.auth.uid, or write them only from your own server."} ${instead(allow, writes, test ?? "false")}`;
}

export const sayRule = (a: Allow): string => sayPath(a.path);
