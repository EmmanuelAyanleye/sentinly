// Does an owner still get that same record after a fix, or only something of theirs? By where each field of
// the answer came from. e2e/contribute-checks.mjs does it with real fixes on a real app.
import { describe, expect, it } from "vitest";
import { compareReads, stillGets, withoutExposed, type Reads } from "../src/contribute/still.js";
import { ACCOUNT, gotIn, IT, Things, type GotFields } from "../src/run/things.js";
import { entry } from "./clone.js";

const mark = (run: string, n: number) => `sn-mark-${run}-user-1-w${n}`;
const email = (run: string) => `sentinly-user-1-${run}@example.com`;
/** An account with an invoice, another one, a note and a meter, as a run makes them. */
function app(run: string) {
  const things = new Things();
  const me = { id: "u1", email: email(run), name: "sentinly", role: "member" };
  things.note("user 1", ACCOUNT, me);
  const make = <S extends object, M extends object>(kind: string, id: string, sent: S, more: M = {} as M) => {
    const made = { id, user_id: "u1", ...sent, ...more };
    things.note("user 1", `${kind}/${id}`, made);
    things.note("user 1", `${kind}/${id}`, sent, true);
    return made;
  };
  const invoice = make("invoices", `7${run}`, { customer: mark(run, 1), amount: 1 }, { number: `INV-${run}-7` });
  const second = make("invoices", `8${run}`, { customer: mark(run, 2), amount: 1 }, { number: `INV-${run}-8` });
  const note = make("notes", `9${run}`, { title: mark(run, 3), text: "sentinly" });
  const meter = make("meters", "1", { count: 1 });
  const get = (json: unknown, at = `/api/invoices/${invoice.id}`, it = `invoices/${invoice.id}`) => things.in({ text: JSON.stringify(json), json }, at, "user 1", it, [`sn-mark-${run}-user-1`, email(run)]);
  return { me, invoice, second, note, meter, get, page: (text: string) => things.in({ text }, `/invoices/${invoice.id}`, "user 1", `invoices/${invoice.id}`) };
}
const [a, b, c] = [app("a1"), app("b2"), app("c3")];
type App = typeof a;
/** What the owner got in two runs before, and what they get now. */
const now = (answer: (x: App) => unknown, was: (x: App) => unknown = (x) => x.invoice) => stillGets([a.get(was(a)), b.get(was(b))], c.get(answer(c)));

describe("where a field came from", () => {
  it("is the record itself, the account, or another kind of record of theirs", () => {
    expect(a.get(a.invoice)).toMatchObject({ id: { id: true }, user_id: { id: true }, customer: { of: IT, sent: true }, number: { of: IT }, amount: { sent: true } });
    expect(a.get(a.invoice).amount!.of).toBeUndefined();
    expect(a.get(a.me)).toMatchObject({ email: { of: ACCOUNT }, name: { of: ACCOUNT } });
    expect(a.get(a.note)).toMatchObject({ title: { of: "notes" }, text: { of: "notes" } });
    expect(a.get(a.second)).toMatchObject({ customer: { of: "invoices" }, number: { of: "invoices" } });
    // Somebody who asks for no record in particular.
    expect(a.get(a.invoice, "/api/latest", "").customer).toMatchObject({ of: "invoices" });
  });

  it("is told by the record's own mark, wherever the app puts it", () => {
    expect(a.get({ data: { label: `Invoice for ${a.invoice.customer}` } })).toMatchObject({ "data.label": { of: IT } });
    // One mark isn't another that starts the same way.
    expect(a.get({ customer: `${mark("a1", 1)}2` }).customer!.of).toBeUndefined();
    expect([a.page(`<h1>${a.invoice.customer}</h1>`).page!.of, a.page("<h1>Hello</h1>").page!.of, a.page(" ").page]).toEqual([IT, undefined, undefined]);
  });

  it("isn't said when more than one thing has it, or the address does", () => {
    expect(a.get({ text: "sentinly", name: "sentinly" })).toMatchObject({ text: { of: "notes" }, name: { of: ACCOUNT } });
    const both = new Things();
    both.note("user 1", "notes/1", { title: "the same" });
    both.note("user 1", "tasks/1", { title: "the same" });
    expect(both.in({ text: "", json: { title: "the same" } }, "/notes/1", "user 1", "notes/1").title!.of).toBeUndefined();
    expect(a.get({ customer: a.invoice.customer }, `/api/invoices?q=${a.invoice.customer}`).customer).not.toHaveProperty("of");
    // Nor one without a mark.
    const parcel = new Things();
    parcel.note("user 1", "parcels/7", { zone: "north-7" }, true);
    const zone = (path: string) => parcel.in({ text: "", json: { zone: "north-7" } }, path, "user 1", "parcels/7").zone;
    expect(zone("/parcels/7")).toMatchObject({ of: IT, sent: true });
    expect(zone("/zones/north-7/parcels/7")).not.toHaveProperty("of");
    // Something the app gave it, that it's then asked for by: that's an id, whatever it's called.
    const code = new Things();
    code.note("user 1", "parcels/7", { code: "pcl-88120" });
    const by = (path: string) => code.in({ text: "", json: { code: "pcl-88120" } }, path, "user 1", "parcels/7").code;
    expect(by("/parcels/pcl-88120")).toMatchObject({ id: true, asked: true });
    expect(by("/parcels/7")).toMatchObject({ of: IT });
    expect(by("/parcels/7")).not.toHaveProperty("id");
    // Somebody else's things aren't this account's.
    expect(both.in({ text: "", json: { title: "the same" } }, "/x", "user 2", undefined).title!.of).toBeUndefined();
  });

  it("is the record's, also when the account's own page lists it", () => {
    const things = new Things();
    things.note("user 1", ACCOUNT, { email: "a@example.com", plan: "yearly", orders: [{ reference: "ORD-1001" }] });
    things.note("user 1", "orders/1", { reference: "ORD-1001" });
    expect(things.in({ text: "", json: { reference: "ORD-1001", plan: "yearly" } }, "/orders/1", "user 1", "orders/1")).toMatchObject({ reference: { of: IT }, plan: { of: ACCOUNT } });
  });

  it("knows a record's own 1 from its id, and an amount however it's written", () => {
    const got = a.get(a.meter, "/api/meters/1", "meters/1");
    expect(got).toMatchObject({ id: { id: true }, count: { sent: true } });
    const priced = new Things();
    priced.note("user 1", "orders/1", { total_amount: 1250 }, true);
    expect(priced.in({ text: "", json: { totalAmount: "1250.00" } }, "/orders/4", "user 1", "orders/1").totalAmount).toMatchObject({ of: IT, sent: true });
  });

  it("goes by the caller's own items in a list with everybody's", () => {
    const got = a.get([{ customer: "somebody else's", secret: "x" }, a.invoice], "/api/invoices", "");
    expect(got["[].customer"]).toEqual({ of: "invoices", sent: true });
    expect(got["[].secret"]).toBeUndefined();
  });

  it("only goes so far into an answer with a great many fields", () => {
    const many = a.get(Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`field_${String.fromCharCode(97 + (i % 26))}${i}`, i])));
    expect(Object.keys(many).length).toBeLessThanOrEqual(400);
    expect(Object.keys(many).length).toBeGreaterThan(0);
  });

  it("never holds a value", () => {
    expect(JSON.stringify([a.get(a.invoice), a.get(a.me), a.page(a.invoice.customer)])).not.toMatch(/sn-mark|@|INV-|sentinly/);
  });

  it("adds up over several tries", () => {
    expect(gotIn([undefined, { x: { of: IT } }, { x: {}, y: {} }])).toEqual({ x: { of: IT }, y: {} });
    expect(gotIn([undefined])).toBeUndefined();
  });
});

describe("the owner's own read, after a fix", () => {
  it("is the same with the same record in it, whatever else is", () => {
    expect(now((x) => x.invoice)).toEqual({ how: "same" });
    expect(now((x) => ({ ...x.invoice, currency: "EUR" }))).toEqual({ how: "same" });
    // Nothing was in it before either.
    expect(now(() => ({}), () => ({}))).toEqual({ how: "same" });
  });

  it.each<[string, (x: App) => unknown]>([
    ["their profile", (x) => x.me],
    ["their profile, with the id that was asked for", (x) => ({ ...x.me, id: x.invoice.id })],
    ["their notes", (x) => [x.note]],
    ["one note", (x) => x.note],
    ["a note under the invoice's names", (x) => ({ id: x.invoice.id, user_id: "u1", customer: x.note.title, amount: 1, number: "none" })],
    ["all their invoices", (x) => [x.invoice, x.second]],
    ["another invoice of theirs", (x) => ({ ...x.second, id: x.invoice.id })],
    ["a word", () => ({ ok: true })],
  ])("isn't, with %s", (_, answer) => {
    const still = now(answer);
    expect(still.how === "other" || (still.how === "partly" && still.changed.includes("customer"))).toBe(true);
  });

  it("names what's gone, and what's something else now", () => {
    const { customer: _c, ...rest } = c.invoice;
    expect(now(() => rest)).toEqual({ how: "partly", missing: ["customer"], changed: [] });
    // Also when that was all that showed which one it is.
    const plain = (x: App) => ({ id: x.invoice.id, customer: x.invoice.customer, amount: 1 });
    expect(now((x) => ({ id: x.invoice.id, amount: 1 }), plain)).toEqual({ how: "partly", missing: ["customer"], changed: [] });
    expect(now((x) => ({ ...x.invoice, amount: 0 }))).toEqual({ how: "partly", missing: [], changed: ["amount"] });
    expect(now((x) => ({ ...x.invoice, customer: "" }))).toEqual({ how: "partly", missing: ["customer"], changed: [] });
  });

  it("goes by the same answer as before when no value says whose it is, and is unsure when it isn't", () => {
    const meter = (count: number, code?: string) => () => ({ id: "x", count, live: true, ...(code ? { code } : {}) });
    expect(now(meter(40), meter(40))).toEqual({ how: "same" });
    expect(now(meter(41), meter(40))).toEqual({ how: "unsure" });
    // Another one every run, before the fix too.
    expect(now(() => ({ id: "x", code: "three" }), (x) => ({ id: "x", code: `code ${x.invoice.id}` }))).toEqual({ how: "unsure" });
    expect(now(() => ({ id: "y" }), () => ({ id: "x" }))).toEqual({ how: "unsure" });
    expect(now((x) => x.me, meter(40))).toEqual({ how: "other" });
    // One word that's the same doesn't make it the same thing, with somebody's email beside it.
    expect(now((x) => ({ live: true, email: x.me.email }), meter(40))).toEqual({ how: "other" });
    expect(now(() => ({ id: "x", live: true }), meter(40))).toEqual({ how: "partly", missing: ["count"], changed: [] });
  });

  it("doesn't take the same words for the same thing beside a field that was never there", () => {
    const [was, status] = [() => ({ id: "x", count: 40, live: true }), () => ({ id: "x", live: true, status: "on hold" })];
    expect(now(status, was)).toEqual({ how: "other" });
    expect(now(() => ({ ...was(), status: "on hold" }), was)).toEqual({ how: "unsure" });
  });

  it("only counts what was there every time", () => {
    const once = { ...a.get(a.invoice), seen: { print: "1" } };
    expect(stillGets([once, b.get(b.invoice)], c.get(c.invoice))).toEqual({ how: "same" });
  });

  it("may lose a password's salt and hash, and not a key of theirs or a file's hash", () => {
    expect(withoutExposed(["salt", "user.passwordHash", "password_changed_at", "api_key"], [])).toEqual(["password_changed_at", "api_key"]);
    expect(withoutExposed(["user.hash", "file.hash"], [], ["user.hash", "user.email", "file.hash", "file.size"])).toEqual(["file.hash"]);
    // The finding is about it.
    expect(withoutExposed(["reset_token"], [{}, { exposed: ["reset_token"] }])).toEqual([]);
  });

  it("may lose a key nobody should get", () => {
    expect(withoutExposed(["password_hash", "user.api_token", "amount"], [entry({ exposed: ["password_hash", "api_token"] })])).toEqual(["amount"]);
  });
});

/** Three records of one account in one run, as the app says they are when it makes them, and as it shows them. */
function three(run: string, make: (i: number) => object, sent: (i: number) => object, show: (made: Record<string, unknown>, i: number, all: Array<Record<string, unknown>>) => unknown): Reads {
  const things = new Things();
  things.note("user 1", ACCOUNT, { id: `u${run}`, email: email(run) });
  things.note("user 1", `notes/n${run}`, { id: `n${run}`, title: mark(run, 9) });
  const all = [0, 1, 2].map((i) => ({ id: `${run}${i}`, ...sent(i), ...make(i) }) as Record<string, unknown>);
  // The app only says the id of what it made.
  all.forEach((r, i) => (things.note("user 1", `flags/${String(r.id)}`, { id: r.id }), things.note("user 1", `flags/${String(r.id)}`, sent(i), true)));
  const fresh = all.map((r, i): GotFields | null => {
    const json = show(r, i, all);
    return json === null ? null : things.in({ text: "", json }, `/api/flags/${String(r.id)}`, "user 1", `flags/${String(r.id)}`);
  });
  return { fresh, got: fresh[0] ?? {} };
}
type Show = Parameters<typeof three>[3];

describe("each of the owner's records, read as soon as it was made", () => {
  // Nothing in it has a mark: yes or no, small numbers, ids, and two things the app sets by itself.
  const make = (run: string) => () => ({ user_id: `u${run}`, note_id: `n${run}`, paid: 0, state: "open", made_at: `2026-12-${run.charCodeAt(0) - 80}` });
  const sent = (i: number) => ({ done: i !== 1, level: 1 + i });
  const real: Show = (r) => r;
  const after = (show: Show, was: Show = real, sends: (i: number) => object = sent) => {
    const run = (name: string, s: Show) => three(name, make(name), sends, s);
    return compareReads([run("a", was), run("b", was)], [run("c", show), run("d", show)]);
  };
  const partly = (missing: string[], changed: string[]) => ({ how: "partly", missing, changed });

  it.each<[string, Show, object]>([
    ["the same ones", real, { how: "same" }],
    ["more in each", (r) => ({ ...r, more: 1 }), { how: "same" }],
    ["the first one, whichever was asked for", (_r, _i, all) => all[0], { how: "other" }],
    ["another one of theirs", (_r, i, all) => all[(i + 1) % 3], { how: "other" }],
    ["another one, under the id that was asked for", (r, i, all) => ({ ...all[(i + 1) % 3], id: r.id }), partly([], ["done", "level"])],
    ["an id nobody has", (r) => ({ ...r, id: "0000" }), partly([], ["id"])],
    ["another one's id on it", (r, i, all) => ({ ...r, id: all[(i + 1) % 3]!.id }), partly([], ["id"])],
    ["somebody else's id on it", (r) => ({ ...r, user_id: "0000" }), partly([], ["user_id"])],
    ["an id it links to that isn't theirs", (r) => ({ ...r, note_id: "0000" }), partly([], ["note_id"])],
    ["another value in what the app sets", (r) => ({ ...r, paid: 1 }), partly([], ["paid"])],
    ["another word there", (r) => ({ ...r, state: "void" }), partly([], ["state"])],
    ["nothing", () => ({}), partly(["id", "done", "level", "user_id", "note_id", "paid", "state", "made_at"], [])],
    ["the first one alone", (r, i) => (i ? null : r), { how: "some" }],
  ])("%s", (_, show, still) => {
    expect(after(show)).toEqual([still, still]);
  });

  it("goes by the id that was asked for, whatever the app calls it", () => {
    const named = (id: (r: Record<string, unknown>, i: number, all: Array<Record<string, unknown>>) => unknown): Show => (r, i, all) => ({ flagId: id(r, i, all), done: r.done, level: r.level });
    expect(after(named((r) => r.id), named((r) => r.id))[0]).toEqual({ how: "same" });
    expect(after(named((_r, i, all) => all[(i + 1) % 3]!.id), named((r) => r.id))[0]).toEqual(partly([], ["flagId"]));
  });

  it("goes by the ids where there's nothing else", () => {
    const bare = (show: Show): Show => (r, i, all) => (({ id, note_id }) => ({ id, note_id }))((show(r, i, all) ?? {}) as { id: unknown; note_id: unknown });
    const none = () => ({});
    expect(after(bare(real), bare(real), none)).toEqual([{ how: "same" }, { how: "same" }]);
    expect(after((r) => ({ id: r.id }), bare(real), none)[0]).toEqual(partly(["note_id"], []));
    expect(after(bare((_r, i, all) => all[(i + 1) % 3]), bare(real), none)[0]).toEqual({ how: "other" });
  });

  it("can't tell when all of theirs look the same, and can when one number differs", () => {
    const word: Show = (r) => ({ done: r.done, level: r.level });
    const alike = () => ({ done: true, level: 1 });
    expect(after(word, word, alike)).toEqual([{ how: "unsure" }, { how: "unsure" }]);
    expect(after(word, word)).toEqual([{ how: "same" }, { how: "same" }]);
    expect(after((r, i, all) => word(all[(i + 1) % 3]!, i, all), word)[0]!.how).not.toBe("same");
  });

  it("doesn't take the date, or what the app picks by itself, for a changed value", () => {
    expect(after((r) => ({ ...r, made_at: "2027-01-02" }))[0]).toEqual({ how: "same" });
    // Tested today and yesterday, and fixed tomorrow.
    const on = (day: string): Show => (r) => ({ ...r, made_at: undefined, day, shown: `on ${day}` });
    expect(after(on("2026-12-31"), on("2026-12-30"))[0]).toEqual({ how: "same" });
    // It came out the same twice, by chance. Now it doesn't, not even from one run to the next.
    let n = 0;
    expect(after((r) => ({ ...r, state: `pick ${n++}` }))[0]).toEqual({ how: "same" });
    const runs = [three("a", make("a"), sent, real), three("b", make("b"), sent, real)];
    // One run isn't enough to say so either.
    expect(compareReads(runs, [three("c", make("c"), sent, (r) => ({ ...r, paid: 1 }))])).toEqual([{ how: "same" }]);
    // For what Sentinly saved there itself, it is.
    expect(compareReads(runs, [three("c", make("c"), sent, (r, i, all) => ({ ...r, level: all[(i + 1) % 3]!.level }))])).toEqual([partly([], ["level"])]);
    expect(compareReads([{}, {}], [{}])).toEqual([undefined]);
  });
});
