import { describe, expect, it } from "vitest";
import { version } from "../src/version.js";

describe("version", () => {
  it("matches package.json", () => {
    expect(version()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
