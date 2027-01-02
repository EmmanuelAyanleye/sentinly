// What somebody signed out can send to an address whose name only says the app is up.
import { describe, expect, it } from "vitest";
import { runAuto } from "../src/commands/auto.js";
import { TASKS, smallApp } from "./small-app.js";

async function first(route: string) {
  const out = await runAuto({ cwd: smallApp(TASKS("", `${route}\nserver.listen(process.env.PORT ?? 3000)`)), env: {}, yes: true });
  return out.map!.written.lock.entries.filter((e) => e.colour === "red" && e.role === "anonymous").map((e) => e.action);
}

describe("a write to /health or /ping by somebody signed out", () => {
  it.each(["delete /health", "post /health", "patch /ping", "post /api/ping"])("is a hole: %s", async (route) => {
    const [method, path] = route.split(" ");
    expect(await first(`app.${method}("${path}", (req, res) => { tasks.length = 0; res.json(200, { ok: true }); });`)).toEqual([`${method!.toUpperCase()} ${path}`]);
  });
  it("and reading it isn't", async () => {
    expect(await first(`app.get("/ping", (req, res) => res.json(200, { ok: true }));`)).toEqual([]);
  });
});
