// Does somebody still get the same thing of theirs from a read, after the fix? Not only something of
// theirs: an invoice that now answers with their profile, or with another invoice, is lost to them.
import type { LockEntry } from "../lock/entries.js";
import { isNobodys } from "../run/owned.js";
import { IT, type Got, type GotFields } from "../run/things.js";

export type Still =
  /** unsure: nothing in the answer before the fix says which record it was, so nothing can be told now. */
  | { how: "same" | "other" | "unsure" }
  /** The same thing, without some of its fields or with something else in them. */
  | { how: "partly"; missing: string[]; changed: string[] }
  /** They get some of their records, and not all of them any more. */
  | { how: "some" };

/** Fields that were there every time, with what was true of them every time. */
function always(all: GotFields[]): GotFields {
  const [first, ...rest] = all;
  return Object.fromEntries(Object.entries(first ?? {}).filter(([f]) => rest.every((g) => g[f])).map(([f, was]) => {
    const each = rest.map((g) => g[f]!);
    const { of, print, ref, ...flags } = was;
    const kept = Object.fromEntries(Object.keys(flags).filter((k) => each.every((g) => g[k as keyof Got])).map((k) => [k, true as const])) as Got;
    const refs = ref?.filter((r) => each.every((g) => g.ref?.includes(r)));
    return [f, { ...kept, ...(of && each.every((g) => g.of === of) ? { of } : {}), ...(refs?.length ? { ref: refs } : {}), ...(print && each.every((g) => g.print === print) ? { print } : {}) }];
  }));
}

/** Another value than this field had for that record: not what was asked for, not what was saved, or from somewhere else. */
const isAnother = (was: Got, now: Got): boolean =>
  Boolean((was.asked && !now.asked) || (was.kept && !now.kept) || (was.ref && !was.ref.some((r) => now.ref?.includes(r))) || (!now.id && ((was.sent && !now.sent) || (was.of && now.of && now.of !== was.of))));

/**
 * @param before What it got in each run before the fix.
 * @param odd Fields that always had the same value then, and always have another one now.
 */
export function stillGets(before: GotFields[], now: GotFields, odd: string[] = []): Still {
  const was = always(before);
  const names = Object.keys(was);
  if (!names.length) return { how: "same" };
  const missing = names.filter((f) => !now[f]);
  const changed = names.filter((f) => now[f] && (odd.includes(f) || isAnother(was[f]!, now[f]!)));
  // Something it never had, or that's from another thing.
  const strange = Object.entries(now).some(([f, g]) => !before.some((b) => b[f]) || (g.of && g.of !== was[f]?.of));
  const repeats = (f: string) => was[f]!.print !== undefined && was[f]!.print === now[f]?.print;
  const telling = names.filter((f) => !was[f]!.id);
  const same = names.some((f) => (was[f]!.of && now[f]?.of === was[f]!.of) || (was[f]!.tells && now[f]?.tells));
  if (missing.length || changed.length) {
    const rest: Still = { how: "partly", missing, changed };
    if (same || !Object.keys(now).length) return rest;
    // It names another record, or it's another kind of thing.
    if (strange || names.some((f) => was[f]!.id && was[f]!.asked && now[f] && !now[f]!.asked)) return { how: "other" };
    return names.some((f) => was[f]!.asked && now[f]?.asked) || telling.some(repeats) ? rest : { how: "other" };
  }
  return same || names.some((f) => was[f]!.id && was[f]!.asked) || (!strange && telling.length && telling.every(repeats)) ? { how: "same" } : { how: "unsure" };
}

/** Something in it that no other record of theirs would have there. */
const saysWhich = (all: GotFields[]): boolean => Object.values(always(all)).some((g) => g.of === IT || g.tells || (g.id && g.asked));

/** Reads of the same thing, in one run: the one among the other tries, and one of each of their records as soon as it was made. */
export interface Reads {
  got?: GotFields;
  /** null where they were refused. Left out where the app gave no answer. */
  fresh?: Array<GotFields | null>;
}

/**
 * Fields whose value never varied before the fix, from one run to the next, and that all have another one in every
 * run now: like a paid that was 0. Not a time, and not one that also varies now: that's what the app is like.
 */
function oddIn(before: Reads[], now: Reads[]): string[] {
  const at = (runs: Reads[], i: number, f: string) => runs.map((r) => r.fresh?.[i]?.[f]);
  const places = Math.max(0, ...before.map((r) => r.fresh?.length ?? 0));
  const names = new Set(before.flatMap((r) => (r.fresh ?? []).flatMap((g) => Object.keys(g ?? {}))));
  if (before.length < 2 || now.length < 2) return [];
  return [...names].filter((f) => {
    const each = Array.from({ length: places }, (_, i) => ({ was: at(before, i, f), is: at(now, i, f) })).filter((x) => [...x.was, ...x.is].every((g) => g?.print && !g.when));
    const steady = (all: Array<Got | undefined>) => all.every((g) => g!.print === all[0]!.print);
    return each.length > 0 && each.every((x) => steady(x.was) && steady(x.is)) && each.some((x) => x.was[0]!.print !== x.is[0]!.print);
  });
}

/** What somebody gets from a read in each run now, beside what they got in the runs before. Undefined where that wasn't kept. */
export function compareReads(before: Reads[], now: Reads[], sure: (missing: string[], all: string[]) => string[] = (m) => m): Array<Still | undefined> {
  const odd = oddIn(before, now);
  return now.map((n) => {
    const all: Still[] = [];
    const add = (was: Array<GotFields | null | undefined>, is: GotFields | null | undefined, odds: string[] = []) => {
      if (is === undefined || was.some((g) => !g)) return;
      if (is === null) return void all.push({ how: "some" });
      const still = stillGets(was as GotFields[], is, odds);
      if (still.how !== "partly") return void all.push(still);
      const missing = sure(still.missing, was.flatMap((g) => Object.keys(g!)));
      all.push(missing.length || still.changed.length ? { ...still, missing } : { how: "same" });
    };
    add(before.map((b) => b.got), n.got);
    const places = Math.min(...before.map((b) => b.fresh?.length ?? 0));
    for (let i = 0; i < places; i++) add(before.map((b) => b.fresh![i]), n.fresh?.[i], odd);
    if (!all.length) return undefined;
    const partly = all.flatMap((s) => (s.how === "partly" ? [s] : []));
    if (all.some((s) => s.how === "other")) return { how: "other" };
    if (partly.length) return { how: "partly", missing: [...new Set(partly.flatMap((s) => s.missing))], changed: [...new Set(partly.flatMap((s) => s.changed))] };
    if (all.some((s) => s.how === "some")) return { how: "some" };
    // Several of their records that all look the same: then one is as good as another, and nobody can tell which it was.
    const alike = places > 1 && !Array.from({ length: places }, (_, i) => before.map((b) => b.fresh![i])).some((g) => g.every(Boolean) && saysWhich(g as GotFields[]));
    return { how: alike || all.every((s) => s.how === "unsure") ? "unsure" : "same" };
  });
}

/**
 * What nobody should get anyway: a password or its salt, or what the finding says was exposed. Leaving that out is
 * the fix. A key that's the owner's own is another matter: they may need it.
 */
export const withoutExposed = (missing: string[], runs: Array<Pick<LockEntry, "exposed">>, all: string[] = missing): string[] => {
  const secret = runs.flatMap((e) => e.exposed ?? []);
  return missing.filter((f) => {
    const flat = f.replace(/\[\]/g, "");
    return !secret.some((s) => flat === s || flat.endsWith(`.${s}`)) && !isNobodys(flat, all.map((x) => x.replace(/\[\]/g, "")));
  });
};
