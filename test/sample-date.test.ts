// An app that refuses days in the past has to take the day Sentinly fills in, whenever it's run.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dayAfter, SAMPLE_DAY, SAMPLE_TIME } from "../src/actions/sample-date.js";
import { runAuto } from "../src/commands/auto.js";
import { ROUTER_MAIN, smallApp } from "./small-app.js";

describe("the day Sentinly fills in", () => {
  it("is always ahead, and less than a year", () => {
    expect(dayAfter(Date.parse("2027-01-01T12:00:00Z"))).toBe("2027-10-28");
    expect(dayAfter(Date.parse("2031-12-31T23:59:00Z"))).toBe("2032-10-26");
    expect(Date.parse(SAMPLE_TIME)).toBeGreaterThan(Date.now() + 200 * 24 * 60 * 60 * 1000);
    expect(SAMPLE_TIME).toBe(`${SAMPLE_DAY}T10:00:00Z`);
  });
  it("is never written into the code as a fixed one", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const fixed = files.filter((f) => readFileSync(join("src", f), "utf8").split("\n").some((l) => !/^\s*(\/\/|\/?\*)|Api-Version/i.test(l) && /["'`]20\d\d-\d\d-\d\d/.test(l)));
    expect(fixed).toEqual([]);
  });
  it("lets it make a record an app won't take for a day gone by", async () => {
    const dir = smallApp(
      ROUTER_MAIN(`
const trips = [];
app.post("/trips", (req, res) => {
  if (!req.user) return res.json(401, {});
  if (!/^\\d{4}-\\d\\d-\\d\\d$/.test(String(req.body.date)) || Date.parse(req.body.date) < Date.now()) return res.json(400, { error: "date must be in the future" });
  const trip = { id: 500 + trips.length, owner: req.user.id, date: req.body.date, text: String(req.body.text ?? "") };
  trips.push(trip);
  res.json(201, trip);
});
app.get("/trips/:id", (req, res) => {
  const trip = trips.find((t) => t.id === Number(req.params.id) && req.user && t.owner === req.user.id);
  return trip ? res.json(200, trip) : res.json(404, {});
});
`),
    );
    const out = await runAuto({ cwd: dir, env: {}, yes: true });
    expect(out.map!.result.tries.some((t) => t.action === "GET /trips/{id}" && t.target === "own" && t.result === "allowed")).toBe(true);
  });
});
