import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Removes the folders the tests make, also after a test that failed.
    globalSetup: ["test/temp.ts"],
    // Many tests run a whole map against a small app: 2 to 3 seconds, and more on a busy machine.
    testTimeout: 20_000,
    // A developer's own key isn't for these.
    env: { SENTINLY_AI_KEY: "", SENTINLY_AI_URL: "", SENTINLY_AI_MODEL: "" },
  },
});
