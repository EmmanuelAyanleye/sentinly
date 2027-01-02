import { describe, expect, it } from "vitest";
import { commentBody } from "../action/comment.mjs";
import { actionsFromHar } from "../src/actions/har.js";
import { loadConfig } from "../src/config/load.js";
import { minimalConfig, tempDir } from "./helpers.js";

const entry = (id: string, colour: string, extra: Record<string, unknown> = {}) => ({ id, colour, action: "GET /api/bookings/{id}", role: "customer", ...extra });

describe("the Action's pull request comment", () => {
  it("lists the changes, worst first, with what to do next", () => {
    const body = commentBody(
      {
        changes: [
          { kind: "added", entry: entry("e1", "green"), sentence: "A customer reads their own booking" },
          { kind: "changed", entry: entry("e2", "red"), before: entry("e2", "green"), sentence: "A customer | reads another customer's booking" },
        ],
        open: [{ ...entry("e3", "red"), sentence: "Signed out cancels a booking" }],
        fixed: [],
      },
      "1",
    );
    expect(body.startsWith("<!-- sentinly-check -->")).toBe(true);
    expect(body).toContain("### Sentinly: 2 changes in who can do what");
    const rows = body.split("\n").filter((l) => l.startsWith("| Changed") || l.startsWith("| New"));
    expect(rows[0]).toBe("| Changed | 🟢 green → 🔴 red | A customer \\| reads another customer's booking | `e2` |");
    expect(rows[1]).toContain("| New | 🟢 green |");
    expect(body).toContain("**Still marked wrong (1):**");
    expect(body).toContain("npx sentinly approve <id>");
  });

  it("says when nothing changed, and when Sentinly couldn't run", () => {
    expect(commentBody({ changes: [], open: [], fixed: [] }, "0")).toContain("no changes in who can do what");
    expect(commentBody({ ok: false, error: "sentinly.lock has a merge conflict" }, "2")).toContain("sentinly.lock has a merge conflict");
    expect(commentBody(undefined, "2")).toContain("couldn't check this pull request");
    // An empty list isn't a clean one when nobody can say whose account was whose.
    for (const open of [[], [{ id: "e1", action: "GET /me" }]]) expect(commentBody({ changes: [], open, fixed: [], unsure: ["Sentinly can't tell."] }, "0")).toContain("\n\n**Not sure:** Sentinly can't tell.\n");
    expect(commentBody({ changes: [], open: [], fixed: [] }, "0")).not.toContain("Not sure");
  });

  it("says that the app stopped, with changes and without", () => {
    const gone = "GET /me got no answer within 10 seconds, and nothing after it got an answer either";
    expect(commentBody({ changes: [], open: [], fixed: [], gone }, "2")).toContain(`The app stopped answering before the end, so not everything was checked: ${gone}.`);
    expect(commentBody({ changes: [], open: [{ id: "e1", action: "GET /me" }], fixed: [], gone }, "1")).toContain(`so not everything was checked: ${gone}.`);
  });
});

describe("--url", () => {
  it("replaces app.url for the run, and the local-only check still applies", () => {
    const dir = tempDir({ "sentinly.yml": minimalConfig("http://localhost:8000") });
    expect(loadConfig("sentinly.yml", dir, { SENTINLY_URL: "http://127.0.0.1:9000" }).config.app.url).toBe("http://127.0.0.1:9000");
    expect(loadConfig("sentinly.yml", dir, {}).config.app.url).toBe("http://localhost:8000");
  });

  it("still takes a browser recording made on the config's own address", () => {
    const har = { log: { entries: [{ request: { method: "PATCH", url: "http://localhost:8000/api/me", postData: { mimeType: "application/json", text: '{"name":"x"}' } } }] } };
    const recorded = actionsFromHar(har.log.entries as never, "http://127.0.0.1:9000", "http://localhost:8000");
    expect(recorded.map((a) => a.key)).toEqual(["PATCH /api/me"]);
    expect(actionsFromHar(har.log.entries as never, "http://127.0.0.1:9000")).toEqual([]);
    const dir = tempDir({ "sentinly.yml": minimalConfig("http://localhost:8000") });
    expect(loadConfig("sentinly.yml", dir, { SENTINLY_URL: "http://127.0.0.1:9000" }).urlInFile).toBe("http://localhost:8000");
  });

  it("names new routes that weren't tried, and doesn't call that no changes", () => {
    const body = commentBody({ changes: [], open: [], fixed: [], untried: [{ action: "POST /invites", reason: "nothing says what to send with it" }] }, "1");
    expect(body).toContain("1 new route not tried");
    expect(body).toContain("- `POST /invites`: nothing says what to send with it");
    expect(body).not.toContain("no changes");
  });
});
