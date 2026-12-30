// Does somebody still get the same thing of theirs from a read, after the fix? Not only something of
// theirs: an invoice that now answers with their profile, or with their notes, is lost to them.
import type { LockEntry } from "../lock/entries.js";
import type { GotFields } from "../run/things.js";

export type Still =
  /** unsure: nothing in the answer before the fix says which record it was, so nothing can be told now. */
  | { how: "same" | "other" | "unsure" }
  /** The same thing, without some of its fields or with something else in them. */
  | { how: "partly"; missing: string[]; changed: string[] };

/** Fields that were there every time, and came from the same thing each time. */
function always(all: GotFields[]): GotFields {
  const [first, ...rest] = all;
  return Object.fromEntries(Object.entries(first ?? {}).filter(([f]) => rest.every((g) => g[f])).map(([f, was]) => {
    const each = rest.map((g) => g[f]!);
    const of = each.every((g) => g.of === was.of) ? was.of : undefined;
    const print = each.every((g) => g.print === was.print) ? was.print : undefined;
    return [f, { ...(of ? { of } : {}), ...(was.sent && each.every((g) => g.sent) ? { sent: true as const } : {}), ...(was.id && each.every((g) => g.id) ? { id: true as const } : {}), ...(print ? { print } : {}) }];
  }));
}

/** @param before What it got in each run before the fix. */
export function stillGets(before: GotFields[], now: GotFields): Still {
  const was = always(before);
  const names = Object.keys(was);
  if (!names.length) return { how: "same" };
  const missing = names.filter((f) => !now[f]);
  // Another value where Sentinly saved one, or one that's from somewhere else.
  const changed = names.filter((f) => now[f] && !now[f].id && ((was[f]!.sent && !now[f].sent) || (was[f]!.of && now[f].of && now[f].of !== was[f]!.of)));
  const rest: Still = missing.length || changed.length ? { how: "partly", missing, changed } : { how: "same" };

  const known = names.filter((f) => was[f]!.of);
  if (known.some((f) => now[f]?.of === was[f]!.of)) return rest;
  // Nothing in it shows that it's the same one. Something it never had, or that's from another thing, shows that it isn't.
  const strange = Object.entries(now).some(([f, g]) => !before.some((b) => b[f]) || (g.of && g.of !== was[f]?.of));
  if (strange && (missing.length || changed.length)) return { how: "other" };
  const telling = names.filter((f) => !was[f]!.id);
  const repeats = (f: string) => was[f]!.print !== undefined && was[f]!.print === now[f]?.print;
  if (missing.length || changed.length) return telling.some(repeats) ? rest : { how: "other" };
  return !strange && telling.length && telling.every(repeats) ? { how: "same" } : { how: "unsure" };
}

/** What a finding says nobody should get: a password's hash, or a key. Leaving that out is the fix. */
export const withoutExposed = (missing: string[], runs: LockEntry[]): string[] => {
  const secret = runs.flatMap((e) => e.exposed ?? []);
  return missing.filter((f) => !secret.some((s) => f.replace(/\[\]/g, "") === s || f.replace(/\[\]/g, "").endsWith(`.${s}`)));
};
