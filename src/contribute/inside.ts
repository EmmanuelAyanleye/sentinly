// What Sentinly runs inside a container: a test of the repo that's there, or the gateway its packages
// install through. Bundled into one file (scripts/bundle-inside.mjs), so nothing else has to go in.
import { createInterface } from "node:readline";
import { startGateway, startRelay } from "./gateway.js";
import { CantStartError } from "../commands/auto.js";
import { tryBackend, type BackendInput } from "../firebase/backend.js";
import { redact } from "../secrets.js";
import { testHere, type TestInput } from "./test.js";

/** What it says on the way out, one JSON object on a line, after a mark only this run knows. */
export type Said = { type: "log" | "detail"; line: string } | { type: "ask"; question: string } | { type: "done"; tested: unknown } | { type: "ran"; cases: unknown } | { type: "failed"; message: string; known: boolean; start?: true };

async function test(backend: boolean): Promise<void> {
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const next = async (): Promise<Record<string, unknown>> => JSON.parse(((await lines.next()).value as string | undefined) ?? "{}") as Record<string, unknown>;
  const { mark, input } = (await next()) as { mark: string; input: unknown };
  const say = (said: Said) => new Promise<void>((ok) => process.stdout.write(`${mark}${JSON.stringify(said)}\n`, () => ok()));
  try {
    if (backend) {
      const cases = await tryBackend(process.cwd(), input as BackendInput, (line) => void say({ type: "detail", line }));
      await say({ type: "ran", cases: JSON.parse(redact(JSON.stringify(cases))) as unknown });
      process.exit(0);
    }
    const tested = await testHere(process.cwd(), input as TestInput, {
      log: (line) => void say({ type: "log", line }),
      detail: (line) => void say({ type: "detail", line }),
      ask: async (question) => {
        await say({ type: "ask", question });
        return String((await next()).answer ?? "");
      },
    });
    // The config is for the second run, and has to stay as it is. The rest is what gets read.
    const { config, ...rest } = tested;
    await say({ type: "done", tested: { ...(JSON.parse(redact(JSON.stringify(rest))) as object), config } });
  } catch (err) {
    // Errors made to be read say so themselves. Anything else is ours.
    await say({ type: "failed", message: redact(String((err as Error).message ?? err)), known: err instanceof Error && err.constructor !== Error && !/^(Type|Reference|Range|Syntax)Error$/.test(err.name), ...(err instanceof CantStartError ? { start: true as const } : {}) });
  }
  process.exit(0);
}

if (process.argv[2] === "gateway") void startGateway();
else if (process.argv[2] === "relay") void startRelay();
else void test(process.argv[2] === "backend");
