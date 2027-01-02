// The day Sentinly puts in a form. Apps refuse one that's gone by, and some only take the next few weeks or want
// notice. So no day is written down: the config says {in_25_days}, which is worked out on every run, and when the
// app refuses that one, others are tried.

/**
 * How many days ahead, best guess first: nearer ones for an app that only opens a little ahead, then further ones
 * for one that wants notice. If the first is on a weekend, the two after it aren't.
 */
const AHEAD = [25, 6, 1, 80, 170, 300];

const A_DAY = 24 * 60 * 60 * 1000;
const PLACEHOLDER = /\{in_(\d{1,4})_days\}/g;
/** A whole value that's a day, or a day and a time. */
const WRITTEN_OUT = /^\d{4}-\d\d-\d\d(?=$|T\d\d:)/;
/** A day that's meant to have gone by. */
const PAST = /birth|dob|born/i;

const placeholder = (days: number): string => `{in_${days}_days}`;
/** 2027-01-26 */
export const dayAhead = (days: number, now = Date.now()): string => new Date(now + days * A_DAY).toISOString().slice(0, 10);

export const SAMPLE_DAYS = AHEAD.map(placeholder);
export const SAMPLE_DAY = SAMPLE_DAYS[0]!;
export const atTen = (day: string): string => `${day}T10:00:00Z`;
export const SAMPLE_TIME = atTen(SAMPLE_DAY);

/** The value of a placeholder's name, like in_25_days. */
export function dayNamed(name: string): string | undefined {
  const m = /^in_(\d{1,4})_days$/.exec(name);
  return m ? dayAhead(Number(m[1])) : undefined;
}
export const fillDays = (text: string): string => text.replace(PLACEHOLDER, (_, n: string) => dayAhead(Number(n)));

/** The same value with `change` done to each text in it, under the name of its field. */
function eachText(value: unknown, change: (text: string, name: string) => string, name = ""): unknown {
  if (typeof value === "string") return change(value, name);
  if (Array.isArray(value)) return value.map((v) => eachText(v, change, name));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, eachText(v, change, k)]));
  return value;
}

/**
 * The same body with other days in it, for an app that refused it. Days written out count too: an example in the
 * app's own OpenAPI file may have gone by. All of them move together, so an end stays after its start.
 * `first` is one the app took before.
 */
export function otherDays(body: unknown, first?: number): Array<{ body: unknown; days: number }> {
  const ahead: number[] = [];
  const today = Date.parse(dayAhead(0));
  const daysIn = (text: string, name: string): number | undefined => {
    const m = /\{in_(\d{1,4})_days\}/.exec(text);
    if (m) return Number(m[1]);
    const written = PAST.test(name) ? undefined : WRITTEN_OUT.exec(text)?.[0];
    const at = written === undefined ? NaN : Date.parse(written);
    return Number.isNaN(at) ? undefined : Math.round((at - today) / A_DAY);
  };
  eachText(body, (text, name) => {
    const n = daysIn(text, name);
    if (n !== undefined) ahead.push(n);
    return text;
  });
  if (!ahead.length) return [];
  const soonest = Math.min(...ahead);
  const all = first === undefined ? AHEAD : [first, ...AHEAD.filter((n) => n !== first)];
  return all
    .filter((n) => n !== soonest)
    .map((days) => ({
      days,
      body: eachText(body, (text, name) => {
        const n = daysIn(text, name);
        return n === undefined ? text : text.replace(WRITTEN_OUT, placeholder(0)).replace(PLACEHOLDER, placeholder(days + n - soonest));
      }),
    }));
}

/** Days worked out on a run that began then, as their placeholders again. `like` has the ones that were used. */
export function asPlaceholders(value: unknown, like: unknown, began: number): unknown {
  const used = [...new Set([...JSON.stringify(like ?? null).matchAll(PLACEHOLDER)].map((m) => Number(m[1])))];
  if (!used.length || Number.isNaN(began)) return value;
  return eachText(value, (text) => used.reduce((all, n) => all.replaceAll(dayAhead(n, began), placeholder(n)), text));
}
