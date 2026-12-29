// Which AI somebody chose, from their own environment. Sentinly works the same without one. It has no key
// of its own, never saves theirs, and never prints it.
import { rememberSecret } from "../secrets.js";

export class AiError extends Error {}

export interface AiSettings {
  /** Who gets what's sent, in words. */
  who: string;
  /** For the start of a sentence: "Gemini", "llama3". */
  name: string;
  /** Where OpenAI-style requests go, without the slash at its end. */
  url: string;
  model: string;
  key?: string;
  /** It runs on this computer, so nothing leaves it. */
  local: boolean;
  /** Its free plan uses what's sent to improve its products. */
  learns: boolean;
}

/** Gemini takes OpenAI-style requests here, so there's one way of asking for both. */
const GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai";
/** The one with a free plan, in Google's price list of December 2026. SENTINLY_AI_MODEL is there for when that changes. */
const GEMINI_MODEL = "gemini-helium";

const isLocal = (host: string): boolean => /^(localhost|.*\.localhost|127(\.\d+){3}|\[::1\])$/i.test(host);

/** Undefined when none was chosen. */
export function aiFrom(env: NodeJS.ProcessEnv = process.env): AiSettings | undefined {
  const [key, address, model] = [env.SENTINLY_AI_KEY?.trim(), env.SENTINLY_AI_URL?.trim(), env.SENTINLY_AI_MODEL?.trim()];
  if (!key && !address) return undefined;
  if (key && !address) {
    rememberSecret(key);
    return { who: "Google (Gemini)", name: "Gemini", url: GEMINI, model: model || GEMINI_MODEL, key, local: false, learns: true };
  }
  let url: URL;
  try {
    url = new URL(address!);
  } catch {
    // Not shown: somebody may have put the key in the wrong one.
    throw new AiError("SENTINLY_AI_URL isn't an address. It looks like this: http://localhost:11434/v1");
  }
  if (url.username || url.password) throw new AiError("SENTINLY_AI_URL has a name or password in it. Put the key in SENTINLY_AI_KEY instead");
  const local = isLocal(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new AiError("SENTINLY_AI_URL has to start with https://, unless it's on this computer: the key and the code would go over the internet for anybody to read");
  if (!model) throw new AiError("With SENTINLY_AI_URL, say which model to use too: SENTINLY_AI_MODEL");
  // Ollama wants a key to be there and doesn't look at it. Hiding a word like "ollama" would only spoil the text around it.
  if (key && !(local && /^[a-z]{1,10}$/.test(key))) rememberSecret(key);
  const gemini = url.hostname === "generativelanguage.googleapis.com";
  return {
    who: local ? `the model on this computer (${url.host})` : gemini ? "Google (Gemini)" : url.host,
    name: gemini ? "Gemini" : model.split("/").at(-1)!,
    url: `${url.origin}${url.pathname.replace(/(\/chat\/completions)?\/*$/, "")}`,
    model,
    ...(key ? { key } : {}),
    local,
    learns: gemini,
  };
}
