// Reading a line of shell: every command in it, and every file it sends output to. Used on the
// project's start scripts before anything runs (scripts.ts), and by the guard on what the app's
// own code gives a shell (guard.ts). The guard gets this function's text, so it can't use
// anything from outside itself.

export interface ShellWord {
  /** As the shell would pass it on, or as it's written when that can't be known. */
  text: string;
  /** False when it depends on something that's only known when it runs, like $(date). */
  known: boolean;
  quoted: boolean;
  /** Where in the text a wildcard starts. */
  glob?: number;
}

export interface ShellCommand {
  words: ShellWord[];
  /** Files it writes its output to. */
  writes: ShellWord[];
  /** Not a command: a ( … ) starts or ends here. What's in it can't change the folder outside it. */
  scope?: "in" | "out";
}

export function readShell(text: string, vars: Record<string, string | undefined>, windows: boolean): ShellCommand[] {
  const out: ShellCommand[] = [];
  const known: Record<string, string | undefined> = { ...vars };
  const waiting: Array<{ end: string; tabs: boolean; plain: boolean }> = [];
  let i = 0;

  const read = (until?: string): void => {
    let command: ShellCommand = { words: [], writes: [] };
    let word: ShellWord | undefined;
    let next: "word" | "write" | "skip" | "heredoc" | "heredoc-tabs" = "word";
    const w = () => (word ??= { text: "", known: true, quoted: false });
    const unsure = (as: string) => {
      w().text += as;
      w().known = false;
    };
    const endWord = () => {
      if (!word) return;
      const done = word;
      word = undefined;
      if (windows) done.text = done.text.replace(/"/g, "");
      if (next === "word") command.words.push(done);
      else if (next === "write") command.writes.push(done);
      else if (next !== "skip") waiting.push({ end: done.text, tabs: next === "heredoc-tabs", plain: done.quoted });
      next = "word";
    };
    const endCommand = () => {
      endWord();
      const words = command.words;
      const bare = (re: RegExp) => words[0] !== undefined && !words[0].quoted && re.test(words[0].text);
      while (bare(/^(if|then|elif|else|fi|do|done|while|until|esac|!|\{|\}|function)$/)) words.shift();
      if (bare(/^(for|select|case)$/)) {
        if (words[1] && words[0]!.text !== "case") delete known[words[1].text];
        words.length = 0;
      }
      // X=1 on its own, or export X=1: later words may use it.
      const sets = words.filter((x, n) => !(n === 0 && /^(export|declare|local|readonly|typeset|set)$/i.test(x.text)));
      if (sets.length && sets.every((x) => /^[A-Za-z_]\w*\+?=/.test(x.text) || (words.length > sets.length && /^[-/]/.test(x.text)))) {
        for (const x of sets) {
          const m = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/.exec(x.text);
          if (!m) continue;
          const name = windows ? m[1]!.toUpperCase() : m[1]!;
          if (x.known && !m[2]) known[name] = m[3]!;
          else delete known[name];
        }
      }
      if (bare(/^(read|unset|mapfile|getopts)$/)) for (const x of words) delete known[x.text];
      if (words.length || command.writes.length) out.push(command);
      command = { words: [], writes: [] };
    };
    const group = (close: string) => {
      out.push({ words: [], writes: [], scope: "in" });
      read(close);
      out.push({ words: [], writes: [], scope: "out" });
    };
    const variable = (name: string, as: string, inQuotes: boolean) => {
      const value = Object.hasOwn(known, name) ? known[name] : undefined;
      if (value === undefined) return unsure(as);
      if (inQuotes) return void (w().text += value);
      // Unquoted, its spaces separate words.
      value.split(/(\s+)/).forEach((part) => (/^\s+$/.test(part) ? endWord() : part && (w().text += part)));
    };
    const percent = (inQuotes: boolean) => {
      const m = /^%([^%\s=:]+)%/.exec(text.slice(i, i + 200));
      i += m ? m[0].length : 1;
      if (m) variable(m[1]!.toUpperCase(), m[0], inQuotes);
      else w().text += "%";
    };
    const backtick = () => {
      const from = i++;
      group("`");
      unsure(text.slice(from, i));
    };
    const dollar = (inQuotes: boolean) => {
      const from = i;
      if (text.startsWith("$((", i)) {
        const end = text.indexOf("))", i);
        i = end === -1 ? text.length : end + 2;
        return unsure(text.slice(from, i));
      }
      if (text[i + 1] === "(") {
        i += 2;
        group(")");
        return unsure(text.slice(from, i));
      }
      if (text[i + 1] === "{") {
        let deep = 0;
        i++;
        do {
          if (text[i] === "{") deep++;
          else if (text[i] === "}") deep--;
          i++;
        } while (i < text.length && deep > 0);
        const inside = text.slice(from + 2, i - 1);
        const m = /^(\w+)(?::?-([^$`]*))?$/.exec(inside);
        if (/\$\(|`/.test(inside)) out.push({ words: [{ text: inside, known: false, quoted: false }], writes: [] });
        if (!m) return unsure(text.slice(from, i));
        if (m[2] !== undefined && !(Object.hasOwn(known, m[1]!) && known[m[1]!])) return void (w().text += m[2]);
        return variable(m[1]!, text.slice(from, i), inQuotes);
      }
      const m = /^\$([A-Za-z_]\w*|[0-9@*#?!$-])/.exec(text.slice(i, i + 200));
      if (!m) {
        i++;
        // $'…' and $"…" are quotes. The first can spell anything.
        if (text[i] === "'") unsure("$");
        else if (text[i] !== '"') w().text += "$";
        return;
      }
      i += m[0].length;
      variable(m[1]!, m[0], inQuotes);
    };
    const quotes = () => {
      i++;
      w().quoted = true;
      while (i < text.length && text[i] !== '"') {
        if (windows && text[i] === "%") percent(true);
        else if (!windows && text[i] === "\\" && /["\\$`\n]/.test(text[i + 1] ?? "")) {
          if (text[i + 1] !== "\n") w().text += text[i + 1];
          i += 2;
        } else if (!windows && text[i] === "$") dollar(true);
        else if (!windows && text[i] === "`") backtick();
        else w().text += text[i++];
      }
      i++;
    };
    /** Past what's typed into a command with <<END, which isn't a command itself. */
    const typedIn = () => {
      for (const h of waiting.splice(0)) {
        const from = i;
        let end = i;
        while (i < text.length) {
          const stop = text.indexOf("\n", i);
          const line = text.slice(i, stop === -1 ? text.length : stop);
          end = i;
          i = stop === -1 ? text.length : stop + 1;
          if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.end) break;
          end = i;
        }
        const body = text.slice(from, end);
        if (!h.plain && /\$\(|`/.test(body)) out.push({ words: [{ text: body.trim().slice(0, 80), known: false, quoted: false }], writes: [] });
      }
    };

    while (i < text.length) {
      const c = text[i]!;
      if (c === until) {
        i++;
        return endCommand();
      }
      if (c === "\n") {
        i++;
        endCommand();
        typedIn();
      } else if (/\s/.test(c)) {
        i++;
        endWord();
      } else if (c === '"') quotes();
      else if (windows && c === "^") {
        w().text += text[i + 1] ?? "";
        i += 2;
      } else if (windows && c === "%") percent(false);
      else if (!windows && c === "\\") {
        if (text[i + 1] !== "\n") {
          w().text += text[i + 1] ?? "";
          w().quoted = true;
        }
        i += 2;
      } else if (!windows && c === "'") {
        const end = text.indexOf("'", i + 1);
        w().text += text.slice(i + 1, end === -1 ? text.length : end);
        w().quoted = true;
        i = end === -1 ? text.length : end + 1;
      } else if (!windows && c === "$") dollar(false);
      else if (!windows && c === "`") backtick();
      else if (!windows && c === "#" && !word) {
        while (i < text.length && text[i] !== "\n") i++;
      } else if (c === "(") {
        const f = /^\(\s*\)/.exec(text.slice(i, i + 20));
        if (f) {
          // f() { … }: what's in it is read like any other command.
          i += f[0].length;
          word = undefined;
          command.words.length = 0;
        } else {
          i++;
          endCommand();
          group(")");
        }
      } else if (c === ")") {
        // A pattern of case.
        i++;
        word = undefined;
        command.words.length = 0;
      } else if (c === ";") {
        i++;
        endCommand();
      } else if (c === "&" && text[i + 1] === ">") {
        endWord();
        i += text[i + 2] === ">" ? 3 : 2;
        next = "write";
      } else if (c === "&" || c === "|") {
        const two = text[i + 1] === c;
        i += two || text[i + 1] === "&" ? 2 : 1;
        endCommand();
      } else if (c === ">" || c === "<") {
        // 2> names a stream, not a word.
        if (word && !word.quoted && /^\d+$/.test(word.text)) word = undefined;
        endWord();
        const rest = text.slice(i, i + 40);
        const stream = /^[<>]&(\d+-?|-)/.exec(rest);
        const inner = /^[<>]\(/.exec(rest);
        if (stream) i += stream[0].length;
        else if (inner && !windows) {
          const from = i;
          i += 2;
          group(")");
          unsure(text.slice(from, i));
        } else {
          const op = /^(<<<|<<-|<<|<>|<&|<|>>|>\||>&|>)/.exec(rest)![0];
          i += op.length;
          next = op === "<<" ? "heredoc" : op === "<<-" ? "heredoc-tabs" : op === "<" || op === "<<<" || op === "<&" ? "skip" : "write";
        }
      } else {
        if (/[*?[]/.test(c)) w().glob ??= w().text.length;
        if (!windows && c === "{" && /[^\s]/.test(text[i + 1] ?? " ")) w().known = false;
        if (!windows && c === "~" && (!word || word.text.endsWith("="))) {
          if (/^~(?=$|[\s/;&|)])/.test(text.slice(i, i + 2)) && known.HOME !== undefined) w().text += known.HOME;
          else unsure("~");
        } else w().text += c;
        i++;
      }
    }
    endCommand();
  };
  while (i < text.length) read();
  return out;
}
