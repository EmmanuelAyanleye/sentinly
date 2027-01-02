// An edit that sends what the record already has. It changes nothing, so nobody could tell a hole from an app that checks.
import { describe, expect, it } from "vitest";
import { otherValues } from "../src/actions/other-values.js";
import { runAuto } from "../src/commands/auto.js";
import { ROUTER_MAIN, smallApp } from "./small-app.js";

/** Bookings with a date and a number of seats, and no free text. `check` is what it asks before an edit. */
const BOOKINGS = (check: string, save = "Object.assign(b, { date: req.body.date, seats: req.body.seats });", fields = "date, seats") => `
const bookings = [];
const good = (b) => /^\\d{4}-\\d\\d-\\d\\d$/.test(b.date ?? "") && Number.isInteger(b.seats) && b.seats > 0 && b.seats < 9;
app.post("/bookings", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { ${fields} } = req.body;
  if (!good(req.body)) return res.json(400, { error: "date and seats are required" });
  const b = { id: bookings.length + 1, user_id: req.user.id, ${fields} };
  bookings.push(b);
  res.json(201, b);
});
app.get("/bookings/:id", (req, res) => {
  const b = bookings.find((x) => x.id === Number(req.params.id) && x.user_id === req.user?.id);
  return b ? res.json(200, b) : res.json(404, {});
});
app.patch("/bookings/:id", (req, res) => {
  if (!req.user) return res.json(401, {});
  const b = bookings.find((x) => x.id === Number(req.params.id));
  if (!b || !(${check})) return res.json(404, {});
  if (!good(req.body)) return res.json(400, { error: "date and seats are required" });
  ${save}
  res.json(200, { ok: true });
});
`;
async function edits(app: string) {
  const out = await runAuto({ cwd: smallApp(ROUTER_MAIN(app)), env: {}, yes: true });
  return out.map!.written.lock.entries.filter((e) => e.action === "PATCH /bookings/{id}" && e.pass === "main");
}

describe("an edit that sends what's already there", () => {
  it("is a hole when anybody's booking can be changed", async () => {
    const entries = await edits(BOOKINGS("true"));
    expect(entries.find((e) => e.target === "other")).toMatchObject({ colour: "red", result: "allowed", readBack: "changed", why: "allowed on another account's record" });
    expect(entries.find((e) => e.target === "own")).toMatchObject({ colour: "green", readBack: "changed" });
  });
  it("is fine when the app checks whose it is", async () => {
    const entries = await edits(BOOKINGS("b.user_id === req.user.id"));
    expect(entries.filter((e) => e.colour === "red" || e.colour === "yellow")).toEqual([]);
    expect(entries.find((e) => e.target === "other")).toMatchObject({ colour: "green", result: "denied" });
  });
  it("is still unclear when it says yes and changes nothing for anybody else", async () => {
    const entries = await edits(BOOKINGS("true", "if (b.user_id === req.user.id) Object.assign(b, { date: req.body.date, seats: req.body.seats });"));
    expect(entries.find((e) => e.target === "other")).toMatchObject({ colour: "yellow", why: "unclear: answered 2xx but nothing changed" });
  });
});

describe("other values for an edit", () => {
  it("changes one thing at a time, numbers before days and text", () => {
    expect(otherValues({ seats: 2, day: "{in_25_days}", note: "hello" }).map((b) => JSON.stringify(b))).toEqual([
      `{"seats":3,"day":"{in_25_days}","note":"hello"}`,
      `{"seats":1,"day":"{in_25_days}","note":"hello"}`,
      ...[6, 1, 80, 170, 300].map((n) => `{"seats":2,"day":"{in_${n}_days}","note":"hello"}`),
      `{"seats":2,"day":"{in_25_days}","note":"hello 2"}`,
    ]);
  });
  it("takes another one of the choices, where there are some", () => {
    expect(otherValues({ size: "small", warm: true }, { properties: { size: { enum: ["small", "big"] } } })).toEqual([{ size: "small", warm: false }, { size: "big", warm: true }]);
  });
  it("leaves ids, rights and accounts alone", () => {
    expect(otherValues({ id: 1, room_id: 4, roomId: 4, user: 3, role: "member", is_admin: false, email: "a@example.com", text: "{marker}" })).toEqual([]);
    expect(otherValues(undefined)).toEqual([]);
  });
});
