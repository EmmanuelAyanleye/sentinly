// Reads a firestore.rules file: its match blocks, allow statements, functions and comments. The
// emulator decides what the rules allow. This is only for knowing what to try, and for saying which
// rule let something through.

export type Expr = { at: number; end: number; /** Where the brackets around it are, when it has some. */ paren?: [number, number] } & (
  | { k: "lit"; v: string | number | boolean | null }
  | { k: "id"; name: string }
  | { k: "get"; of: Expr; name: string }
  | { k: "idx"; of: Expr; i: Expr }
  | { k: "slice"; of: Expr; from?: Expr; to?: Expr }
  | { k: "call"; fn: Expr; args: Expr[] }
  | { k: "un"; op: "!" | "-"; e: Expr }
  | { k: "bin"; op: BinOp; a: Expr; b: Expr }
  | { k: "is"; e: Expr; type: string }
  | { k: "if"; c: Expr; t: Expr; e: Expr }
  | { k: "list"; items: Expr[] }
  | { k: "map"; entries: Array<{ key: Expr; value: Expr }> }
  | { k: "path"; parts: Array<string | Expr>; /** Where in the file each part starts. */ starts: number[] }
);
export type BinOp = "||" | "&&" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "+" | "-" | "*" | "/" | "%";

export interface RulesFunction {
  name: string;
  params: string[];
  lets: Array<{ name: string; value: Expr }>;
  result: Expr;
}

export type Segment = { lit: string } | { name: string; rest?: true };
export type Op = "get" | "list" | "create" | "update" | "delete";
export const OPS: Op[] = ["get", "list", "create", "update", "delete"];

export interface Allow {
  ops: Op[];
  /** As written: read, or get, list. */
  said: string;
  /** Missing for "allow read;", which allows everybody. */
  condition?: Expr;
  /** The whole path it's for, from the database's root. */
  path: Segment[];
  /** Functions it can call, the nearest ones first. */
  scope: Scope;
  line: number;
  /** The statement on one line. */
  text: string;
  /** Where it is in the file. */
  span: [number, number];
  /** Comments right above it, on it, and above the match block it's in, nearest first. */
  comments: string[];
}

export interface Scope {
  functions: Map<string, RulesFunction>;
  parent?: Scope;
}

/** A secret in the rules, and what's shown in its place. */
export interface Secret {
  value: string;
  as: string;
}

export interface Rules {
  text: string;
  allows: Allow[];
  /** A part of the file on one line, without its comments, and with other words in some places. */
  quote: (at: number, end: number, instead?: Instead[]) => string;
  /** Passwords and keys written in the rules, longest first. */
  secrets: Secret[];
}
type Instead = { at: number; end: number; as: string };

/** The rules can't be read. The message says where. */
export class RulesError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(message);
  }
}

const READ: Op[] = ["get", "list"];
const WRITE: Op[] = ["create", "update", "delete"];
const LEVELS: BinOp[][] = [["||"], ["&&"], ["==", "!="], ["<=", ">=", "<", ">", "in"], ["+", "-"], ["*", "/", "%"]];

interface Comment {
  at: number;
  end: number;
  text: string;
}

export const lineAt = (text: string, at: number): number => text.slice(0, at).split("\n").length;
export const sayPath = (path: Segment[]): string => `/${path.map((s) => ("lit" in s ? s.lit : `{${s.name}${s.rest ? "=**" : ""}}`)).join("/")}`;

/** How many brackets in brackets a file may have. More than anybody writes, and few enough to read. */
const DEEPEST = 150;

class Reader {
  at = 0;
  private depth = 0;
  comments: Comment[] = [];
  allows: Allow[] = [];

  constructor(readonly text: string) {}

  fail(what: string): never {
    throw new RulesError(what, lineAt(this.text, this.at));
  }

  /** Past spaces and comments, keeping the comments. */
  skip(): void {
    for (;;) {
      const space = /\s+/y;
      space.lastIndex = this.at;
      if (space.test(this.text)) this.at = space.lastIndex;
      const two = this.text.slice(this.at, this.at + 2);
      if (two !== "//" && two !== "/*") return;
      const stop = two === "//" ? this.text.indexOf("\n", this.at) : this.text.indexOf("*/", this.at + 2);
      const end = stop < 0 ? this.text.length : two === "//" ? stop : stop + 2;
      if (!this.comments.some((c) => c.at === this.at)) {
        const said = this.text.slice(this.at, end).replace(/^\/\/+|^\/\*+|\*+\/$/g, "").replace(/^\s*\*+/gm, "");
        this.comments.push({ at: this.at, end, text: said.replace(/\s+/g, " ").trim() });
      }
      this.at = end;
    }
  }

  /** Is this next? Then go past it. A word has to end where the text's does. */
  eat(what: string): boolean {
    this.skip();
    if (!this.text.startsWith(what, this.at)) return false;
    if (/\w$/.test(what) && /[\w$]/.test(this.text[this.at + what.length] ?? "")) return false;
    this.at += what.length;
    return true;
  }

  need(what: string): void {
    if (!this.eat(what)) this.fail(`expected "${what}"`);
  }

  word(): string {
    this.skip();
    const re = /[A-Za-z_]\w*/y;
    re.lastIndex = this.at;
    const m = re.exec(this.text);
    if (!m) this.fail("expected a name");
    this.at = re.lastIndex;
    return m[0];
  }

  /** One level further in, unless that's too far. */
  private inside<T>(read: () => T): T {
    if (++this.depth > DEEPEST) this.fail(`brackets are nested more than ${DEEPEST} deep here, which is more than Sentinly can follow`);
    const out = read();
    this.depth--;
    return out;
  }

  // ---------- blocks ----------

  file(): void {
    for (;;) {
      this.skip();
      if (this.at >= this.text.length) return;
      if (this.eat("rules_version")) {
        this.need("=");
        this.primary();
        this.eat(";");
      } else if (this.eat("service")) {
        const service = [this.word()];
        while (this.eat(".")) service.push(this.word());
        this.need("{");
        this.block([], { functions: new Map() }, [], service.join(".") === "cloud.firestore");
      } else if (this.eat("import")) {
        const stop = this.text.indexOf(";", this.at);
        this.at = stop < 0 ? this.text.length : stop + 1;
      } else this.fail("expected service cloud.firestore");
    }
  }

  block(path: Segment[], parent: Scope | undefined, above: string[], ours: boolean): void {
    const scope: Scope = { functions: new Map(), ...(parent ? { parent } : {}) };
    for (;;) {
      this.skip();
      const start = this.at;
      if (this.eat("}")) return;
      if (this.eat("function")) this.fn(scope);
      else if (this.eat("match")) {
        const inner = [...path, ...this.matchPath()];
        this.need("{");
        // Above the block around everything, a comment is about the whole file.
        const said = inner.length > 3 || !("lit" in inner[0]!) || inner[0].lit !== "databases" ? this.commentsAt(start, this.at) : [];
        this.inside(() => this.block(inner, scope, said, ours));
      } else if (this.eat("allow")) {
        const found = this.allow(start, path, scope, above);
        if (ours) this.allows.push(found);
      } else if (this.at >= this.text.length) this.fail('a "}" is missing');
      else this.fail("expected match, allow or function");
    }
  }

  matchPath(): Segment[] {
    const out: Segment[] = [];
    while (this.eat("/")) {
      this.skip();
      if (this.eat("{")) {
        const name = this.word();
        const rest = this.eat("=**") || (this.eat("=") && (this.eat("**") || this.fail('expected "**"')));
        this.need("}");
        out.push({ name, ...(rest ? { rest: true as const } : {}) });
      } else {
        const re = /[^\s/{}]+/y;
        re.lastIndex = this.at;
        const m = re.exec(this.text);
        if (!m) this.fail("expected a path");
        this.at = re.lastIndex;
        out.push({ lit: m[0] });
      }
    }
    if (!out.length) this.fail("expected a path");
    return out;
  }

  fn(scope: Scope): void {
    const name = this.word();
    this.need("(");
    const params: string[] = [];
    while (!this.eat(")")) {
      params.push(this.word());
      this.eat(",");
    }
    this.need("{");
    const lets: RulesFunction["lets"] = [];
    while (this.eat("let")) {
      const as = this.word();
      this.need("=");
      lets.push({ name: as, value: this.expr() });
      this.eat(";");
    }
    this.need("return");
    const result = this.expr();
    this.eat(";");
    this.need("}");
    scope.functions.set(name, { name, params, lets, result });
  }

  allow(start: number, path: Segment[], scope: Scope, above: string[]): Allow {
    const said: string[] = [];
    do said.push(this.word());
    while (this.eat(","));
    let condition: Expr | undefined;
    if (this.eat(":")) {
      this.need("if");
      condition = this.expr();
    }
    const last = this.at;
    this.eat(";");
    const ops = said.flatMap((s) => (s === "read" ? READ : s === "write" ? WRITE : OPS.includes(s as Op) ? [s as Op] : this.fail(`"${s}" isn't something a rule can allow`)));
    const end = this.at;
    // What's left of the line may hold a comment about it.
    const comments = [...this.commentsAt(start, end), ...above];
    return { ops: OPS.filter((o) => ops.includes(o)), said: said.join(", "), ...(condition ? { condition } : {}), path, scope, line: lineAt(this.text, start), text: this.quote(start, last), span: [start, last], comments };
  }

  quote(at: number, end: number, instead: Instead[] = []): string {
    const out = [...this.comments.map((c) => ({ at: c.at, end: c.end, as: " " })), ...instead].filter((x) => x.at >= at && x.end <= end).sort((a, b) => b.at - a.at);
    return out.reduce((s, x) => s.slice(0, x.at - at) + x.as + s.slice(x.end - at), this.text.slice(at, end)).replace(/\s+/g, " ").trim();
  }

  /** Comments in a run of lines right above here, inside it, or at the end of its last line. */
  commentsAt(start: number, end: number): string[] {
    const back = this.at;
    const stop = this.text.indexOf("\n", end);
    if (/^[^\S\n]*\/[/*]/.test(this.text.slice(end))) {
      this.skip();
      this.at = back;
    }
    const inside = this.comments.filter((c) => c.at >= start && c.at < (stop < 0 ? this.text.length : stop));
    const above: string[] = [];
    let edge = start;
    for (const c of [...this.comments].filter((x) => x.end <= start).sort((a, b) => b.at - a.at)) {
      // Only an empty stretch with no blank line in it joins a comment to what's under it.
      if (/\S|\n\s*\n/.test(this.text.slice(c.end, edge))) break;
      // At the end of a line of code, it's about that line.
      if (/\S/.test(this.text.slice(this.text.lastIndexOf("\n", c.at - 1) + 1, c.at))) break;
      above.unshift(c.text);
      edge = c.at;
    }
    const all = [above.join(" "), ...inside.map((c) => c.text)];
    return all.filter(Boolean);
  }

  // ---------- expressions ----------

  expr(): Expr {
    return this.inside(() => this.choice());
  }

  private choice(): Expr {
    const c = this.binary(0);
    if (!this.eat("?")) return c;
    const t = this.expr();
    this.need(":");
    const e = this.expr();
    return { k: "if", c, t, e, at: c.at, end: e.end };
  }

  binary(level: number): Expr {
    if (level === LEVELS.length) return this.unary();
    let a = this.binary(level + 1);
    for (;;) {
      if (level === 2 || level === 3) {
        if (this.eat("is")) {
          const type = this.word();
          a = { k: "is", e: a, type, at: a.at, end: this.at };
          continue;
        }
      }
      const op = LEVELS[level]!.find((o) => this.eat(o));
      if (!op) return a;
      const b = this.binary(level + 1);
      a = { k: "bin", op, a, b, at: a.at, end: b.end };
    }
  }

  unary(): Expr {
    this.skip();
    const at = this.at;
    if (this.text[at] === "!" && this.text[at + 1] !== "=") {
      this.at++;
      const e = this.inside(() => this.unary());
      return { k: "un", op: "!", e, at, end: e.end };
    }
    if (this.eat("-")) {
      const e = this.inside(() => this.unary());
      return { k: "un", op: "-", e, at, end: e.end };
    }
    return this.postfix(this.primary());
  }

  postfix(of: Expr): Expr {
    let e = of;
    for (;;) {
      if (this.eat(".")) e = { k: "get", of: e, name: this.word(), at: of.at, end: this.at };
      else if (this.eat("(")) {
        const args = this.items(")");
        e = { k: "call", fn: e, args, at: of.at, end: this.at };
      } else if (this.eat("[")) {
        const from = this.eat(":") ? undefined : this.expr();
        if (from && !this.eat(":")) {
          this.need("]");
          e = { k: "idx", of: e, i: from, at: of.at, end: this.at };
          continue;
        }
        const to = this.eat("]") ? undefined : this.expr();
        if (to) this.need("]");
        e = { k: "slice", of: e, ...(from ? { from } : {}), ...(to ? { to } : {}), at: of.at, end: this.at };
      } else return e;
    }
  }

  items(close: string): Expr[] {
    const out: Expr[] = [];
    while (!this.eat(close)) {
      out.push(this.expr());
      if (!this.eat(",")) {
        this.need(close);
        return out;
      }
    }
    return out;
  }

  primary(): Expr {
    this.skip();
    const at = this.at;
    const c = this.text[at] ?? "";
    const done = <T extends object>(e: T) => ({ ...e, at, end: this.at }) as Expr & T;
    if (c === "(") {
      this.at++;
      const e = this.expr();
      this.need(")");
      return { ...e, paren: [at, this.at] };
    }
    if (c === "[") {
      this.at++;
      const items = this.items("]");
      return done({ k: "list" as const, items });
    }
    if (c === "{") {
      this.at++;
      const entries: Array<{ key: Expr; value: Expr }> = [];
      while (!this.eat("}")) {
        this.skip();
        const key = this.expr();
        this.need(":");
        entries.push({ key: key.k === "id" ? { k: "lit", v: key.name, at: key.at, end: key.end } : key, value: this.expr() });
        this.eat(",");
      }
      return done({ k: "map" as const, entries });
    }
    if (c === "/") return this.path();
    if (c === '"' || c === "'") return done({ k: "lit" as const, v: this.string(c) });
    const number = /(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)/iy;
    number.lastIndex = at;
    const n = number.exec(this.text);
    if (n) {
      this.at = number.lastIndex;
      return done({ k: "lit" as const, v: Number(n[0]) });
    }
    // r"..." and b"..." are strings too.
    if (/^[rb]["']/.test(this.text.slice(at, at + 2))) {
      this.at++;
      return done({ k: "lit" as const, v: this.string(this.text[at + 1]!, c === "r") });
    }
    const name = this.word();
    if (name === "true" || name === "false") return done({ k: "lit" as const, v: name === "true" });
    if (name === "null") return done({ k: "lit" as const, v: null });
    return done({ k: "id" as const, name });
  }

  string(quote: string, raw = false): string {
    let out = "";
    this.at++;
    for (;;) {
      const c = this.text[this.at++];
      if (c === undefined) this.fail("a string isn't closed");
      if (c === quote) return out;
      if (c !== "\\" || raw) {
        out += c;
        continue;
      }
      const next = this.text[this.at++] ?? "";
      const plain: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', "`": "`" };
      // "\d" in a pattern stays as it is.
      out += plain[next] ?? `\\${next}`;
    }
  }

  path(): Expr {
    const at = this.at;
    const parts: Array<string | Expr> = [];
    const starts: number[] = [];
    while (this.text[this.at] === "/" && this.text[this.at + 1] !== "/") {
      this.at++;
      starts.push(this.at);
      if (this.text.startsWith("$(", this.at)) {
        this.at += 2;
        parts.push(this.expr());
        this.need(")");
        continue;
      }
      const re = /[^\s/()[\],;&|=!<>?:]+(?:\([^)\s]*\))?|\(default\)/y;
      re.lastIndex = this.at;
      const m = re.exec(this.text);
      if (!m) this.fail("expected a path");
      this.at = re.lastIndex;
      parts.push(m[0]);
    }
    return { k: "path", parts, starts, at, end: this.at };
  }
}

/** Every allow statement, with the path it's for from the database's root on. */
export function readRules(text: string): Rules {
  const r = new Reader(text);
  r.file();
  const allows = r.allows.flatMap((a) => {
    const [databases, , documents] = a.path;
    const inside = databases && "lit" in databases && databases.lit === "databases" && documents && "lit" in documents && documents.lit === "documents";
    // match /{document=**} straight under the service covers every document too.
    const path = inside ? a.path.slice(3) : a.path.length === 1 && "rest" in a.path[0]! ? a.path : undefined;
    return path?.length ? [{ ...a, path }] : [];
  });
  return { text, allows, quote: (at, end, instead) => r.quote(at, end, instead), secrets: [] };
}

/** Where an expression starts and ends in the file, with every bracket that goes with it. Its own "at" and "end" leave out the ones inside it. */
export function spanOf(e: Expr): [number, number] {
  const from = (x: Expr) => (x.paren ?? spanOf(x))[0];
  const to = (x: Expr) => (x.paren ?? spanOf(x))[1];
  switch (e.k) {
    case "bin":
      return [from(e.a), to(e.b)];
    case "if":
      return [from(e.c), to(e.e)];
    case "un":
      return [e.at, to(e.e)];
    case "is":
      return [from(e.e), e.end];
    case "get":
    case "idx":
    case "slice":
      return [from(e.of), e.end];
    case "call":
      return [from(e.fn), e.end];
    default:
      return [e.at, e.end];
  }
}

export const alwaysTrue = (a: Allow): boolean => !a.condition || (a.condition.k === "lit" && a.condition.v === true);
export const neverTrue = (a: Allow): boolean => a.condition?.k === "lit" && a.condition.v === false;

/** Does this rule cover that document? With what each of its names stands for. */
export function covers(path: Segment[], doc: string[]): Map<string, string> | undefined {
  const walk = (i: number, j: number, vars: Map<string, string>): Map<string, string> | undefined => {
    if (i === path.length) return j === doc.length ? vars : undefined;
    const s = path[i]!;
    if ("lit" in s) return doc[j] === s.lit ? walk(i + 1, j + 1, vars) : undefined;
    if (!s.rest) return j < doc.length ? walk(i + 1, j + 1, new Map(vars).set(s.name, doc[j]!)) : undefined;
    for (let end = j; end <= doc.length; end++) {
      const found = walk(i + 1, end, new Map(vars).set(s.name, doc.slice(j, end).join("/")));
      if (found) return found;
    }
    return undefined;
  };
  return walk(0, 0, new Map());
}

/** Is every document the first path is for also one the second is for, and not the other way round? */
export function narrower(a: Segment[], b: Segment[]): boolean {
  // Names no real document has, so only a name in the other path can stand for them.
  const inside = (x: Segment[], y: Segment[]) =>
    (y.some((s) => "rest" in s && s.rest) || !x.some((s) => "rest" in s && s.rest)) && covers(y, x.map((s, i) => ("lit" in s ? s.lit : `\u0003${i}`))) !== undefined;
  return inside(a, b) && !inside(b, a);
}

export function functionNamed(scope: Scope | undefined, name: string): { fn: RulesFunction; scope: Scope } | undefined {
  for (let s = scope; s; s = s.parent) {
    const fn = s.functions.get(name);
    if (fn) return { fn, scope: s };
  }
  return undefined;
}
