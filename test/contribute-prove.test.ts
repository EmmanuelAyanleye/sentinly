// What counts as proved, from two runs.
import { describe, expect, it } from "vitest";
import type { Assumption } from "../src/config/assumptions.js";
import { prove } from "../src/contribute/prove.js";
import type { LockEntry } from "../src/lock/entries.js";
import { entry } from "./clone.js";

const guess = (over: Partial<Assumption>): Assumption => ({ id: "a1", kind: "public", about: "GET /notes/{id}", decided: false, confidence: "low", reason: "", by: "guess", hides: 0, risky: 1, ...over });

describe("what counts as proved", () => {
  it("is what happened both times. Anything else is dropped, and said", () => {
    const [steady, once, late] = [entry({}), entry({ action: "DELETE /notes/{id}" }), entry({ action: "PUT /notes/{id}" })];
    const green = (e: LockEntry): LockEntry => ({ ...e, colour: "green", result: "denied", why: "refused" });
    const proof = prove([steady, once, green(late)], [steady, green(once), late]);
    expect(proof.holes.map((h) => [h.n, h.action])).toEqual([[1, "GET /notes/{id}"]]);
    expect(proof.dropped).toHaveLength(2);
    expect(proof.dropped.join()).toMatch(/deleted.*replaced|replaced.*deleted/);
  });

  it("isn't what a second try in the same run didn't show, even when both runs saw that", () => {
    const flaky = entry({ colour: "yellow", flaky: true, why: "flaky: allowed on another account's record, but not on the second try" });
    const proof = prove([flaky], [flaky]);
    expect(proof).toMatchObject({ holes: [], looks: [] });
    expect(proof.dropped).toHaveLength(1);
  });

  it("is one hole however many ways it shows, and two when two checks are missing", () => {
    const list = [entry({}), entry({ role: "guest" }), entry({ pass: "variant:head" }), entry({ pass: "extra_fields", target: "own", stuck: ["role"], why: "extra fields stuck" }), entry({ action: "PUT /notes/{id}", pass: "variant:letter_case" })];
    const proof = prove(list, list);
    expect(proof.holes.map((h) => [h.action, h.entries.length])).toEqual([["GET /notes/{id}", 3], ["GET /notes/{id}", 1], ["PUT /notes/{id}", 1]]);
  });

  it("isn't a hole while it's only wrong if an unsure guess is right", () => {
    const signedOut = entry({ role: "anonymous" });
    const held = prove([signedOut], [signedOut], [guess({})]);
    expect(held.holes).toEqual([]);
    expect(held.unsettled).toMatchObject([{ about: "GET /notes/{id}", kind: "public" }]);
    // Another user changing the record is wrong whether reading it is public or not.
    const both = [signedOut, entry({ action: "PUT /notes/{id}" })];
    expect(prove(both, both, [guess({})]).holes.map((h) => h.action)).toEqual(["PUT /notes/{id}"]);
    // A sure guess, or somebody's own word, is no doubt.
    expect(prove([signedOut], [signedOut], [guess({ confidence: "high" })]).holes).toHaveLength(1);
    const staff = entry({ role: "agent" });
    expect(prove([staff], [staff], [guess({ kind: "role", about: "agent" })]).unsettled).toMatchObject([{ about: "agent", kind: "role" }]);
    const raised = entry({ role: "agent", target: "own", stuck: ["role"], pass: "extra_fields" });
    expect(prove([raised], [raised], [guess({ kind: "role", about: "agent" })]).holes).toHaveLength(1);
  });

  it("keeps what's only worth a look apart from the holes", () => {
    const e = entry({ colour: "yellow", target: "own", why: "guessable ids" });
    expect(prove([e], [e])).toMatchObject({ holes: [], dropped: [], looks: [{ action: "GET /notes/{id}" }] });
  });

  it("is for a person to judge when the app's own list shows it to everyone signed in", () => {
    const list = entry({ action: "GET /games", target: "none", leaks: ["user 2"], theirs: [{ of: "user 2", field: "games.name" }], why: "gets another account's data back" });
    const one = entry({ action: "GET /games/{id}", leaks: ["user 2"], theirs: [{ of: "user 2", field: "name" }] });
    const [file, change] = [entry({ action: "GET /games/{id}/file" }), entry({ action: "PUT /games/{id}" })];
    const all = [list, one, file, change];
    const proof = prove(all, all);
    expect(proof.unsettled.map((u) => [u.n, u.action, u.kind])).toEqual([[3, "GET /games", "shared"], [4, "GET /games/{id}", "shared"]]);
    expect(proof.holes.map((h) => [h.n, h.action])).toEqual([[1, "GET /games/{id}/file"], [2, "PUT /games/{id}"]]);
    // Without such a list, reading one is a hole. So is a list with what people keep to themselves, or for no account at all.
    expect(prove([one], [one]).holes).toHaveLength(1);
    const emails = { ...list, theirs: [{ of: "user 2", field: "games.email" }] };
    expect(prove([emails, one], [emails, one])).toMatchObject({ holes: [{}, {}], unsettled: [] });
    const out = [list, one].map((e) => entry({ ...e, role: "anonymous" }));
    expect(prove(out, out).unsettled).toEqual([]);
  });

  it("isn't that other websites may call an app they'd need the user's token for", () => {
    const why = "any website may call it with the user's credentials";
    const e = entry({ target: "none", notes: ["cors_any_origin"], why });
    expect(prove([e], [e], [], true)).toMatchObject({ holes: [], dropped: [], looks: [{ action: "GET /notes/{id}" }] });
    expect(prove([e], [e]).holes).toHaveLength(1);
    const more = entry({ notes: ["cors_any_origin"], why: `allowed on another account's record; ${why}` });
    expect(prove([more], [more], [], true).holes).toHaveLength(1);
  });
});
