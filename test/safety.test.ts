import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureTestDatabaseConfirmed, isConfirmed, NotConfirmedError } from "../src/config/confirm.js";
import { assertLocalAddress, checkLocalAddress, SafetyError } from "../src/config/safety.js";
import { tempDir } from "./helpers.js";

describe("safety lock", () => {
  it.each(["http://localhost:8000", "https://localhost", "http://127.0.0.1:3000/api", "http://[::1]:8000"])(
    "allows %s",
    (url) => expect(checkLocalAddress(url).ok).toBe(true),
  );

  it.each([
    "https://example.com",
    "http://192.168.1.10:8000",
    "http://127.0.0.2:8000",
    "http://localhost.example.com",
    "http://10.0.0.1",
    "http://0.0.0.0:8000",
    "ftp://localhost",
    "localhost:8000",
    "http://user:pw@localhost:8000",
  ])("refuses %s", (url) => expect(checkLocalAddress(url).ok).toBe(false));

  it("explains why a live site is refused", () => {
    expect(() => assertLocalAddress("https://shop.example.com")).toThrow(SafetyError);
    expect(() => assertLocalAddress("https://shop.example.com")).toThrow(/only runs against your own machine/);
  });
});

describe("test database confirmation", () => {
  const app = "http://localhost:8000";

  it("asks once, then remembers the answer", async () => {
    const dir = tempDir();
    let asked = 0;
    const ask = async () => {
      asked++;
      return "yes";
    };
    await ensureTestDatabaseConfirmed(dir, app, { interactive: true, ask });
    await ensureTestDatabaseConfirmed(dir, app, { interactive: true, ask });
    expect(asked).toBe(1);
    expect(isConfirmed(dir, app)).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "sentinly", "state.json"), "utf8"))).toEqual({
      test_database_confirmed: [app],
    });
  });

  it("stops when the answer is no, and remembers nothing", async () => {
    const dir = tempDir();
    await expect(ensureTestDatabaseConfirmed(dir, app, { interactive: true, ask: async () => "no" })).rejects.toThrow(
      NotConfirmedError,
    );
    expect(existsSync(join(dir, "sentinly", "state.json"))).toBe(false);
  });

  it("needs --yes when nobody can answer", async () => {
    const dir = tempDir();
    await expect(ensureTestDatabaseConfirmed(dir, app, { interactive: false })).rejects.toThrow(/--yes/);
    await ensureTestDatabaseConfirmed(dir, app, { interactive: false, yes: true });
    expect(isConfirmed(dir, app)).toBe(true);
  });

  it("asks again for a different app address", async () => {
    const dir = tempDir();
    await ensureTestDatabaseConfirmed(dir, app, { yes: true });
    expect(isConfirmed(dir, "http://localhost:9000")).toBe(false);
  });
});
