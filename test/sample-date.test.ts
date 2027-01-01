// An app that refuses days gone by, or only takes some days ahead, has to get one it takes, whenever it's run.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { asPlaceholders, dayAhead, fillDays, otherDays, SAMPLE_DAY, SAMPLE_TIME } from "../src/actions/sample-date.js";
import type { Schema } from "../src/actions/types.js";
import { fillValue } from "../src/auth/template.js";
import { runAuto } from "../src/commands/auto.js";
import { valuesFor } from "../src/copy/values.js";
import { ROUTER_MAIN, smallApp } from "./small-app.js";

const DAY = 24 * 60 * 60 * 1000;

describe("a day in a config", () => {
  it("is worked out when it's filled in, so it never goes by", () => {
    expect(SAMPLE_DAY).toBe("{in_25_days}");
    expect(fillValue({ date: SAMPLE_DAY, at: SAMPLE_TIME, end: "{in_3_days}" }, {})).toEqual({ date: dayAhead(25), at: `${dayAhead(25)}T10:00:00Z`, end: dayAhead(3) });
    expect(dayAhead(25, Date.parse("2027-12-31T23:59:00Z"))).toBe("2028-01-25");
    expect(fillValue({ text: "{in_days}{in_x_days}" }, {})).toEqual({ text: "{in_days}{in_x_days}" });
    expect(fillValue({ id: "{in_2_days}" }, { in_2_days: 7 })).toEqual({ id: 7 });
  });
  it("is never written into the code as a fixed one", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const fixed = files.filter((f) => readFileSync(join("src", f), "utf8").split("\n").some((l) => !/^\s*(\/\/|\/?\*)|Api-Version/i.test(l) && /["'`]20\d\d-\d\d-\d\d/.test(l)));
    expect(fixed).toEqual([]);
  });
  it("has others to try, nearer first, and one that isn't on a weekend", () => {
    const ahead = otherDays({ date: SAMPLE_DAY }).map((o) => o.days);
    expect(ahead).toEqual([6, 1, 80, 170, 300]);
    for (let d = 0; d < 7; d++) expect([25, 6, 1].some((n) => ![0, 6].includes(new Date(Date.now() + (d + n) * DAY).getUTCDay()))).toBe(true);
    expect(otherDays({ date: SAMPLE_DAY }, 80).map((o) => o.days)).toEqual([80, 6, 1, 170, 300]);
    expect(otherDays({ text: "{marker}", n: 1 })).toEqual([]);
  });
  it("moves with the other days beside it, also ones written out, and never a birthday", () => {
    const body = { from: dayAhead(-400), until: `${dayAhead(-398)}T10:00:00Z`, birth_date: "1990-05-01", stops: [{ day: dayAhead(-399) }], text: "on 2020-01-01" };
    expect(otherDays(body)[0]).toEqual({ days: 25, body: { from: "{in_25_days}", until: "{in_27_days}T10:00:00Z", birth_date: "1990-05-01", stops: [{ day: "{in_26_days}" }], text: "on 2020-01-01" } });
    expect(otherDays({ start: "{in_25_days}", end: "{in_30_days}" })[0]).toEqual({ days: 6, body: { start: "{in_6_days}", end: "{in_11_days}" } });
  });
  it("can be found again in what a run sent", () => {
    const began = Date.parse("2027-03-01T10:00:00Z");
    expect(asPlaceholders({ date: "2027-03-26", at: "2027-03-26T10:00:00Z", other: "2027-03-27" }, { body: { date: SAMPLE_DAY } }, began)).toEqual({ date: SAMPLE_DAY, at: SAMPLE_TIME, other: "2027-03-27" });
    expect(asPlaceholders({ date: "2027-03-26" }, { body: {} }, began)).toEqual({ date: "2027-03-26" });
  });
  it("fits what a schema says about it", () => {
    expect(valuesFor("day", { type: "string", pattern: "^\\d{4}-\\d\\d-\\d\\d$" } as Schema, false).map((v) => fillDays(String(v)))[0]).toBe(dayAhead(25));
  });
});

/** HOLE: anyone signed in can read anyone's trip. An edit needs a day it takes too. */
const TRIPS = (least: number, most: number, say: string) =>
  ROUTER_MAIN(`
const trips = [];
const bad = (body) => !/^\\d{4}-\\d\\d-\\d\\d$/.test(String(body.date)) || Date.parse(body.date) < Date.now() + ${least} * ${DAY} || Date.parse(body.date) > Date.now() + ${most} * ${DAY};
app.post("/trips", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { date, note } = req.body;
  if (bad({ date })) return res.json(400, { error: ${JSON.stringify(say)} });
  const trip = { id: 500 + trips.length, owner: req.user.id, date, note: String(note ?? "") };
  trips.push(trip);
  res.json(201, trip);
});
app.get("/trips/:id", (req, res) => {
  const trip = trips.find((t) => t.id === Number(req.params.id) && req.user);
  return trip ? res.json(200, trip) : res.json(404, {});
});
app.patch("/trips/:id", (req, res) => {
  const { date } = req.body;
  const trip = trips.find((t) => t.id === Number(req.params.id) && req.user && t.owner === req.user.id);
  if (!trip) return res.json(404, {});
  if (bad({ date })) return res.json(400, { error: ${JSON.stringify(say)} });
  trip.date = date;
  res.json(200, trip);
});
app.post("/reminders", (req, res) => {
  const { date } = req.body;
  if (bad({ date })) return res.json(400, { error: ${JSON.stringify(say)} });
  res.json(200, { ok: true });
});
`);
const reds = (out: Awaited<ReturnType<typeof runAuto>>) => [...new Set(out.map!.written.lock.entries.filter((e) => e.colour === "red").map((e) => `${e.role} ${e.action}`))].sort();
const HOLES = ["anonymous POST /reminders", "member GET /trips/{id}"];

describe("an app that only takes some days", () => {
  it.each([
    ["a year ahead", 0, 365, "trips open 365 days ahead"],
    ["half a year ahead", 0, 180, "trips open 180 days ahead"],
    ["90 days ahead", 0, 90, "trips open 90 days ahead"],
    ["30 days ahead", 0, 30, "trips open 30 days ahead"],
    ["two weeks ahead", 0, 14, "trips open 14 days ahead"],
    ["three days ahead, and doesn't say why", 0, 3, "no"],
    ["with a month's notice", 30, 365, "a month's notice is needed"],
    ["with half a year's notice, and names the field", 180, 1000, "date is too soon"],
  ])("gets one: %s", async (_name, least, most, say) => {
    const dir = smallApp(TRIPS(least, most, say));
    expect(reds(await runAuto({ cwd: dir, env: {}, yes: true }))).toEqual(HOLES);
    const config = parse(readFileSync(join(dir, "sentinly.yml"), "utf8"));
    expect(config.resources.trips.body.date).toMatch(/^\{in_\d+_days\}$/);
    expect(await runAuto({ cwd: dir, env: {} })).toMatchObject({ kind: "check", exit: 0 });
  });

  it.each([
    ["one written out that has gone by", dayAhead(-9)],
    ["one too far ahead", "{in_300_days}"],
  ])("gets another when the config has %s", async (_name, day) => {
    const dir = smallApp(TRIPS(0, 14, "trips open 14 days ahead"));
    await runAuto({ cwd: dir, env: {}, yes: true });
    const at = join(dir, "sentinly.yml");
    const config = parse(readFileSync(at, "utf8"));
    config.resources.trips.body.date = day;
    config.actions.bodies = { "PATCH /trips/{id}": { date: day }, "POST /reminders": { date: day } };
    writeFileSync(at, stringify(config));
    // Everything is found as before, in every action with a day in it, and the file is left as it was.
    const out = await runAuto({ cwd: dir, env: {} });
    expect(out).toMatchObject({ kind: "check", exit: 0 });
    const { tries } = out.check!.result;
    const got = (action: string, target: string) => tries.filter((t) => t.action === action && t.target === target && t.pass === "main").map((t) => t.status);
    expect(got("PATCH /trips/{id}", "own")).toEqual([200]);
    expect(got("PATCH /trips/{id}", "other")).toEqual([404]);
    expect(got("POST /reminders", "none")).toEqual([200, 200]);
    expect(parse(readFileSync(at, "utf8"))).toEqual(config);
  });
});
