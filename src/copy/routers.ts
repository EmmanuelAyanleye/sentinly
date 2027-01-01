// What a name in a JavaScript or TypeScript project stands for, as far as routers go: which
// express.Router() is behind `notes` in app.use("/api/notes", notes), through imports, require(),
// objects, and functions that make a router or are given one. Nothing is run. When it can't be
// told, the answer is undefined, never a guess.
import { posix } from "node:path";

/** A file's text, read once. Every version has the same length, so a place in one is the same place in all. */
interface Text {
  /** With comments blanked. */
  clean: string;
  /** With what's in strings blanked too, so brackets and names in it are really code. */
  bones: string;
  /** Where each bracket closes. */
  close: Map<number, number>;
  /** Where each bracket opens. */
  open: Map<number, number>;
  functions: Fn[];
  /** The "{" of the nearest { } around a place, or -1. */
  block(at: number): number;
}
interface Fn {
  start: number;
  /** Its parameters' names, by place. Undefined for one that's taken apart, like { app }. */
  params: Array<string | undefined>;
  /** What it does: from its "{" to the "}", or the expression after "=>". */
  body: [number, number];
  /** An arrow without braces gives back its body. */
  expression: boolean;
}

/** Something routes are put on: an app, a router, or a function's parameter that stands for one. */
export interface Router {
  id: string;
  file: string;
  at: number;
  name: string;
  /** "app" answers by itself. The others only once they're mounted. */
  kind: "app" | "router" | "parameter" | "unknown";
  /** new Router({ prefix: "/notes" }). */
  prefix?: MountPath;
}
/** A path as written. One that can't be read has its text, like ${BASE}/notes. */
export interface MountPath {
  text: string;
  unread?: true;
}

export type Value =
  | { is: "router"; router: Router }
  | { is: "function"; file: string; fn: Fn }
  | { is: "object"; file: string; at: number }
  | { is: "class"; file: string; at: number }
  /** With "more" when something is done with it first, like .filter(), so what's in it can't be told. */
  | { is: "list"; items: Array<[number, number]>; file: string; more?: true }
  | { is: "file"; file: string }
  | { is: "package"; path: string; name: string }
  /** With the place it's written, when its value can be told from there. */
  | { is: "text"; file?: string; at?: number; end?: number; said?: string }
  | { is: "other" };

const EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts", "/index.ts", "/index.js", "/index.mjs", "/index.cjs"];
const HOPS = 24;
/** More of them in one list is a mistake in the reading. */
const MOST_ITEMS = 200;
const NAME = String.raw`[A-Za-z_$][\w$]*`;
const quoted = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function readText(code: string): Text {
  const clean = code.split("");
  const bones = code.split("");
  const blank = (list: string[], from: number, to: number) => {
    for (let k = from; k < to && k < list.length; k++) if (list[k] !== "\n") list[k] = " ";
  };
  /** Past a template that starts at `i`, and what's in its ${…}. */
  const template = (i: number): number => {
    for (i++; i < code.length && code[i] !== "`"; i++) {
      if (code[i] === "\\") i++;
      else if (code[i] === "$" && code[i + 1] === "{") {
        let depth = 1;
        for (i += 2; i < code.length && depth; i++) {
          if (code[i] === "{") depth++;
          else if (code[i] === "}") depth--;
          else if (code[i] === "`") i = template(i);
          else if (code[i] === '"' || code[i] === "'") i = string(i);
        }
        i--;
      }
    }
    return i;
  };
  const string = (i: number): number => {
    const ch = code[i];
    for (i++; i < code.length && code[i] !== ch && code[i] !== "\n"; i++) if (code[i] === "\\") i++;
    return i;
  };
  let last = "";
  let word = "";
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
      const line = code[i + 1] === "/";
      const found = code.indexOf(line ? "\n" : "*/", i + 2);
      const end = found === -1 ? code.length : line ? found : found + 2;
      blank(clean, i, end);
      blank(bones, i, end);
      i = end - 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = ch === "`" ? template(i) : string(i);
      blank(bones, i + 1, end);
      i = end;
      last = ch;
      word = "";
      continue;
    }
    if (ch === "/" && (last === "" || "(,=:[!&|?{};+-*%~^>".includes(last) || /^(return|typeof|case|in|of)$/.test(word))) {
      const m = /^\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/.exec(code.slice(i, i + 2_000));
      if (m) {
        blank(bones, i + 1, i + m[0].length);
        i += m[0].length - 1;
        last = "/";
        word = "";
        continue;
      }
    }
    if (/\s/.test(ch)) continue;
    word = /[\w$]/.test(ch) ? (/[\w$]/.test(code[i - 1] ?? "") ? word + ch : ch) : "";
    last = ch;
  }
  const text = { clean: clean.join(""), bones: bones.join("") };
  const close = new Map<number, number>();
  const open = new Map<number, number>();
  const stack: number[] = [];
  const pair: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  for (let i = 0; i < code.length; i++) {
    const ch = text.bones[i]!;
    if ("([{".includes(ch)) stack.push(i);
    else if (pair[ch]) {
      const from = lastOpen(stack, text.bones, pair[ch]!);
      if (from === -1) continue;
      const at = stack[from]!;
      stack.length = from;
      close.set(at, i);
      open.set(i, at);
    }
  }
  // The blocks in order, each with the one around it, so finding the nearest is quick.
  const blocks = [...close.keys()].filter((at) => text.bones[at] === "{").sort((a, b) => a - b);
  const parents: number[] = [];
  const inside: number[] = [];
  blocks.forEach((at, i) => {
    while (inside.length && close.get(blocks[inside.at(-1)!]!)! < at) inside.pop();
    parents.push(inside.at(-1) ?? -1);
    inside.push(i);
  });
  const block = (at: number): number => {
    let [low, high] = [0, blocks.length];
    while (low < high) {
      const mid = (low + high) >> 1;
      if (blocks[mid]! < at) low = mid + 1;
      else high = mid;
    }
    let i = low - 1;
    while (i >= 0 && close.get(blocks[i]!)! < at) i = parents[i]!;
    return i < 0 ? -1 : blocks[i]!;
  };
  const out: Text = { ...text, close, open, block, functions: [] };
  out.functions = functionsIn(out);
  return out;
}

function lastOpen(stack: number[], bones: string, ch: string): number {
  for (let i = stack.length - 1; i >= 0; i--) if (bones[stack[i]!] === ch) return i;
  return -1;
}

/** The pieces between commas inside the bracket that opens at `at`, as [start, end], trimmed. */
function pieces(t: Text, at: number): Array<[number, number]> {
  const end = t.close.get(at) ?? at;
  const out: Array<[number, number]> = [];
  let start = at + 1;
  const push = (to: number) => {
    let [a, b] = [start, to];
    while (a < b && /\s/.test(t.clean[a]!)) a++;
    while (b > a && /\s/.test(t.clean[b - 1]!)) b--;
    if (b > a) out.push([a, b]);
    start = to + 1;
  };
  for (let i = at + 1; i < end; i++) {
    if ("([{".includes(t.bones[i]!)) i = t.close.get(i) ?? i;
    else if (t.bones[i] === ",") push(i);
  }
  push(end);
  return out;
}

/** Where the expression that starts at `at` ends. */
function endOf(t: Text, at: number): number {
  let last = "";
  for (let i = at; i < t.bones.length; i++) {
    const ch = t.bones[i]!;
    if (";,)]}".includes(ch)) return i;
    if ("([{".includes(ch)) {
      i = t.close.get(i) ?? i;
      last = ")";
    } else if (ch === "\n") {
      const next = /^\s*(\S{1,2})/.exec(t.bones.slice(i, i + 400))?.[1] ?? "";
      if (last && !/[=+\-*/|&?:.<>(!,]/.test(last) && !/^(?:[.?:+*/|&]|=>|=$)/.test(next)) return i;
    } else if (/\S/.test(ch)) last = ch;
  }
  return t.bones.length;
}

function functionsIn(t: Text): Fn[] {
  const out: Fn[] = [];
  const params = (open: number) =>
    pieces(t, open).map(([a, b]) => /^(?:(?:public|private|protected|readonly)\s+)*([A-Za-z_$][\w$]*)/.exec(t.clean.slice(a, b))?.[1]);
  /** The "{" after the parameters, past a return type. */
  const bodyAt = (from: number): number | undefined => {
    const m = /^\s*(?::[^{};=]{0,300}?)?\{/.exec(t.bones.slice(from, from + 400));
    return m ? from + m[0].length - 1 : undefined;
  };
  const add = (start: number, names: Array<string | undefined>, open: number) => out.push({ start, params: names, body: [open, (t.close.get(open) ?? open) + 1], expression: false });
  for (const m of t.bones.matchAll(/=>/g)) {
    let from = m.index - 1;
    while (from > 0 && /\s/.test(t.bones[from]!)) from--;
    let names: Array<string | undefined>;
    let start: number;
    // (a): Type => …
    const typed = t.bones[from] !== ")" ? /\)\s*:\s*[\w$.<>[\]| ]+$/.exec(t.bones.slice(Math.max(0, from - 200), from + 1)) : null;
    if (typed) from = Math.max(0, from - 200) + typed.index;
    if (t.bones[from] === ")") {
      start = t.open.get(from) ?? from;
      names = params(start);
    } else {
      const one = /[A-Za-z_$][\w$]*$/.exec(t.bones.slice(Math.max(0, from - 80), from + 1))?.[0];
      if (!one) continue;
      start = from + 1 - one.length;
      names = [one];
    }
    let body = m.index + 2;
    while (/\s/.test(t.bones[body] ?? "")) body++;
    if (t.bones[body] === "{") add(start, names, body);
    else out.push({ start, params: names, body: [body, endOf(t, body)], expression: true });
  }
  // function f(a) { … }, and the methods of a class or an object.
  for (const m of t.bones.matchAll(/(?<![\w$.])(?:(function)\b\s*\*?\s*(?:[A-Za-z_$][\w$]*)?|([A-Za-z_$][\w$]*))\s*(?:<[^<>()]{0,200}>)?\(/g)) {
    if (m[2] && /^(if|for|while|switch|catch|function|return|await|new|typeof|with)$/.test(m[2])) continue;
    const open = m.index + m[0].length - 1;
    const end = t.close.get(open);
    const body = end === undefined ? undefined : bodyAt(end + 1);
    if (body !== undefined) add(m.index, params(open), body);
  }
  return out.sort((a, b) => a.start - b.start);
}

export interface Routers {
  text(file: string): Text;
  /** What the expression in this part of a file is. */
  value(file: string, at: number, end: number): Value | undefined;
  /** The router a name stands for here, or one of its own when that can't be told. */
  receiver(file: string, name: string, at: number): Router;
  pieces(file: string, at: number): Array<[number, number]>;
  /** The path in this part of a file, when it's one: "/api", or BASE + "/api", which can't be read. */
  path(file: string, at: number, end: number): MountPath[] | undefined;
  /** Do this once for each thing in the list that the loop around this place goes over, with its names standing for that thing. */
  each(file: string, at: number, run: () => void): void;
  /** Settings a path was read from, with the default it has when nobody sets them. */
  defaults: Map<string, string>;
  /** Every time a router was given to a function: its parameter, and the router. */
  given: Map<string, { parameter: Router; router: Router; file: string; at: number }>;
}

export function readRouters(sources: Map<string, string>): Routers {
  const texts = new Map<string, Text>();
  const text = (file: string): Text => {
    if (!texts.has(file)) texts.set(file, readText(sources.get(file)!));
    return texts.get(file)!;
  };
  const routers = new Map<string, Router>();
  const given: Routers["given"] = new Map();
  const defaults: Routers["defaults"] = new Map();
  /** What the names in a loop stand for, this time round. */
  interface Bound {
    file: string;
    body: [number, number];
    names: Map<string, () => Value | undefined>;
  }
  let bound: Bound[] = [];
  const make = (file: string, at: number, name: string, kind: Router["kind"], prefix?: MountPath): Router => {
    const id = `${file}:${kind}:${kind === "unknown" ? name : at}:${kind === "parameter" ? name : ""}`;
    if (!routers.has(id)) routers.set(id, { id, file, at, name, kind, ...(prefix ? { prefix } : {}) });
    return routers.get(id)!;
  };

  /** The project's file behind an import's path. Undefined for a package. */
  const follow = (file: string, path: string): string | undefined => {
    const at = (to: string) => [to, to.replace(/\.[cm]?jsx?$/, "")].flatMap((x) => EXTENSIONS.map((e) => x + e)).find((x) => sources.has(x));
    if (/^\.\.?(\/|$)/.test(path)) return at(posix.join(posix.dirname(file), path));
    // An alias from the project's settings, like @/routes/notes: only when one file fits.
    const rest = /^[@~#]\/(.+)$/.exec(path)?.[1] ?? /^[@~#][\w-]*\/(.+\/.+)$/.exec(path)?.[1];
    if (rest === undefined) return path.includes("/") && !path.startsWith("@") ? (at(path) ?? at(`src/${path}`)) : undefined;
    const ends = new Set([rest, rest.replace(/\.[cm]?jsx?$/, "")].flatMap((x) => EXTENSIONS.map((e) => x + e)));
    const fits = [...sources.keys()].filter((f) => [...ends].some((e) => f === e || f.endsWith(`/${e}`)));
    return fits.length === 1 ? fits[0] : undefined;
  };
  const moduleOf = (file: string, path: string): Value => {
    const to = follow(file, path);
    return to === undefined ? { is: "package", path, name: "*" } : { is: "file", file: to };
  };

  /** What a file gives to others under this name. */
  const exported = (file: string, name: string, hops: number): Value | undefined => {
    if (hops > HOPS) return undefined;
    const t = text(file);
    const after = (m: RegExpMatchArray | undefined) => (m ? value(file, m.index! + m[0].length, endOf(t, m.index! + m[0].length), hops + 1) : undefined);
    const lastOf = (re: RegExp) => [...t.bones.matchAll(re)].at(-1);
    const lists = [...t.bones.matchAll(/\bexport\s*\{([^{}]*)\}/g)].flatMap((m) => {
      const from = /^\s*from\s*["']([^"'\n]+)["']/.exec(t.clean.slice(m.index + m[0].length, m.index + m[0].length + 400))?.[1];
      return m[1]!.split(",").map((x) => x.trim().replace(/^type\s+/, "").split(/\s+as\s+/)).filter((x) => x[0]).map(([there, here]) => ({ there: there!, here: here ?? there!, from, at: m.index }));
    });
    const listed = lists.find((x) => x.here === name);
    if (listed) return listed.from === undefined ? look(file, listed.there, listed.at, hops + 1) : member(moduleOf(file, listed.from), listed.there, hops + 1);
    if (name === "default") return after(lastOf(/\bexport\s+default\s+|(?<![\w$.])module\s*\.\s*exports\s*=(?!=)\s*|(?<![\w$.])export\s*=\s*/g));
    const own = quoted(name);
    const set = lastOf(new RegExp(String.raw`(?<![\w$])exports\s*\.\s*${own}\s*=(?!=)\s*`, "g"));
    if (set) return after(set);
    const said = lastOf(new RegExp(String.raw`\bexport\s+(?:declare\s+)?(?:const|let|var|(?:async\s+)?function\s*\*?|(?:abstract\s+)?class)\s+${own}(?![\w$])`, "g"));
    if (said) return look(file, name, said.index, hops + 1);
    const main = exported(file, "default", hops + 1);
    const inMain = member(main, name, hops + 1);
    if (inMain) return inMain;
    const passed = [...t.bones.matchAll(/\bexport\s*\*\s*from\s*["']/g)].flatMap((m) => {
      const path = /^[^"'\n]*/.exec(t.clean.slice(m.index + m[0].length))![0];
      const to = follow(file, path);
      return to === undefined ? [] : [exported(to, name, hops + 1)].filter((v) => v !== undefined);
    });
    return passed.length === 1 ? passed[0] : undefined;
  };

  const member = (v: Value | undefined, name: string, hops: number): Value | undefined => {
    if (!v || hops > HOPS) return undefined;
    switch (v.is) {
      // router.routes(), and what gives the router back: router.use(…).get(…).
      case "router":
        return /^(routes|middleware|use|get|post|put|patch|delete|all)$/.test(name) ? v : undefined;
      case "package":
        return name === "default" ? v : { is: "package", path: v.path, name };
      case "file":
        return exported(v.file, name, hops + 1);
      case "class": {
        const t = text(v.file);
        const end = t.close.get(v.at) ?? v.at;
        const m = new RegExp(String.raw`(?<![\w$.])(?:this\s*\.\s*)?${quoted(name)}\s*(?::[^=;(){}]{0,100})?=(?![=>])\s*`).exec(t.bones.slice(v.at, end));
        return m ? value(v.file, v.at + m.index + m[0].length, endOf(t, v.at + m.index + m[0].length), hops + 1) : undefined;
      }
      case "object": {
        const t = text(v.file);
        for (const [a, b] of pieces(t, v.at)) {
          const item = t.clean.slice(a, b);
          const key = new RegExp(String.raw`^(?:(["'])${quoted(name)}\1|${quoted(name)})\s*:\s*`).exec(item);
          if (key) {
            const found = value(v.file, a + key[0].length, b, hops + 1);
            // Set again further on, so what's written here isn't the last word.
            const again = found?.is === "text" && new RegExp(String.raw`\.\s*${quoted(name)}\s*=(?!=)`).test(t.bones);
            return again ? { is: "text" } : found;
          }
          if (item === name) return look(v.file, name, a, hops + 1);
          if (item.startsWith("...")) {
            const spread = member(value(v.file, a + 3, b, hops + 1), name, hops + 1);
            if (spread) return spread;
          }
        }
        return undefined;
      }
      default:
        return undefined;
    }
  };

  /** What's behind a file when it's used as a value itself: module.exports, or its default. */
  const whole = (v: Value | undefined, hops: number): Value | undefined => (v?.is === "file" ? exported(v.file, "default", hops + 1) : v);

  const returning = new Set<string>();
  const call = (called: Value | undefined, file: string, start: number, open: number, hops: number): Value | undefined => {
    const v = whole(called, hops);
    const t = text(file);
    const args = pieces(t, open);
    if (v?.is === "package") {
      if (v.name === "Router" || (/router/i.test(v.path) && /^(\*|default)$/.test(v.name))) {
        const options = args.map(([a]) => a).find((a) => t.bones[a] === "{");
        const prefix = options === undefined ? undefined : pieces(t, options).map(([a, b]) => ({ m: /^prefix\s*:\s*/.exec(t.clean.slice(a, b)), a, b })).find((x) => x.m);
        const at = prefix ? path(file, prefix.a + prefix.m![0].length, prefix.b)?.[0] ?? { text: "${prefix}", unread: true as const } : undefined;
        return { is: "router", router: make(file, start, "", "router", at) };
      }
      if (v.path === "express" && /^(\*|default|express)$/.test(v.name)) return { is: "router", router: make(file, start, "", "app") };
      // addAsync(express()): still the router it was given.
      const inside = args.map(([a, b]) => value(file, a, b, hops + 1)).find((x) => x?.is === "router");
      return inside ?? { is: "other" };
    }
    if (v?.is === "router") return v;
    if (v?.is === "class") return v;
    if (v?.is !== "function") return undefined;
    const { fn } = v;
    fn.params.forEach((name, i) => {
      const arg = args[i];
      if (!name || !arg) return;
      const router = value(file, arg[0], arg[1], hops + 1);
      if (router?.is !== "router") return;
      const parameter = make(v.file, fn.start, name, "parameter");
      if (parameter !== router.router) given.set(`${parameter.id} ${router.router.id}`, { parameter, router: router.router, file, at: start });
    });
    /** A function that gives back what it was given: wrap(router). */
    const itself = (back: Value | undefined): Value | undefined => {
      const i = back?.is === "router" && back.router.kind === "parameter" && back.router.file === v.file && back.router.at === fn.start ? fn.params.indexOf(back.router.name) : -1;
      return i === -1 || !args[i] ? back : value(file, args[i]![0], args[i]![1], hops + 1);
    };
    const id = `${v.file}:${fn.start}`;
    if (returning.has(id)) return undefined;
    returning.add(id);
    try {
      if (fn.expression) return itself(value(v.file, fn.body[0], fn.body[1], hops + 1)) ?? { is: "other" };
      const made = text(v.file);
      const inner = made.functions.filter((f) => f.start > fn.body[0] && f.body[1] < fn.body[1]);
      for (const m of made.bones.slice(fn.body[0], fn.body[1]).matchAll(/(?<![\w$.])return\b[ \t]*/g)) {
        const at = fn.body[0] + m.index;
        if (inner.some((f) => f.body[0] <= at && at < f.body[1])) continue;
        const back = itself(value(v.file, at + m[0].length, endOf(made, at + m[0].length), hops + 1));
        if (back && back.is !== "other") return back;
      }
      return { is: "other" };
    } finally {
      returning.delete(id);
    }
  };

  /** What a name means at this place: the nearest thing around it that has it. */
  let known = new Map<string, { value: Value | undefined }>();
  const look = (file: string, name: string, at: number, hops: number): Value | undefined => {
    if (hops > HOPS) return undefined;
    const t = text(file);
    const loop = [...bound].reverse().find((b) => b.file === file && b.body[0] <= at && at < b.body[1] && b.names.has(name));
    if (loop) return loop.names.get(name)!();
    // Everything in one block, outside of any arrow without braces, sees the same thing.
    const arrow = [...t.functions].reverse().find((f) => f.start <= at && at < f.body[1]);
    const id = `${file}:${name}:${t.block(at)}:${arrow?.start ?? ""}`;
    const before = known.get(id);
    if (before) return before.value;
    // Something that's made from itself has no answer.
    known.set(id, { value: undefined });
    const value = find(file, name, at, hops);
    known.set(id, { value });
    return value;
  };
  const find = (file: string, name: string, at: number, hops: number): Value | undefined => {
    const t = text(file);
    const own = quoted(name);
    const size = (block: number) => (block === -1 ? Infinity : t.close.get(block)! - block);
    const around = (place: number) => t.block(place);
    const seen: Array<{ size: number; at: number; get: () => Value | undefined }> = [];
    const add = (block: number, place: number, get: () => Value | undefined) => {
      if (block === -1 || (block < at && at <= t.close.get(block)!)) seen.push({ size: size(block), at: place, get });
    };
    let set = 0;
    const from = (place: number) => value(file, place, endOf(t, place), hops + 1);
    for (const m of t.bones.matchAll(new RegExp(String.raw`(?<![\w$.])(?:(const|let|var|import)\s+)?((?:this\s*\.\s*)?)${own}\s*(?::[^=;(){}]{0,120})?=(?![=>])\s*`, "g"))) {
      const start = m.index + m[0].length;
      // In const router: Router = Router(), the second word is a type.
      if (!m[1] && !m[2] && /[:<|&(.?]\s*$/.test(t.bones.slice(Math.max(0, m.index - 40), m.index))) continue;
      // One without const or let was made somewhere else, so it counts everywhere in the file, last.
      set++;
      add(m[1] && m[1] !== "import" ? around(m.index) : -1, m.index, () => {
        const v = from(start);
        // Text that's set more than once, or only later on, could be something else.
        return v?.is === "text" && m[1] !== "const" && (set > 1 || !m[1]) ? { is: "text" } : v;
      });
    }
    for (const m of t.bones.matchAll(new RegExp(String.raw`(?<![\w$.])(?:const|let|var)\s*\{([^{}=]*(?<![\w$])${own}(?![\w$])[^{}=]*)\}\s*=\s*`, "g"))) {
      const there = m[1]!.split(",").map((x) => x.trim().split(/\s*:\s*/)).find(([a, b]) => (b ?? a) === name)?.[0];
      const start = m.index + m[0].length;
      if (there) add(around(m.index), m.index, () => member(from(start), there, hops + 1));
    }
    for (const m of t.bones.matchAll(new RegExp(String.raw`(?<![\w$.])(?:function\s*\*?|class)\s+${own}(?![\w$])`, "g"))) {
      const isClass = m[0].startsWith("class");
      const open = isClass ? t.bones.indexOf("{", m.index) : -1;
      const fn = t.functions.find((f) => f.start === m.index);
      if (isClass ? open !== -1 : fn) add(around(m.index), m.index, () => (isClass ? { is: "class", file, at: open } : { is: "function", file, fn: fn! }));
    }
    for (const fn of t.functions) {
      const i = fn.params.indexOf(name);
      if (i === -1 || at < fn.start || at > fn.body[1]) continue;
      seen.push({ size: fn.body[1] - fn.body[0], at: fn.start, get: () => ({ is: "router", router: make(file, fn.start, name, "parameter") }) });
    }
    if (seen.length) {
      seen.sort((a, b) => a.size - b.size || Number(a.at > at) - Number(b.at > at) || b.at - a.at);
      return seen[0]!.get();
    }
    for (const m of t.bones.matchAll(/\bimport\s+(?!type\b)([^;"'`()]{1,2000}?)\s*\bfrom\s*["']/g)) {
      const said = m[1]!;
      if (!new RegExp(String.raw`(?<![\w$])${own}(?![\w$])`).test(said)) continue;
      const path = /^[^"'\n]*/.exec(t.clean.slice(m.index + m[0].length))![0];
      const module = moduleOf(file, path);
      if (new RegExp(String.raw`\*\s*as\s+${own}$`).test(said.trim())) return module;
      if (new RegExp(`^${own}(?![\\w$])`).test(said)) return module.is === "package" ? module : member(module, "default", hops + 1) ?? module;
      const pair = (/\{([^}]*)\}/.exec(said)?.[1] ?? "").split(",").map((x) => x.trim().replace(/^type\s+/, "").split(/\s+as\s+/)).find(([a, b]) => (b ?? a) === name);
      if (pair) return member(module, pair[0]!, hops + 1);
    }
    if (name === "express") return { is: "package", path: "express", name: "*" };
    if (name === "Router") return { is: "package", path: "express", name: "Router" };
    return undefined;
  };

  /** Is there one of these between the parts of an expression, outside its brackets? */
  const between = (t: Text, at: number, end: number, re: RegExp): number => {
    for (let i = at; i < end; i++) {
      if ("([{".includes(t.bones[i]!)) i = t.close.get(i) ?? i;
      else if (re.test(t.bones.slice(i, i + 2))) return i;
    }
    return -1;
  };

  const value = (file: string, at: number, end: number, hops = 0): Value | undefined => {
    if (hops > HOPS) return undefined;
    const t = text(file);
    for (let m; (m = /^(?:\s+|await\s+|(?:[\w$]+\s*\.\s*)*[\w$]+\s*=(?![=>])\s*)/.exec(t.bones.slice(at, Math.min(end, at + 300)))); ) at += m[0].length;
    while (end > at && /[\s;!]/.test(t.bones[end - 1]!)) end--;
    if (at >= end) return undefined;
    const first = t.bones[at]!;
    if (first === "(" && t.close.get(at) === end - 1) return value(file, at + 1, end - 1, hops + 1);
    const typed = /\s(?:as|satisfies)\s+[\w$.<>[\]| ]+$/.exec(t.bones.slice(at, end));
    if (typed && between(t, at, end, /^=>/) === -1) return value(file, at, at + typed.index, hops + 1);
    if (between(t, at, end, /^=>/) !== -1 || /^(?:async\s+)?function\b/.test(t.bones.slice(at, at + 40))) {
      const fn = t.functions.find((f) => f.start >= at && f.start <= at + 12);
      return fn ? { is: "function", file, fn } : { is: "other" };
    }
    if (/^class\b/.test(t.bones.slice(at, at + 8))) return { is: "class", file, at: t.bones.indexOf("{", at) };
    if (between(t, at, end, /^(?:\+|\?\?|\?[^.]|\|\|)/) !== -1) return /["'`]|process\s*\.\s*env/.test(t.bones.slice(at, end)) || said(file, at, end, hops + 1) !== undefined ? { is: "text", file, at, end } : undefined;
    if (/["'`]/.test(first) || /^process\s*\.\s*env\b/.test(t.bones.slice(at, at + 40))) return { is: "text", file, at, end };
    if (first === "{") return { is: "object", file, at };
    if (first === "[") {
      const next = /^\]\s*\??\.\s*(\w+)/.exec(t.bones.slice(t.close.get(at) ?? end, end))?.[1];
      return next === "join" ? { is: "text" } : { is: "list", file, items: pieces(t, at), ...(next ? { more: true as const } : {}) };
    }
    if (/[\d/]/.test(first)) return { is: "other" };

    let i = at + (/^new\s+/.exec(t.bones.slice(at, at + 20))?.[0].length ?? 0);
    const start = i;
    let v: Value | undefined;
    const named = new RegExp(`^${NAME}`).exec(t.bones.slice(i, i + 200))?.[0];
    if (first === "(") {
      v = value(file, at + 1, t.close.get(at) ?? end, hops + 1);
      i = (t.close.get(at) ?? end) + 1;
    } else if ((named === "require" || named === "import") && /^\s*\(/.test(t.bones.slice(i + named.length, i + named.length + 10))) {
      const open = t.bones.indexOf("(", i);
      const path = /^\(\s*(["'`])([^"'`$\n]+)\1\s*\)/.exec(t.clean.slice(open, open + 500))?.[2] ?? said(file, open + 1, t.close.get(open) ?? open + 1, hops + 1);
      if (path === undefined) return undefined;
      v = moduleOf(file, path);
      i = t.close.get(open)! + 1;
    } else if (named === "this") {
      const m = new RegExp(String.raw`^this\s*\.\s*(${NAME})`).exec(t.bones.slice(i, end));
      if (!m) return undefined;
      v = look(file, m[1]!, i, hops + 1);
      i += m[0].length;
    } else if (named) {
      if (/^(true|false|null|undefined)$/.test(named)) return { is: "other" };
      v = look(file, named, i, hops + 1);
      i += named.length;
    } else return undefined;
    while (i < end) {
      const rest = t.bones.slice(i, Math.min(end, i + 300));
      const dot = new RegExp(String.raw`^\s*(?:\?|!)?\.\s*(${NAME})`).exec(rest);
      const open = /^\s*(?:\?\.\s*)?(?:<[^<>()]*>\s*)?\(/.exec(rest);
      if (dot) {
        v = member(v?.is === "file" && dot[1] === "default" ? exported(v.file, "default", hops + 1) ?? v : v, dot[1]!, hops + 1) ?? (dot[1] === "default" ? whole(v, hops) : undefined);
        i += dot[0].length;
      } else if (open) {
        v = call(v, file, start, i + open[0].length - 1, hops + 1);
        i = (t.close.get(i + open[0].length - 1) ?? end) + 1;
      } else return undefined;
    }
    return v;
  };

  /** The settings in the path being read. They only count once it turns out to be one. */
  let asked: Map<string, string> | undefined;
  /** What the computer or the copy sets for itself. */
  const NOT_A_PATH = /^(?:PORT|HOST|HOSTNAME|NODE_ENV|HOME|PWD|PATH|USER|TMPDIR)$/;
  const SETTING = /^process\s*\.\s*env\s*(?:\.\s*([A-Za-z_]\w*)|\[\s*["'`]([A-Za-z_]\w*)["'`]\s*\])$/;
  /**
   * The text an expression gives: "/api", `${BASE}/notes`, BASE + "/notes", or process.env.BASE ?? "/api",
   * which is its default for an app that's started without that setting. Undefined when any of it can't be told.
   */
  const said = (file: string, at: number, end: number, hops = 0): string | undefined => {
    if (hops > HOPS) return undefined;
    const t = text(file);
    while (at < end && /\s/.test(t.clean[at]!)) at++;
    while (end > at && /[\s;]/.test(t.clean[end - 1]!)) end--;
    if (at >= end) return undefined;
    if (t.bones[at] === "(" && t.close.get(at) === end - 1) return said(file, at + 1, end - 1, hops + 1);
    const typed = /\s(?:as|satisfies)\s+[\w$.<>[\]| ]+$/.exec(t.bones.slice(at, end));
    if (typed) return said(file, at, at + typed.index, hops + 1);
    const or = between(t, at, end, /^(?:\?\?|\|\|)/);
    if (or !== -1) {
      const setting = SETTING.exec(t.clean.slice(at, or).trim());
      const other = said(file, or + 2, end, hops + 1);
      if (setting) {
        const name = setting[1] ?? setting[2]!;
        if (NOT_A_PATH.test(name)) return undefined;
        if (other !== undefined) asked?.set(name, other);
        return other;
      }
      const first = said(file, at, or, hops + 1);
      return first === "" && t.bones[or] === "|" ? other : first;
    }
    if (between(t, at, end, /^(?:\?[^.]|&&|=>|[-*%<>]|={2})/) !== -1) return undefined;
    const plus = between(t, at, end, /^\+/);
    if (plus !== -1) {
      const [a, b] = [said(file, at, plus, hops + 1), said(file, plus + 1, end, hops + 1)];
      return a === undefined || b === undefined ? undefined : a + b;
    }
    const quote = t.bones[at]!;
    if (/["'`]/.test(quote)) {
      const inside = t.clean.slice(at + 1, end - 1);
      if (t.bones[end - 1] !== quote || end - at < 2 || t.bones.slice(at + 1, end - 1).includes(quote) || inside.includes("\\")) return undefined;
      if (quote !== "`" || !inside.includes("${")) return inside;
      let out = "";
      for (let rest = inside; rest; ) {
        const m = /^([^$]|\$(?!\{))+/.exec(rest);
        if (m) {
          out += m[0];
          rest = rest.slice(m[0].length);
          continue;
        }
        // A name, or a name in an object: anything more is for the app to say.
        const part = /^\$\{\s*([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\}/.exec(rest);
        const v = part ? inText(file, part[1]!, at, hops + 1) : undefined;
        if (v === undefined) return undefined;
        out += v;
        rest = rest.slice(part![0].length);
      }
      return out;
    }
    if (!/^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*$/.test(t.bones.slice(at, end))) return undefined;
    return ofText(value(file, at, end, hops + 1), hops + 1);
  };
  const ofText = (v: Value | undefined, hops: number): string | undefined => (v?.is !== "text" ? undefined : (v.said ?? (v.file === undefined ? undefined : said(v.file, v.at!, v.end!, hops + 1))));
  /** A name inside a template: what's in strings is blank to everything else here. */
  const inText = (file: string, name: string, at: number, hops: number): string | undefined => {
    const [first, ...rest] = name.split(/\s*\.\s*/);
    return ofText(rest.reduce<Value | undefined>((v, part) => member(v, part, hops + 1), look(file, first!, at, hops + 1)), hops + 1);
  };

  type Spot = () => Value | undefined;
  /** What a loop goes over, one by one: each thing, or its name and the thing for Object.entries(). */
  const itemsOf = (file: string, at: number, end: number): Array<{ key?: string; item: Spot }> | undefined => {
    const t = text(file);
    const of = /^Object\s*\.\s*(entries|values|keys)\s*\(/.exec(t.bones.slice(at, end));
    if (of) {
      const open = at + of[0].length - 1;
      if (t.close.get(open) !== end - 1) return undefined;
      const all = value(file, open + 1, end - 1);
      if (all?.is !== "object") return undefined;
      const inside = text(all.file);
      const out: Array<{ key?: string; item: Spot }> = [];
      for (const [a, b] of pieces(inside, all.at)) {
        const key = /^(?:(["'])([^"'\n]*)\1|([A-Za-z_$][\w$]*))\s*(:|$)/.exec(inside.clean.slice(a, b));
        if (!key) return undefined;
        const name = key[2] ?? key[3]!;
        const item: Spot = of[1] === "keys" ? () => ({ is: "text", said: name }) : () => value(all.file, key[4] ? a + key[0].length : a, b);
        out.push({ ...(of[1] === "entries" ? { key: name } : {}), item });
      }
      return out;
    }
    const list = value(file, at, end);
    return list?.is === "list" && !list.more ? list.items.map(([a, b]) => ({ item: () => value(list.file, a, b) })) : undefined;
  };
  /** The names in const [path, router] of …, or ({ path, router: notes }) => …, for one thing of the list. */
  const namesFor = (pattern: string, { key, item }: { key?: string; item: Spot }): Map<string, Spot> | undefined => {
    const names = new Map<string, Spot>();
    const p = pattern.trim();
    if (/^[A-Za-z_$][\w$]*$/.test(p)) return key === undefined ? names.set(p, item) : undefined;
    const parts = p.slice(1, -1).split(",").map((x) => x.trim());
    if (p.startsWith("[")) {
      if (key !== undefined) {
        if (parts[0]) names.set(parts[0], () => ({ is: "text", said: key }));
        if (parts[1]) names.set(parts[1], item);
        return names;
      }
      parts.forEach((name, i) => {
        if (/^[A-Za-z_$][\w$]*$/.test(name)) names.set(name, () => {
          const v = item();
          const spot = v?.is === "list" ? v.items[i] : undefined;
          return v?.is === "list" && spot ? value(v.file, spot[0], spot[1]) : undefined;
        });
      });
      return names;
    }
    for (const part of parts) {
      const m = /^([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/.exec(part);
      if (m) names.set(m[2] ?? m[1]!, () => member(item(), m[1]!, 0));
    }
    return names;
  };
  /** Where an expression that ends here starts: [a, b], routes, or Object.entries(routes). */
  const startOf = (t: Text, end: number): number => {
    let i = end;
    for (;;) {
      while (i > 0 && /\s/.test(t.bones[i - 1]!)) i--;
      if (")]}".includes(t.bones[i - 1]!)) i = t.open.get(i - 1) ?? i - 1;
      const word = /[\w$]+$/.exec(t.bones.slice(Math.max(0, i - 100), i))?.[0];
      if (word) i -= word.length;
      const dot = /\.\s*$/.exec(t.bones.slice(Math.max(0, i - 20), i));
      if (!dot) return i;
      i -= dot[0].length;
    }
  };
  /** The loops around a place, the outer one first: what's in it, what it goes over and the names it gives. */
  const loopsAround = (file: string, at: number): Array<{ body: [number, number]; list: [number, number]; pattern: string }> => {
    const t = text(file);
    const out: Array<{ body: [number, number]; list: [number, number]; pattern: string }> = [];
    for (const m of t.bones.matchAll(/(?<![\w$.])for\s*(?:await\s*)?\(\s*(?:const|let|var)\s+(\[[^[\]]*\]|\{[^{}]*\}|[A-Za-z_$][\w$]*)\s+of\s+/g)) {
      const end = t.close.get(t.bones.indexOf("(", m.index));
      if (end === undefined) continue;
      let from = end + 1;
      while (/\s/.test(t.bones[from] ?? "")) from++;
      const to = t.bones[from] === "{" ? (t.close.get(from) ?? from) : endOf(t, from);
      if (from <= at && at < to) out.push({ body: [from, to], list: [m.index + m[0].length, end], pattern: m[1]! });
    }
    for (const fn of t.functions) {
      if (at < fn.body[0] || at >= fn.body[1]) continue;
      const before = /\.\s*(?:forEach|map)\s*\(\s*(?:async\s+)?$/.exec(t.bones.slice(Math.max(0, fn.start - 60), fn.start));
      if (!before) continue;
      const dot = fn.start - before[0].length;
      const first = t.bones[fn.start] === "(" ? pieces(t, fn.start)[0] : undefined;
      const pattern = first ? t.clean.slice(first[0], first[1]).replace(/^([\w$]+|\{[^}]*\}|\[[^\]]*\])\s*:[^]*$/, "$1") : fn.params[0];
      if (pattern) out.push({ body: fn.body, list: [startOf(t, dot), dot], pattern });
    }
    return out.sort((a, b) => a.body[0] - b.body[0]);
  };
  const each = (file: string, at: number, run: () => void): void => {
    const loops = loopsAround(file, at);
    const go = (i: number): void => {
      const loop = loops[i];
      if (!loop) return run();
      const items = itemsOf(file, loop.list[0], loop.list[1]);
      const named = items?.slice(0, MOST_ITEMS).map((item) => namesFor(loop.pattern, item));
      // One Sentinly can't go over is read as it's written.
      if (!named?.length || named.some((n) => !n)) return go(i + 1);
      for (const names of named) {
        const before = [bound, known] as const;
        bound = [...bound, { file, body: loop.body, names: names! }];
        // What the names made of each other the last time round doesn't count.
        known = new Map();
        try {
          go(i + 1);
        } finally {
          [bound, known] = before;
        }
      }
    };
    go(0);
  };

  /** How a path that can't be read is shown: BASE + "/notes" as ${BASE}/notes. */
  const shown = (t: Text, at: number, end: number): string => {
    const parts: Array<[number, number]> = [];
    let start = at;
    for (let i; (i = between(t, start, end, /^\+/)) !== -1; start = i + 1) parts.push([start, i]);
    parts.push([start, end]);
    const text = parts.map(([a, b]) => {
      const part = t.clean.slice(a, b).trim();
      return /^(["'`])[^]*\1$/.test(part) ? part.slice(1, -1) : `\${${part}}`;
    });
    return text.join("").replace(/\s+/g, " ").slice(0, 120);
  };
  const path = (file: string, at: number, end: number): MountPath[] | undefined => {
    const t = text(file);
    const written = t.clean.slice(at, end);
    const plain = /^(["'`])([^"'`]*)\1$/.exec(written);
    if (plain && !plain[2]!.includes("${")) {
      // A pattern, like /api/(v1|v2), isn't one path.
      const readable = plain[2] === "" || (plain[2]!.startsWith("/") && !/[*?+()[\]\\]/.test(plain[2]!));
      return [readable ? { text: plain[2]!.replace(/\/+$/, "") } : { text: plain[2]!, unread: true }];
    }
    const settings = (asked = new Map<string, string>());
    const whole = t.bones[at] === "[" || written.startsWith("/") ? undefined : said(file, at, end);
    asked = undefined;
    // Express takes one that doesn't start with a slash, and never finds anything under it.
    if (whole !== undefined && (whole === "" || /^\/[^\s*?+()[\]\\]*$/.test(whole))) {
      for (const [name, value] of settings) defaults.set(name, value);
      return [{ text: whole.replace(/\/+$/, "") }];
    }
    const unread = (): MountPath[] => [{ text: shown(t, at, end), unread: true }];
    if (t.bones[at] === "[") {
      const all = pieces(t, at).map(([a, b]) => path(file, a, b));
      return all.length && all.every((p) => p !== undefined) ? all.flat() : undefined;
    }
    if (written.startsWith("/")) return unread();
    const v = value(file, at, end);
    if (v?.is === "text") return unread();
    if (v && !["router", "package", "other"].includes(v.is)) return undefined;
    // A parameter is only a router if it's used as one, and a name nobody can follow might be either.
    if (v?.is === "router" && v.router.kind !== "parameter") return undefined;
    const last = /([\w$]+)\s*(?:\([^]*\))?$/.exec(written)?.[1] ?? "";
    return /^[A-Z][A-Z0-9_]+$/.test(last) || /(?:path|prefix|(?<!data)base|mount|endpoint|version|urls?|join)$|^(?:path|prefix|base)|^route$/i.test(last) ? unread() : undefined;
  };

  return {
    text,
    value: (file, at, end) => whole(value(file, at, end), 0),
    receiver(file, name, at) {
      const v = sources.has(file) ? whole(look(file, name, at, 0), 0) : undefined;
      return v?.is === "router" ? v.router : make(file, 0, name, "unknown");
    },
    pieces: (file, at) => pieces(text(file), at),
    path,
    each,
    defaults,
    given,
  };
}
