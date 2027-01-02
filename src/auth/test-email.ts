import { createHash } from "node:crypto";

// The address every test account and sample body uses. example.com is reserved for
// examples and takes no mail (its MX record is null), and unlike .test or .local,
// email validators such as Python's email-validator accept it.
export const TEST_EMAIL_DOMAIN = "example.com";

/** A test account's address: sentinly-customer-1-<run id>@example.com. */
export const testEmail = (role: string, index: number, runId: string): string => `sentinly-${role}-${index}-${runId}@${TEST_EMAIL_DOMAIN}`;

/** One of the accounts Sentinly makes. The app's own addresses, like the one it sends from, aren't. */
export const isTestEmail = (email: string): boolean => /^sentinly-.*@/i.test(email) && email.toLowerCase().endsWith(`@${TEST_EMAIL_DOMAIN}`);

/** The end every address of one run shares, for finding its accounts afterwards. */
export const runEmailSuffix = (runId: string): string => `-${runId}@${TEST_EMAIL_DOMAIN}`;

/** The same account's username, for an app that signs in with one: short, and only letters and digits. A name that isn't an address already is one. */
export const usernameOf = (email: string): string => !email.includes("@") ? email : `sn${createHash("sha256").update(email).digest("hex").slice(0, 10)}`;
