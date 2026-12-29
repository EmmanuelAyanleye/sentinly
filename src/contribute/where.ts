// Where a report goes. Something people could use against the app only ever goes somewhere private.
// Without a private way in, the only public thing is a question that says nothing about the hole.
import type { Looked } from "./github.js";
import type { ProjectRules } from "./rules.js";

export interface Where {
  /**
   * form: GitHub's private report form. contact: what the project's security file says. ask: a public
   * issue that only asks for a private contact. look: it couldn't be found out. issue: a public issue.
   */
  kind: "form" | "contact" | "ask" | "look" | "issue";
  /** What to do, in a sentence or two. */
  say: string;
  url?: string;
  /** For ask: the issue's text. */
  text?: string;
}

/** Longer addresses are cut off or refused on the way. */
const MOST = 7000;

const ASK = {
  title: "Where can I send a security report?",
  body: "Hi, I found a security problem in this project and I'd like to tell you about it in private first. I couldn't find a security policy or a private contact.\n\nCould you turn on private vulnerability reporting (Settings, then Advanced Security), or tell me where to send it? I haven't shared the details with anyone.",
};

const query = (o: Record<string, string | undefined>) => Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");

export function whereTo(input: { github?: { owner: string; repo: string }; harmless: boolean; rules: ProjectRules; looked?: Looked; draft: { title: string; text: string } }): Where {
  const { github, harmless, rules, looked, draft } = input;
  const at = github && `https://github.com/${github.owner}/${github.repo}`;
  const contact = rules.contact ?? looked?.contact;
  if (harmless) {
    if (!at) return { kind: "issue", say: "Open an issue where the project keeps them." };
    if (looked?.noIssues) return { kind: "issue", say: "The project has issues turned off, so look in its README for where it wants them.", url: at };
    const { blank, template } = rules.issues;
    const uses = blank ? {} : template ? { template: template.name } : undefined;
    // A form has questions of its own, and one text doesn't fit them.
    const own = blank || (template && !template.form);
    const full = `${at}/issues/new?${query({ ...uses, title: draft.title, ...(own ? { body: draft.text } : {}) })}`;
    if (!uses) return { kind: "issue", say: "The project wants its issues opened from one of its own forms. Pick one there and paste the draft in.", url: `${at}/issues/new/choose` };
    if (own && full.length <= MOST) return { kind: "issue", say: "Open this link. The issue is filled in, and nothing is posted until you press the button.", url: full };
    return { kind: "issue", say: own ? "Open this link and paste the draft in: it's too long for the link." : "Open this link. It's the project's own form, so put the draft's parts where they fit.", url: `${at}/issues/new?${query({ ...uses, title: draft.title })}` };
  }
  if (at && looked?.privateReports) return { kind: "form", say: `Send it in private, through GitHub's own form. The four parts below go in its four boxes.${contact && !contact.to.includes("/security/advisories") ? ` Its ${contact.file} also names ${contact.to}.` : ""}`, url: `${at}/security/advisories/new` };
  if (contact) return { kind: "contact", say: `Send it in private to ${contact.to}, as ${contact.file} line ${contact.line} says.`, ...(contact.to.startsWith("https://") ? { url: contact.to } : {}) };
  if (!at) return { kind: "look", say: "Send it in private. This clone isn't from GitHub, so look for a security contact on the project's own page. Don't open a public issue about it." };
  const file = rules.files.find((f) => /(^|\/)security\b/i.test(f));
  if (looked?.privateReports === undefined || file) return { kind: "look", say: `Send it in private. ${looked?.privateReports === undefined ? "Sentinly couldn't ask GitHub whether the project takes private reports" : "GitHub's private form is off for this project"}, so look at ${file ? `${file} and ` : ""}its security page first. Don't open a public issue about it.`, url: `${at}/security` };
  if (looked.noIssues) return { kind: "look", say: "The project has no private way to report this, and its issues are off. Look for the maintainer's own contact on their profile. Don't post the details anywhere public.", url: `https://github.com/${github!.owner}` };
  const say = "The project has no private way to report this. Open this link to ask for one: the issue says nothing about what you found. Send the draft once they answer.";
  return { kind: "ask", say, url: rules.issues.blank ? `${at}/issues/new?${query(ASK)}` : `${at}/issues/new/choose`, text: ASK.body };
}

/** The same place, for a draft in other words: an issue that was filled in gets the new ones. */
export function rewritten(where: Where, text: string): Where {
  if (where.kind !== "issue" || !where.url) return where;
  const url = new URL(where.url);
  if (!url.searchParams.has("body")) return where;
  url.searchParams.delete("body");
  const full = `${url.href}&${query({ body: text })}`;
  return full.length <= MOST ? { ...where, url: full } : { ...where, say: "Open this link and paste the draft in: it's too long for the link.", url: url.href };
}
