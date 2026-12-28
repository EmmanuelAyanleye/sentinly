// Text in a result that comes from a repo somebody else wrote.
import { plain } from "../said.js";

/** The same for everything in a result. */
export function clean<T>(value: T): T {
  if (typeof value === "string") return plain(value) as T;
  if (Array.isArray(value)) return value.map(clean) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [plain(k), clean(v)])) as T;
  return value;
}
