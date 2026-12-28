// What people may do to the fields of a record of their own: take out one the rules protect, choose it at the
// start, put in one nobody named, or leave out what the app always sends. And lists of people in a record.
import { describe, expect, it, vi } from "vitest";
import { runAuto } from "../src/commands/auto.js";
import { groupFindings, together } from "../src/report/findings.js";
import { ruleSentence } from "../src/report/hints.js";
import { FakeEmulator, inRules, tryRules } from "./fake-emulator.js";
import { tempDir } from "./helpers.js";

vi.mock("../src/firebase/emulator.js", async (load) => ({
  ...(await load<typeof import("../src/firebase/emulator.js")>()),
  findTools: async () => ({ firebase: "firebase", version: "15.0.0" }),
  startEmulator: async (rules: string) => Object.assign(new FakeEmulator(rules), { stop: async () => {} }),
}));

const OLD = "resource.data";
const NEW = "request.resource.data";
const MINE = `${OLD}.owner == request.auth.uid`;
const DIFF = `${NEW}.diff(${OLD}).affectedKeys()`;

async function look(dir: string) {
  const o = await runAuto({ cwd: dir, env: {}, yes: true });
  const { entries } = o.map!.written.lock;
  const of = (colour: string) => {
    const found = groupFindings(entries.filter((e) => e.colour === colour));
    return { said: found.map((l) => ruleSentence(l)).sort(), fixes: found.map((l) => together(l).rule!.fix), rules: found.map((l) => together(l).rule!) };
  };
  return { red: of("red"), yellow: of("yellow"), entries, o };
}
const app = (fields: string) => ({ "app.js": `import { addDoc, collection } from "firebase/firestore";\nexport const add = (db, user, title) => addDoc(collection(db, "posts"), { ${fields} });\n` });
const run = (body: string, fields = "title, owner: user.uid") => look(tempDir({ "firestore.rules": inRules(body), ...app(fields) }));
const line = (fix: string) => /allow (?:create|update)[^;]*;/.exec(fix)?.[0];
/** Adding one takes everything the app sends, and nothing else. */
const CREATE = `allow create: if ${NEW}.owner == request.auth.uid && ${NEW}.keys().hasAll(['title', 'owner']) && ${NEW}.keys().hasOnly(['title', 'owner']);`;
const posts = (update: string, create = CREATE) => `match /posts/{p} { allow read, delete: if ${MINE}; ${create} ${update} }`;
const only = (fields: string) => `${DIFF}.hasOnly([${fields}])`;

describe("what's said about the parts nobody got in by", () => {
  const items = (ask: string, more = "") => tryRules(inRules(`match /items/{id} { allow read, write: if ${MINE} || (request.auth != null && ${ask}); allow create: if ${NEW}.owner == request.auth.uid; ${more} }`));

  it("shows a whole condition, however long, with all its brackets", async () => {
    const long = `((${Array.from({ length: 12 }, (_, i) => `(${OLD}.field${i} + ${i})`).join(" * ")}) == (${OLD}.c - (${OLD}.d + 41)))`;
    expect(long.length).toBeGreaterThan(300);
    expect((await items(long)).halves[0]).toContain(long.slice(1, -1));
  });

  it("says how many more there are when it doesn't show them all", async () => {
    const all = Array.from({ length: 5 }, (_, i) => `${OLD}.a${i} * 2 + ${OLD}.b == ${i}1`).join(" || ");
    expect((await items(`(${all})`)).halves[0]).toMatch(/, and on \d more like these,/);
  });
});
