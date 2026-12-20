import { afterEach, describe, expect, it } from "vitest";
import { signIn, SignInError } from "../src/auth/signin.js";
import type { AuthConfig } from "../src/config/schema.js";
import { HttpClient } from "../src/http.js";
import { forgetSecrets, redact, rememberHeaders, rememberSecret, snippet } from "../src/secrets.js";
import { sendJson, startServer } from "./helpers.js";

afterEach(() => forgetSecrets());

describe("hiding secrets", () => {
  it("hides a remembered secret, also as it appears in JSON and URLs", () => {
    rememberSecret('pa"ss w0rd');
    expect(redact('{"input":{"password":"pa\\"ss w0rd"}} ?p=pa%22ss%20w0rd')).toBe('{"input":{"password":"[hidden]"}} ?p=[hidden]');
  });

  it("hides cookie values and bearer tokens from headers", () => {
    rememberHeaders({ Cookie: "sid=abc123def; theme=dark", Authorization: "Bearer tok-987654" });
    expect(redact("sent abc123def and tok-987654")).toBe("sent [hidden] and [hidden]");
  });

  it("hides before cutting, so half a secret never shows at the edge", () => {
    rememberSecret("supersecretvalue");
    const text = `${"x".repeat(110)}supersecretvalue`;
    expect(snippet(text)).toBe(`${"x".repeat(110)}[hidden]`);
    expect(snippet(text)).not.toContain("supers");
  });

  it("keeps a password out of a sign-in error when the app repeats the request back", async () => {
    const app = await startServer((_req, res, body) => sendJson(res, 422, { detail: [{ msg: "bad", input: JSON.parse(body) }] }));
    const auth: AuthConfig = {
      type: "token",
      login: "POST /api/login",
      body: { email: "{email}", password: "{password}" },
      encoding: "json",
      token_field: "access_token",
      header: "Authorization",
      scheme: "Bearer",
    };
    const err = await signIn(new HttpClient(), app.url, auth, { email: "a@test.local", password: "admin-pass" }).catch((e: unknown) => e);
    await app.close();
    expect(err).toBeInstanceOf(SignInError);
    expect((err as Error).message).toContain("[hidden]");
    expect((err as Error).message).not.toContain("admin-pass");
  });
});
