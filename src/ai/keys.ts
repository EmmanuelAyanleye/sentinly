// Passwords and keys that people write into their code, taken out before an AI reads it. By their look,
// by the name beside them, and by where they stand: given to jwt.sign, after Authorization, in an address.
// It can't know every one, so what's said about it is "the ones Sentinly recognizes".
import { isSecretName, looksSecret } from "../firebase/hidden.js";

const HIDDEN = "[hidden]";
/** Keys that say what they are, and the name and password in an address. */
const KEYS = /\b(?:(?:sk|pk|rk)_(?:live|test)_\w{8,}|whsec_\w{8,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{16,}|npm_\w{20,}|hf_\w{20,}|shp(?:at|ss|ca)_\w{16,}|dop_v1_\w{16,}|xox[abprs]-[\w-]{10,}|AIza[\w-]{20,}|AKIA[A-Z0-9]{12,}|ya29\.[\w-]{16,}|SG\.[\w-]{12,}[\w.-]*|sk-[\w-]{16,}|eyJ[\w-]{8,}\.[\w-]{8,}[\w.-]*)|(?<=:\/\/)[^\s/:@"'`]{0,200}:[^\s/@"'`]{1,200}(?=@)/g;
/** What an Authorization header has, whatever is around it. */
const SCHEME = /\b(Bearer|Basic|Digest|ApiKey|Api-Key|Token)([ \t]+)(?=[\w+/=.~-]*[\d=.+/~-]|[\w-]{16,})[\w+/=.~-]{6,}/g;
/** curl -u me:password */
const CURL_USER = /(\s(?:-u|--user)[ =]["']?[^\s:"']{1,80}:)[^\s"']+/g;
/** --password something */
const OPTION = /(\s--?)([A-Za-z][\w-]{1,60})([ =]["']?)([^\s"'<$-][^\s"']*)/g;

const STRING = String.raw`\\?'(?:[^'\\\n]|\\[^'\n]|'')*\\?'|\\?"(?:[^"\\\n]|\\[^"\n])*\\?"`;
const TUPLE = String.raw`\((?:[^()'"]|${STRING}|\((?:[^()'"]|${STRING})*\))*\)`;
/** INSERT INTO users VALUES ('me', 'my password'), in a file or in the code. */
const ROWS = new RegExp(String.raw`\bVALUES\s*${TUPLE}(?:\s*,\s*${TUPLE})*`, "gi");
function withoutValues(rows: string): string {
  // VALUES (?, ?, 'customer'): what's somebody's own is sent beside it, and a plain word here is a role or a status.
  const filled = /\(\s*\?|,\s*\?|\$\d|[(,]\s*[:@]\w/.test(rows);
  return rows.replace(new RegExp(STRING, "g"), (s) => {
    const [, open, value, close] = /^(\\?.)([\s\S]*?)(\\?.)$/.exec(s)!;
    return !value || (filled && /^[a-z]+([_ -][a-z]+)*$/.test(value)) ? s : `${open}${HIDDEN}${close}`;
  });
}
/** IDENTIFIED BY 'x', PASSWORD 'x' */
const SQL_PASSWORD = /\b((?:IDENTIFIED(?:\s+WITH\s+\w+)?\s+(?:BY|AS)|PASSWORD)\s+)(\\?['"])[^'"\n]+\2/gi;

/** More names for one, that only count in code. */
const ALSO = /^(pw|psw|pswd|passwort|kennwort|senha|contrasena|mot_?de_?passe|mdp|creds?|credentials?|pepper|salt|signature|sig|authorization|proxy-authorization)$/i;
const named = (name: string): boolean => name.length < 100 && (isSecretName(name) || ALSO.test(name) || /[a-z\d](Pw|Pwd|Creds?)$|_(pw|creds?)$/i.test(name) && !/^(is|has)/i.test(name));

/** Letters and digits nobody would type: not made of words. */
function isRandom(run: string): boolean {
  if (/^[\da-f-]{24,}$/i.test(run)) return /\d/.test(run) && /[a-f]/i.test(run);
  return run.split(/[/_-]/).some((p) => p.length >= 16 && /[a-z]/.test(p) && ((/[A-Z]/.test(p) && /\d/.test(p)) || (p.length >= 20 && (p.match(/\d/g) ?? []).length >= 4)));
}
const withoutRandom = (text: string): string => text.replace(/[A-Za-z\d+/_=-]{20,}/g, (run) => (isRandom(run) ? HIDDEN : run));

// ---------- What stands in quotes, and where ----------

interface Frame {
  open: string;
  /** What came before the bracket, in the same part of the code. */
  before: string;
  /** Where the part of the code that's being read starts. */
  from: number;
  /** Which one it is, counted in commas. */
  nth: number;
  /** The first thing in the brackets, when that's a string. */
  first?: string;
}

const LAST = 400;
const withoutComments = (part: string): string => part.replace(/\/\*[^*]*\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*(?=\n|$)/g, "$1 ");
/** A value with nothing of its own in it: `${this}`, `Bearer ${this}`, or what typeof says. */
function isEmpty(quote: string, value: string): boolean {
  const own = quote === "`" ? value.replace(/\$\{[^}]*\}/g, "").replace(/^\s*(Bearer|Basic|Token)\s*$/i, "") : value;
  return own.trim().length <= 2 || own.includes(HIDDEN) || /^(string|number|boolean|undefined|object|function)$/.test(own);
}
const OPERATOR = /(?:[=:+|?&>,([!]|\breturn|\bdefault|\bas)\s*$/;
/** "= ", ": " or "|| " after a name that says a secret comes next. */
function wantsSecret(part: string): boolean {
  const p = withoutComments(part.slice(-LAST));
  if (!OPERATOR.test(p)) return false;
  // The strings in it are values, unless they're keys: "password": and ["password"] =
  const code = p.replace(/(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1(\s*\]?\s*[:=])?/g, (_, _q, key: string, then?: string) => (then ? ` ${key}${then}` : " "));
  return (code.match(/[A-Za-z_$][\w$-]*/g) ?? []).some(named);
}

/** Take or make a key, or check one. */
const KEYED = /^(sign|signAsync|verify|verifyAsync|jwtVerify|createHmac|createCipher(iv)?|createDecipher(iv)?|createSecretKey|scrypt(Sync)?|pbkdf2(Sync)?|hkdf(Sync)?|hash(Sync)?|compare(Sync)?|encrypt|decrypt|cookieParser|basicAuth|importKey|expressjwt|setCredentials)$/i;
/** Who first, and then the password. */
const SIGNS_IN = /^(auth|login|log_?in|sign_?in\w*|sign_?up\w*|authenticate|connect|createConnection|createUser\w*|createClient|register|basic)$/i;
/** Gives back what it got in another shape. */
const SHAPES = /^(from|String|Buffer|btoa|atob|encode|encodeURIComponent|trim|parse|Uint8Array|concat|freeze)$/;
const NO_CALL = /^(if|while|for|switch|catch|return|await|typeof|case|in|of|new|function)$/;
/** An address of the app, an algorithm, or an encoding. */
const NO_SECRET = /^\/[^\s]*$|^(sha-?\d+|md5|hex|utf-?8|ascii|latin1|binary|base64(url)?|[HREP]S\d{3}|EdDSA|none|raw|aes-?\d+-\w+|AES-\w+|HMAC|SHA-\d+|local|jwt|google|github)$/i;

function secretAt(stack: Frame[], part: string, value: string): boolean {
  if (wantsSecret(part)) return true;
  for (let i = stack.length - 1; i > 0; i--) {
    const f = stack[i]!;
    const before = f.before.slice(-LAST);
    const plain = !NO_SECRET.test(value);
    if (f.nth === 1 && f.first !== undefined && /^[\w.-]+$/.test(f.first) && named(f.first) && f.open !== "{") return plain;
    if (f.open === "(") {
      const callee = /([\w$.?!]{1,200})\s*(?:<[^<>()]{0,100}>)?\s*$/.exec(before)?.[1] ?? "";
      const names = callee.split(/[.?!]+/).filter(Boolean);
      const last = names.at(-1);
      if (last && !NO_CALL.test(last)) {
        if (plain && (names.some(named) || KEYED.test(last) || (SIGNS_IN.test(last) && f.nth > 0))) return true;
        if (!SHAPES.test(last)) return false;
        if (plain && wantsSecret(before.slice(0, before.lastIndexOf(callee)).replace(/\bnew\s*$/, ""))) return true;
        continue;
      }
      if (last && !/^(return|await|new)$/.test(last)) return false;
    } else if (f.open === "[") {
      // row["name"]
      if (/[\w$\])]\s*$/.test(before)) return false;
    } else if (!/[=:]\s*$/.test(before)) return false;
    if (wantsSecret(before)) return plain;
  }
  return false;
}

/** The end of a string that starts at `at`, or -1 when that quote isn't one. */
function endOf(text: string, at: number): number {
  const quote = text[at]!;
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === quote) return i;
    else if (c === "\n" && quote !== "`") return -1;
  }
  return -1;
}

/** @param ticks In text for people, `this` is a name. */
function inQuotes(text: string, ticks: boolean): string {
  const out: string[] = [];
  let copied = 0;
  let stack: Frame[] = [{ open: "", before: "", from: 0, nth: 0 }];
  // A backtick with no end is looked for once.
  let ends = ticks;
  for (let i = 0; i < text.length; i++) {
    const top = stack.at(-1)!;
    const c = text[i]!;
    if (c === '"' || c === "'" || (c === "`" && ends)) {
      if (c === "`" && text.startsWith("```", i)) {
        i += 2;
        top.from = i + 1;
        continue;
      }
      const end = endOf(text, i);
      if (end === -1) {
        if (c === "`") ends = false;
        continue;
      }
      const value = text.slice(i + 1, end);
      // "this" === password
      const other = /^\s*[!=]==?\s*([\w$.]{1,80})/.exec(text.slice(end + 1, end + 100))?.[1]?.split(".").at(-1);
      const secret = !isEmpty(c, value) && (looksSecret(value) || secretAt(stack, text.slice(Math.max(top.from, i - LAST), i), value) || (other !== undefined && named(other)));
      const kept = secret ? HIDDEN : withoutRandom(value);
      if (kept !== value) {
        out.push(text.slice(copied, i + 1), kept);
        copied = end;
      }
      if (top.nth === 0 && top.first === undefined) top.first = value;
      i = end;
    } else if (c === "/" && text[i + 1] === "/" && text[i - 1] !== ":") {
      // What's in a comment isn't code. It's read line by line further on.
      const end = text.indexOf("\n", i);
      i = (end === -1 ? text.length : end) - 1;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end !== -1) i = end + 1;
    } else if (c === "(" || c === "[" || c === "{") {
      stack.push({ open: c, before: text.slice(Math.max(top.from, i - LAST), i), from: i + 1, nth: 0 });
      if (stack.length > 2000) stack = [stack[0]!];
    } else if (c === ")" || c === "]" || c === "}") {
      if (stack.length > 1) stack.pop();
      if (c === "}") stack.at(-1)!.from = i + 1;
    } else if (c === "," || c === ";") {
      top.from = i + 1;
      top.nth++;
    } else if (c === "\n") {
      const next = /\S/.exec(text.slice(i + 1, i + 200))?.[0] ?? "";
      const part = withoutComments(text.slice(Math.max(top.from, i - LAST), i));
      if (part.trim() && !OPERATOR.test(part) && !".+?:|&=".includes(next || " ")) top.from = i + 1;
    }
  }
  return out.join("") + text.slice(copied);
}

// ---------- What has no quotes ----------

/** What stands after a name in code, and is no secret: a type, or another name. */
const TYPE = /^(string|number|boolean|bigint|any|unknown|void|null|undefined|true|false|never|object|text|varchar|required|optional|String|Number|Boolean|Int|ID)\b/;
const CODE = /\.([cm]?[jt]sx?|vue|svelte|rules|graphql|prisma)$/i;
const NAMES = /(["'`]?)([A-Za-z_$][\w$.-]{0,80})\1((?:\s*:\s*string)?\s*(?:[!=]==?|\|\||\?\?|=>|[:=]|\bis\b)\s*)(["'`])((?:(?!\4)[^\\\n]|\\.)*)\4/g;

/** NAME=value and "name: value", in settings, comments and text. */
function withoutQuotes(text: string, prose: boolean): string {
  return text
    // Whole lines.
    .replace(/^([ \t]{0,200}([#/*>$-]{0,20}[ \t]{0,20}(?:[$>-][ \t]{0,4}(?:env:)?)?(?:(?:export|set|ENV|ARG)[ \t]{1,20})?))([A-Za-z_][\w.-]{0,80})([*_]{0,3}[ \t]*[:=][*_]{0,3}[ \t]*)([^\s"'`<${(\[][^\r\n]*)$/gm, (all, start: string, mark: string, name: string, sign: string, rest: string) => {
      if (rest.includes(HIDDEN) || !named(name.split(".").at(-1)!)) return all;
      const [, value = "", tail = ""] = /^(.*?)([,;]?\s*)$/.exec(rest) ?? [];
      const one = !/\s/.test(value);
      const marked = mark.trim() !== "";
      const settings = sign === "=" && /^[A-Z\d_]+$/.test(name);
      const odd = /\d|[!@#%^*~]/.test(value.split(/\s/)[0]!);
      const hide = settings || (marked || prose ? (one ? !TYPE.test(value) : odd) : one && odd && !TYPE.test(value) && /^[^\s.()[\]{}"'`<>|&?=]+$/.test(value) && !/^\d{1,3}$/.test(value));
      return hide ? `${start}${name}${sign}${HIDDEN}${tail}` : all;
    })
    // Anywhere in a line: ?key=value, and PASSWORD=value before a command.
    .replace(/(?<![\w$.-])([A-Za-z_][\w-]{0,80})=([^\s"'`$<{(=&|;,)>\\[][^\s"'`&;,)<>\\]*)/g, (all, name: string, value: string) => (named(name) && value.length > 2 ? `${name}=${HIDDEN}` : all))
    .replace(OPTION, (all, dash: string, name: string, sign: string, value: string) => (named(name) && value.length > 2 && !value.includes(HIDDEN) ? `${dash}${name}${sign}${HIDDEN}` : all));
}

/** "The password is hunter2", in text for people. */
const inProse = (text: string): string =>
  text.replace(/(?<![\w-])([A-Za-z][\w-]{0,40})([*_`]{0,3}[ \t]*(?::|=|\bis\b)[*_ \t]{0,5}`?)([^\s*`"'<$|()[\]{},;]{3,})/g, (all, name: string, sign: string, value: string) => (named(name) && /\d|[!@#%^~]/.test(value) && !/^https?:/.test(value) ? `${name}${sign}${HIDDEN}` : all));

/**
 * The same text without the keys and passwords people write into it.
 * @param file What it's called: a settings file or a text says things without quotes that code doesn't.
 */
export function withoutKeys(text: string, file = ""): string {
  const prose = file !== "" && !CODE.test(file);
  const clear = text
    .replace(KEYS, HIDDEN)
    .replace(SCHEME, `$1$2${HIDDEN}`)
    .replace(CURL_USER, `$1${HIDDEN}`)
    .replace(ROWS, withoutValues)
    .replace(SQL_PASSWORD, `$1$2${HIDDEN}$2`);
  // In comments and text a quote is often an apostrophe, so what's beside a name is looked at by itself too.
  const beside = inQuotes(clear, !prose).replace(NAMES, (all, q: string, name: string, sign: string, quote: string, value: string) =>
    !isEmpty(quote, value) && named(name.split(".").at(-1)!) ? `${q}${name}${q}${sign}${quote}${HIDDEN}${quote}` : all);
  const bare = withoutQuotes(beside, prose);
  return (prose ? inProse(bare) : bare).replace(/(?<![\w-])[\da-f]{32,}(?![\w-])/gi, (run) => (isRandom(run) ? HIDDEN : run));
}
