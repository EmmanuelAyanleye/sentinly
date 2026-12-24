// What a comment in the rules says about who something is for. Only a plain sentence that says it's for
// everyone counts as a yes: "Any signed-in user can read these", "Shared with everyone". Any other words in
// it may take that back, and no list of such words would ever be complete, so then a person is asked.

const verbs = (list: string) => list.split(" ").join("|");
const READ = `(?:${verbs("read see view browse list")}|look at|look)`;
const CHANGE = `(?:${verbs("write add create submit post send make change edit update delete remove manage publish upload like comment vote reply")})`;
/** Any form of them, wherever it stands. */
export const READING = /\b(read(s|ing|able|ers?)?|see(s|n|ing)?|view(s|ed|ing|able|ers?)?|look(s|ing)?|brows(e|es|ing)|visible|shown?)\b/i;
const SENDING = /\b(writ(e|es|ing|able|ten)|add(s|ed|ing)?|creat(e|es|ed|ing)|submit(s|ted|ting)?|sen(d|ds|ding|t))\b/i;

const IN = "(?:signed|logged)[- ]?in|authenticated|registered";
const ONES = "(?:users?|members?|people|persons?|accounts?|visitors?)";
const SIGNED = `(?:(?:any|every|all|each)(?: of the| the)? (?:${IN}) ${ONES}|(?:any|every)(?:one|body)(?: who['’]?s| who is| that['’]?s| that is)? (?:${IN})|(?:any|every|all) ${ONES} (?:who (?:is|are) )?(?:${IN}))`;
const ALL = "(?:(?:any|every)(?:one|body))";
/** After "shared with": there "all users" is everyone too. */
const TO = `(?:${SIGNED}|${ALL}|(?:all |any |every )?(?:users?|members?)|the public)`;
const MAY = "(?:(?:can|may|is allowed to|are allowed to|is free to|are free to) (?:also |all |freely )?)";

/** Who's meant in the part about the other thing: only that may be limited without taking anything back. */
const SOMEBODY = String.raw`(?:(?:only|just|the|an?|each|every|any|all|other|most|nobody|no one|none|but|its|their|and) )*(?:(?:${IN}) )?(?:${ONES}|customers?|owners?|authors?|writers?|editors?|creators?|sellers?|admins?|staff|moderators?|everyone|everybody|anyone|anybody|nobody|no one|they|you|we)`;
const MAYBE = String.raw`(?:(?:can(?:no|['’]?)t|can not|(?:do|does|must|should|may|is|are)(?:n['’]?t| not)?|can|never|not|only|also|then|to|ever|allowed|able|please|just|always|be) )*`;
const starts = (verb: string, nouns: string) => new RegExp(String.raw`^(?:${SOMEBODY} )?(?:${MAYBE}(?:${verb}|${nouns}))\b`, "i");
const ABOUT_CHANGING = starts(`${CHANGE}s?`, "changed|edited|updated|deleted|removed|written|writable|editable|writing|editing|changing|changes|edits|creating|adding|deleting");
const ABOUT_READING = starts(`${READ}s?|looks at`, "seen|viewed|shown|readable|visible|reading|viewing");

/** What's to come, or has been: then it's about more than changing a record. */
const TIMES = /\b(will|soon|later|now|previously|formerly|used to|until|till|eventually|todo|fixme)\b/i;
/** In one sentence with a yes, this may be about both. */
const CONDITIONS = /\b(if|provided|providing|as long as|when|whenever|once|unless|assuming|depend(s|ing)|after|before|while|where)\b/i;
/** Only for who's signed in. The rule asks for that already, so it's no news either way. */
const ASKS_SIGNING_IN = new RegExp(String.raw`^(?:(?:only |just )?(?:(?:${IN}) )?(?:users|members|people)(?: who are (?:${IN}))?(?: only| (?:can|may) ${READ}(?: \w+)?)|(?:${SOMEBODY} )?(?:must|needs? to|ha(?:ve|s) to) (?:be (?:${IN})|(?:sign|log) in)(?: (?:first|to ${READ}(?: \w+)?))?|(?:requires? )?(?:signing in|sign-?in|log-?in|logging in)(?: is)?(?: needed| required)?(?: to ${READ}(?: \w+)?)?)$`, "i");

/** Not for people who aren't signed in: that takes nothing from those who are. */
const NOT_GUESTS = new RegExp(String.raw`^(?:(?:never|not|no|but) )+(?:(?:shared|visible|open|readable) )?(?:(?:with|to|for|by) )?(?:guests?|visitors?|strangers|outsiders|the public|public|(?:signed|logged)[- ]out ${ONES}|anonymous ${ONES}|(?:anyone|people|users) (?:who (?:is|are) )?(?:signed|logged)[- ]out)$`, "i");
/** That it's meant, or that nothing more is asked. */
const FINE = /[\s,;(–—-]*\b(?:(?:that|this|it)(?:['’]s| is) )?(?:not an? (?:hole|bug|mistake|oversight|accident|secret)|on purpose|by design|intentional(?:ly)?|deliberate(?:ly)?|(?:no|without(?: an?| any)?) (?:[\w-]+ ){0,2}(?:sign(?:ing)?[- ]?(?:in|up)|log(?:ging)?[- ]?in|accounts?|roles?|permissions?|registration)(?: (?:is |are )?(?:needed|required|necessary))?)\)?(?=$|[\s,.;:!)])/gi;
export const NOT = /\b(not|never|cannot|no|none|nobody|nothing|neither|nor|without)\b|n['’]t\b/i;
/** Another sentence with any of these is about who it's for, or when. */
const LIMITS = /\b(every\w*|any(one|body)?|all|users?|members?|people|persons?|public|private|shar(e|es|ed|ing)|open|access\w*|others?|else|staff|admins?|guests?|who|whom|whose|whoever|owners?|authors?|creators?|writers?|teams?|groups?|friends?|follow(s|ers?|ing)?|compan(y|ies)|organi[sz]ations?|their|theirs|they|them|your|yours|if|provided|providing|as long as|when|whenever|once|after|until|till|unless|except|assuming|depend(s|ing)|previously|formerly|now|used to|was|were|will|originally|initially|currently|no longer|any ?more|yet|soon|later|eventually|temporar\w*|today|todo|fixme|xxx|hack|only)\b/i;

/** What the records may be called in a comment: by the collection's name, or by a word for any record. */
function thing(name: string): string {
  const words = name.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
  const one = (w: string) => w.replace(/ies$/, "y").replace(/(ss|x|ch|sh)es$/, "$1").replace(/s$/, "");
  const said = words.map((_, i) => words.slice(i)).flatMap((ws) => [ws, [...ws.slice(0, -1), one(ws.at(-1)!)], [...ws.slice(0, -1), `${one(ws.at(-1)!)}s`]].map((x) => x.join("[ _-]?")));
  return `(?:${[...new Set(said), "records?", "documents?", "docs?", "items?", "entr(?:y|ies)", "things?", "ones?", "data", "it", "them", "everything"].join("|")})`;
}

const SPLIT = new RegExp(String.raw`\s*[,;:()]\s*|\s+[-–—]+\s+|\s+(?:and|or|but|while|though|whereas)\s+(?=${MAYBE}(?:${CHANGE}|${READ})\b|${SOMEBODY} ${MAYBE}(?:${CHANGE}|${READ})\b)`, "i");
const JOINING = /^(?:(?:and|or|but|while|though|whereas|so|then|also)\s+)+/i;

/**
 * "yes" when all it says about reading is that everyone may. "unsure" when it says something about that which
 * isn't as plain. Undefined when it says nothing about it. With reading false, the same about adding one.
 */
export function plainly(comment: string, about: { reading: boolean; signedIn: boolean; name: string }): "yes" | "unsure" | undefined {
  const { reading, signedIn, name } = about;
  const [mine, others, word] = reading ? [READ, ABOUT_CHANGING, READING] : [CHANGE, ABOUT_READING, SENDING];
  const it = thing(name);
  const what = `(?:(?:(?:any|all|every|each|a|an)(?: of)? )?(?:(?:the|these|those|this|that|other|new|other people['’]s|each other['’]s|one another['’]s|(?:everyone|everybody)(?: else)?['’]s) )*${it}(?: all)?|these|those|this|that|(?:all|any) of (?:these|those|them))`;
  const who = signedIn ? `(?:${SIGNED}|${ALL})` : `(?:${ALL}|the public|(?:any |all )?(?:visitors?|guests?))`;
  const can = new RegExp(String.raw`^${who} ${MAY}(?:${mine}(?: ${what})?)$`, "i");
  const begins = new RegExp(String.raw`^(${who} ${MAY})(?:${reading ? CHANGE : READ})\b`, "i");
  const goesOn = new RegExp(String.raw`^(?:can |may |also )*(${mine}(?: ${what})?)$`, "i");
  const is = `(?:(?:${what}|they)(?: (?:is|are))? |(?:it|this|they|these)['’](?:s|re) )?`;
  const to = signedIn ? TO : `(?:${ALL}|the public)`;
  const shared = new RegExp(String.raw`^${is}(?:(?:shared|visible|open|readable|available|accessible) (?:with|to|for|by|between|among) ${to}|for ${to})$`, "i");
  const open = new RegExp(String.raw`^${is}(?:public(?:ly)?|world)[ -]?(?:read(?:able|s|ing)?|visible)?(?: ${what})?$`, "i");
  const claim = new RegExp(String.raw`\b(?:${SIGNED}|${ALL})\b|\b(?:shared|visible|open|readable|available|accessible) (?:with|to|for|by|between|among)\b`, "i");
  const label = new RegExp(`^(?:the )?${it}$`, "i");
  // Where they are: "Reviews are on the product's page, for everyone".
  const place = new RegExp(String.raw`^(?:${what}|they) (?:is|are) (?:shown |listed )?(?:on|in|at|under|below) (?:the|our|a|an) [\w'’ -]+$`, "i");

  let yes = false;
  let unsure = false;
  let limited = false;
  for (const raw of comment.replace(FINE, " ").split(/(?<=[.!?;])\s+|\n+/)) {
    // A table of sorts: "Read: any signed-in user".
    const row = /^\W*(read|write|create|add|update|change|edit|delete)(?:s|ing)?(?: access)?\s*(?::|=|\s-)\s*(.+)$/i.exec(raw);
    if (row && (row[1]!.toLowerCase() === "read") !== reading) continue;
    const sentence = (row ? `open to ${row[2]}` : raw).replace(/\s+/g, " ").replace(/^[\s*/#-]+|[\s.!;]+$/g, "");
    const clauses = sentence.split(SPLIT).map((c) => c.replace(JOINING, "").trim()).filter(Boolean);
    let subject = "";
    const kinds = clauses.map((c): "yes" | "aside" | "other" => {
      const from = goesOn.exec(c);
      const whole = subject && from ? `${subject}${from[1]}` : c;
      subject = begins.exec(whole)?.[1] ?? (can.exec(whole) ? subject : "");
      if (can.test(whole) || (reading && (shared.test(whole) || open.test(whole)))) return "yes";
      if ((others.test(c) && !word.test(c) && !TIMES.test(c) && !(clauses.length > 1 && CONDITIONS.test(c))) || (signedIn && (NOT_GUESTS.test(c) || ASKS_SIGNING_IN.test(c))) || label.test(c)) return "aside";
      if (place.test(c) && ![TIMES, CONDITIONS, NOT, LIMITS].some((x) => x.test(c))) return "aside";
      return "other";
    });
    // Once there's a yes, everything beside it and after it has to be something that's known. Before it may stand what these are.
    yes ||= kinds.includes("yes");
    for (const [i, c] of clauses.entries()) {
      if (kinds[i] !== "other") continue;
      if (LIMITS.test(c) || TIMES.test(c)) limited = true;
      if (yes || claim.test(c) || (word.test(c) && (LIMITS.test(c) || raw.endsWith("?"))) || (NOT.test(c) && (word.test(c) || LIMITS.test(c)))) unsure = true;
    }
  }
  return unsure || (yes && limited) ? "unsure" : yes ? "yes" : undefined;
}
