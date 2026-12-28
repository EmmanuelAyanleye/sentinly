// Rules that open up when a record doesn't have a field, where the ones the app makes do.
import { describe, expect, it, vi } from "vitest";
import { runAuto } from "../src/commands/auto.js";
import { groupFindings } from "../src/report/findings.js";
import { ruleSentence } from "../src/report/hints.js";
import { FakeEmulator, inRules, tryRules } from "./fake-emulator.js";
import { tempDir } from "./helpers.js";

vi.mock("../src/firebase/emulator.js", async (load) => ({
  ...(await load<typeof import("../src/firebase/emulator.js")>()),
  findTools: async () => ({ firebase: "firebase", version: "15.0.0" }),
  startEmulator: async (rules: string) => Object.assign(new FakeEmulator(rules), { stop: async () => {} }),
}));

/** What the app adds has every field: Sentinly's own records do too. */
const CREATE = "allow create: if request.resource.data.a == request.auth.uid && request.resource.data.pk is string && request.resource.data.other is string && request.resource.data.meta.pk is string && request.resource.data.keys().hasOnly(['a', 'pk', 'other', 'meta']);";
const records = (get: string, more = CREATE) => inRules(`match /records/{id} { allow get: if ${get}; ${more} }`);
const mine = "resource.data.a == request.auth.uid";
/** What got through to somebody else's record, as "role when". */
const open = (r: Awaited<ReturnType<typeof tryRules>>, action = "GET /records/{id}") => r.tries.filter((t) => t.action === action && t.result === "allowed" && t.target !== "own").map((t) => `${t.role} ${t.pass}`);

async function sentences(rules: string) {
  const o = await runAuto({ cwd: tempDir({ "firestore.rules": rules }), env: {}, yes: true });
  return groupFindings(o.map!.written.lock.entries.filter((e) => e.colour !== "green")).map((l) => ruleSentence(l));
}

describe("a record without a field the rule asks about", () => {
  it.each([
    ["none of these keys", "!resource.data.keys().hasAny(['pk'])", ["pk=none"]],
    ["none of several", "!resource.data.keys().hasAny(['pk', 'other'])", ["other=none,pk=none"]],
    ["not all of several, where lacking one is enough", "!resource.data.keys().hasAll(['pk', 'other'])", ["pk=none"]],
    ["in a map inside the record", "!resource.data.meta.keys().hasAny(['pk'])", ["meta.pk=none"]],
    ["not in it", "!('pk' in resource.data)", ["pk=none"]],
    ["not among its keys", "!('pk' in resource.data.keys())", ["pk=none"]],
    ["none of these, written the other way", "resource.data.keys().hasAny(['pk']) == false", ["pk=none"]],
    ["not in it, written the other way", "('pk' in resource.data) == false", ["pk=none"]],
    ["in a function of the rules' own", "legacy(resource.data)", ["pk=none"]],
  ])("is tried, and read by anybody: %s", async (_, gone, when) => {
    const r = await tryRules(records(`${mine} || ${gone}`, `${CREATE} function legacy(d) { return !d.keys().hasAny(['pk']); }`));
    expect(new Set(open(r).filter((o) => o.startsWith("anonymous")))).toEqual(new Set(when.map((w) => `anonymous when:${w}`)));
  });

  it("is tried for a change and a deletion too", async () => {
    const r = await tryRules(records(mine, `${CREATE} allow update, delete: if ${mine} || !resource.data.keys().hasAny(['pk']);`));
    expect(open(r, "PATCH /records/{id}")).toContain("anonymous when:pk=none");
    expect(open(r, "DELETE /records/{id}")).toContain("anonymous when:pk=none");
  });

  it("is what the finding says", async () => {
    expect(await sentences(records(`${mine} || !resource.data.keys().hasAny(['pk'])`))).toEqual(["Anyone, even signed out, can read other people's records when pk is missing."]);
    expect(await sentences(records(`${mine} || !resource.data.meta.keys().hasAny(['pk'])`))).toEqual(["Anyone, even signed out, can read other people's records when meta.pk is missing."]);
  });
});

describe("the normal case, where the field is there, isn't flagged", () => {
  it("isn't said to be open to all of them", async () => {
    const r = await tryRules(records(`${mine} || !resource.data.keys().hasAny(['pk'])`));
    expect(open(r).filter((o) => o.endsWith(" main"))).toEqual([]);
  });

  it.each([
    ["the owner, whatever it has", mine],
    ["the owner, and only without the field", `${mine} && !resource.data.keys().hasAny(['pk'])`],
    ["the owner, or somebody named in the field", `${mine} || (resource.data.keys().hasAny(['pk']) && resource.data.pk == request.auth.uid)`],
    ["the owner, named in one field or, without it, in another", `(resource.data.keys().hasAny(['pk']) && resource.data.pk == request.auth.uid) || (!resource.data.keys().hasAny(['pk']) && ${mine})`],
  ])("safe rules stay clean: %s", async (_, rule) => {
    expect(await sentences(records(rule))).toEqual([]);
  });
});
