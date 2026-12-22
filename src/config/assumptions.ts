// What Sentinly worked out by itself about who may do what, and who has checked it. The decisions
// are where they always were, in `public` and `can_access_others`. `assumptions` in sentinly.yml
// keeps why each was made, so the report can show every guess and `--fix` can correct it.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isMap, isScalar, isSeq, parseDocument, type Document } from "yaml";
import { shapeOf } from "../actions/types.js";
import { splitAction } from "../auth/template.js";
import { recolour, type LockEntry } from "../lock/entries.js";
import type { Config } from "./schema.js";

export interface Assumption {
  /** Names this guess and its decision, so using a correction twice doesn't undo it. */
  id: string;
  kind: "public" | "role";
  /** The action, or the role. */
  about: string;
  /** Public on purpose, or allowed to see and change other people's things. */
  decided: boolean;
  confidence: "high" | "low";
  reason: string;
  /** "you" once somebody said it's right or wrong, or changed it in sentinly.yml. */
  by: "guess" | "you";
  /** Results that would be risky if this is wrong: what the guess keeps out of the findings. */
  hides: number;
  /** Results that are risky with the decision as it is. */
  risky: number;
}

/** What to say for a decision that came from a person. */
export const YOU_SAID = "you said so";

const shape = (action: string) => {
  const { method, path } = splitAction(action);
  return shapeOf(method, path.split("?")[0]!);
};
const same = (a: string, b: string) => shape(a) === shape(b);
const isAction = (about: string) => about.includes(" ");

/** "a" and 8 hex characters. The same guess always has the same id, and its opposite another. */
export function assumptionId(about: string, decided: boolean): string {
  return "a" + createHash("sha256").update(`${isAction(about) ? shape(about) : `role ${about}`}\n${decided}`).digest("hex").slice(0, 8);
}

const without = (config: Config, a: { kind: Assumption["kind"]; about: string }): Config =>
  a.kind === "public" ? { ...config, public: config.public.filter((p) => !same(p, a.about)) } : { ...config, can_access_others: (config.can_access_others ?? []).filter((r) => r !== a.about) };

/** Every assumption in the config, with what it means for these results. Unsure ones first, then the ones that hide something. */
export function assumptionsOf(config: Config, entries: LockEntry[]): Assumption[] {
  const { assumptions } = config;
  if (!assumptions) return [];
  const red = (list: LockEntry[], concerns: (e: LockEntry) => boolean) => list.filter((e) => e.colour === "red" && concerns(e)).length;
  const make = (kind: Assumption["kind"], about: string, decided: boolean, was: { decided: boolean; confidence: "high" | "low"; reason: string; by: "guess" | "you" }): Assumption => {
    const concerns = (e: LockEntry) => (kind === "public" ? same(e.action, about) : e.role === about);
    // Changed by hand since: it's not a guess any more.
    const theirs = was.by === "you" || was.decided !== decided;
    const risky = red(entries, concerns);
    return {
      id: assumptionId(about, decided),
      kind,
      about,
      decided,
      confidence: theirs ? "high" : was.confidence,
      reason: theirs ? YOU_SAID : was.reason,
      by: theirs ? "you" : "guess",
      // Counted everywhere: what's public here can be why something else isn't a leak.
      hides: decided ? red(recolour(entries, without(config, { kind, about })), () => true) - red(entries, () => true) : 0,
      risky,
    };
  };
  const all = [
    ...Object.entries(assumptions.public).map(([about, a]) => make("public", about, config.public.some((p) => same(p, about)), { ...a, decided: a.public })),
    ...Object.entries(assumptions.roles).map(([about, a]) => make("role", about, (config.can_access_others ?? []).includes(about), { ...a, decided: a.allowed })),
  ];
  const rank = (a: Assumption) => (a.by === "you" ? 3 : a.confidence === "low" ? 0 : a.hides ? 1 : 2);
  return all.sort((a, b) => rank(a) - rank(b) || (a.kind === b.kind ? 0 : a.kind === "public" ? -1 : 1));
}

/** Actions someone signed out gets through on, by the entries of the plain tries. */
export const openActions = (entries: LockEntry[]): string[] => [...new Set(entries.filter((e) => e.role === "anonymous" && e.pass === "main" && e.result === "allowed").map((e) => e.action))];

// ---------- in sentinly.yml ----------

export interface Decision {
  about: string;
  decided: boolean;
  confidence: "high" | "low";
  reason: string;
  by: "guess" | "you";
}

/** Put a decision in the file's list, and take its opposite out. The rest of the list stays as it's written. */
function setList(doc: Document, key: string, about: string, wanted: boolean, matches: (item: string) => boolean): void {
  const list = doc.get(key);
  const items = isSeq(list) ? list.items.map((i) => String(isScalar(i) ? i.value : i)) : [];
  if (wanted) {
    if (items.some(matches)) return;
    if (isSeq(list)) list.add(doc.createNode(about));
    else doc.set(key, doc.createNode([about]));
    return;
  }
  if (!isSeq(list)) return;
  list.items = list.items.filter((_, i) => !matches(items[i]!));
  // An empty public says nothing. can_access_others: [] says nobody may, so it stays.
  if (!list.items.length && key === "public") doc.delete(key);
}

/** Write decisions into sentinly.yml and the config in memory. Comments and everything else in the file stay. */
export function saveDecisions(path: string, config: Config, decisions: Decision[]): void {
  if (!decisions.length) return;
  const doc = parseDocument(readFileSync(path, "utf8"));
  if (!isMap(doc.contents)) return;
  for (const d of decisions) {
    const kind = isAction(d.about) ? "public" : "roles";
    const known = Object.keys(config.assumptions?.[kind] ?? {}).find((k) => (kind === "public" ? same(k, d.about) : k === d.about));
    const about = known ?? d.about;
    if (kind === "public") setList(doc, "public", about, d.decided, (i) => same(i, about));
    else setList(doc, "can_access_others", about, d.decided, (i) => i === about);
    for (const at of [["assumptions"], ["assumptions", kind]]) {
      if (!isMap(doc.getIn(at))) doc.setIn(at, doc.createNode({}));
      // {} is written on one line, and so would everything put in it.
      (doc.getIn(at) as { flow?: boolean }).flow = false;
    }
    doc.setIn(["assumptions", kind, about], doc.createNode({ [kind === "public" ? "public" : "allowed"]: d.decided, confidence: d.confidence, reason: d.reason, by: d.by }));
    noteDecision(config, { ...d, about });
  }
  writeFileSync(path, doc.toString({ lineWidth: 0 }));
}

/** The same, only for this run: nothing is written. */
export function noteDecision(config: Config, d: Decision): void {
  config.assumptions ??= { public: {}, roles: {} };
  const { confidence, reason, by } = d;
  if (isAction(d.about)) {
    config.assumptions.public[d.about] = { public: d.decided, confidence, reason, by };
    config.public = [...config.public.filter((p) => !same(p, d.about)), ...(d.decided ? [config.public.find((p) => same(p, d.about)) ?? d.about] : [])];
  } else {
    config.assumptions.roles[d.about] = { allowed: d.decided, confidence, reason, by };
    const others = config.can_access_others ?? [];
    config.can_access_others = config.roles.filter((r) => (r === d.about ? d.decided : others.includes(r)));
  }
}

/** Is it settled already, so there's nothing to guess? */
export const isSettled = (config: Config, action: string): boolean => config.public.some((p) => same(p, action)) || Object.keys(config.assumptions?.public ?? {}).some((p) => same(p, action));
