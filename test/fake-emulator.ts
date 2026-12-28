// Stands in for Firebase's emulator in the tests, so they need no Java: documents in memory, and the
// project's rules worked out by Sentinly's own reader. e2e/firebase-checks.mjs does it with the real one.
import { peopleOf, RulesRun, type Tries } from "../src/firebase/run.js";
import { readCode } from "../src/firebase/code.js";
import { envOf, modelOf, rulesFor, type Model } from "../src/firebase/model.js";
import { readRules, type Rules } from "../src/firebase/rules.js";
import { copyData, holds, sameValue, Time, isData, type Data, type State, type V } from "../src/firebase/solve.js";
import type { Answer, Asker, Emulator, Filter, Write } from "../src/firebase/emulator.js";

const answer = (status: number, body: unknown = {}): Answer => ({ status, text: JSON.stringify(body), json: body });
const stored = (v: V): V => (v instanceof Time ? new Time(v.now ? Date.now() : v.ms) : Array.isArray(v) ? v.map(stored) : isData(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stored(x)])) : v);

export class FakeEmulator {
  readonly docs: Record<string, Data | null> = {};
  private rules: Rules;
  /** `really` answers for a condition Sentinly's reader can't work out, which the real emulator can. */
  constructor(text: string, private readonly really: (st: State) => boolean = () => false) {
    this.rules = readRules(text);
  }
  private allows(op: State["op"], path: string, as: Asker, fresh: Data | null = null, limit = 10): boolean {
    if (as === "admin") return true;
    const st = { op, ...(as ? { me: as } : {}), path, old: this.docs[path] ?? null, fresh, docs: this.docs, limit };
    return rulesFor(this.rules, op, path.split("/")).some(({ allow, vars }) => holds(allow.condition, envOf(allow), { ...st, vars }) ?? this.really({ ...st, vars }));
  }
  private shown = (path: string) => ({ name: `projects/demo/databases/(default)/documents/${path}`, fields: this.docs[path] });

  async get(path: string, as: Asker): Promise<Answer> {
    if (!this.allows("get", path, as)) return answer(403);
    return this.docs[path] ? answer(200, this.shown(path)) : answer(404);
  }
  async write(writes: Write[], as: Asker): Promise<Answer> {
    for (const w of writes) {
      const path = "set" in w ? w.set : w.remove;
      const there = Boolean(this.docs[path]);
      if (!this.allows("set" in w ? (there ? "update" : "create") : "delete", path, as, "set" in w ? w.data : null)) return answer(403);
      if (w.when !== undefined && (w.when === "there") !== there) return answer(409);
    }
    for (const w of writes) this.docs["set" in w ? w.set : w.remove] = "set" in w ? (stored(copyData(w.data)) as Data) : null;
    return answer(200);
  }
  async list(collection: string, filters: Filter[], limit: number, as: Asker): Promise<Answer> {
    const at = (d: Data, path: string[]) => path.reduce<V | undefined>((v, k) => (isData(v) ? v[k] : undefined), d);
    const found = Object.keys(this.docs).filter((p) => {
      const d = this.docs[p];
      if (!d || p.slice(0, p.lastIndexOf("/")) !== collection) return false;
      return filters.every((f) => {
        const v = at(d, f.field);
        return v !== undefined && (f.holds ? Array.isArray(v) && v.some((x) => sameValue(x, f.value)) : sameValue(v, f.value));
      });
    });
    if (!found.every((p) => this.allows("list", p, as, null, limit)) || (!found.length && !this.allows("list", `${collection}/none`, as, null, limit))) return answer(403);
    return answer(200, found.slice(0, limit).map((p) => ({ document: this.shown(p) })));
  }
  async useRules(): Promise<string[]> {
    return [];
  }
  async madeTrue(): Promise<Array<{ at: number; end: number }>> {
    return [];
  }
}

export const inRules = (body: string): string => `rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n${body}\n  }\n}\n`;

export function modelFrom(rules: string, code: Record<string, string> = {}): Model {
  const files = new Map(Object.entries(code));
  return modelOf(readRules(rules), readCode(files), files);
}

/** Everything a run finds, with nothing but the rules and the code to go on. */
export async function tryRules(rules: string, code: Record<string, string> = {}, staff: string[] = ["admin"], really?: (st: State) => boolean): Promise<Tries & { model: Model; emulator: FakeEmulator }> {
  const model = modelFrom(rules, code);
  const emulator = new FakeEmulator(rules, really);
  const run = new RulesRun({ rulesText: rules, file: "firestore.rules", model, roles: model.kinds.map((k) => k.name), staff, emulator: emulator as unknown as Emulator, scope: {}, log: () => {} });
  return { ...(await run.run()), model, emulator };
}
export { peopleOf };
