import { z } from "zod";

// "METHOD /path", e.g. "PATCH /api/bookings/{id}".
export const ACTION_PATTERN = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/\S*$/;
const action = z
  .string()
  .regex(ACTION_PATTERN, { message: 'must look like "METHOD /path", e.g. "GET /api/bookings/{id}"' });

const jsonBody = z.record(z.string(), z.unknown());

const roleName = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*$/, { message: "role names are lowercase letters, digits, - and _" })
  .refine((r) => r !== "anonymous", { message: '"anonymous" is reserved for signed-out requests' });

// One test account: an email and password to sign in with, or a fixed token.
const account = z
  .object({
    email: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
    token: z.string().min(1).optional(),
  })
  .strict()
  .refine((a) => (a.email && a.password) || a.token, {
    message: "each account needs an email and password, or a token",
  });

const accountsPerRole = z.record(roleName, z.array(account));

const resource = z
  .object({
    create: action,
    body: jsonBody.default({}),
    id_field: z.string().min(1).default("id"),
    routes: z.array(action).default([]),
    update_body: jsonBody.optional(),
    destructive: z.array(action).default([]),
  })
  .strict();

const auth = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("token"),
      login: action,
      body: jsonBody,
      token_field: z.string().min(1).default("access_token"),
      header: z.string().min(1).default("Authorization"),
      scheme: z.string().default("Bearer"),
    })
    .strict(),
  z
    .object({
      type: z.literal("cookie"),
      login: action,
      body: jsonBody,
    })
    .strict(),
  z
    .object({
      type: z.literal("header"),
      header: z.string().min(1).default("Authorization"),
      scheme: z.string().default("Bearer"),
    })
    .strict(),
]);

const accounts = z.discriminatedUnion("method", [
  z
    .object({
      method: z.literal("signup"),
      signup: action,
      signup_body: jsonBody,
      user_id_field: z.string().min(1).default("id"),
      signup_role: roleName.optional(),
      set_role: action,
      set_role_body: jsonBody,
      admin: z.object({ email: z.string().min(1), password: z.string().min(1) }).strict(),
    })
    .strict(),
  z
    .object({
      method: z.literal("seed"),
      command: z.string().min(1),
      accounts: accountsPerRole,
    })
    .strict(),
  z
    .object({
      method: z.literal("manual"),
      accounts: accountsPerRole,
    })
    .strict(),
  z.object({ method: z.literal("helper") }).strict(),
]);

export const configSchema = z
  .object({
    version: z.literal(1),
    app: z
      .object({
        url: z.string().min(1),
        ready: z.string().startsWith("/").optional(),
      })
      .strict(),
    framework: z.enum(["auto", "fastapi", "supabase", "django", "none"]).default("auto"),
    actions: z
      .object({
        openapi: z.string().min(1).optional(),
        har: z.string().min(1).optional(),
        extra: z.array(action).default([]),
        ignore: z.array(action).default([]),
      })
      .strict()
      .default({ extra: [], ignore: [] }),
    resources: z.record(z.string().min(1), resource).default({}),
    auth,
    accounts,
    roles: z.array(roleName).min(1),
    can_access_others: z.array(roleName).optional(),
    reset: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const roles = new Set(cfg.roles);
    if (roles.size !== cfg.roles.length) {
      ctx.addIssue({ code: "custom", path: ["roles"], message: "each role can be listed only once" });
    }
    for (const [i, role] of (cfg.can_access_others ?? []).entries()) {
      if (!roles.has(role)) {
        ctx.addIssue({
          code: "custom",
          path: ["can_access_others", i],
          message: `"${role}" isn't one of the roles (${cfg.roles.join(", ")})`,
        });
      }
    }
    if (cfg.accounts.method === "seed" || cfg.accounts.method === "manual") {
      for (const role of cfg.roles) {
        const list = cfg.accounts.accounts[role] ?? [];
        if (list.length !== 2) {
          ctx.addIssue({
            code: "custom",
            path: ["accounts", "accounts", role],
            message: `needs exactly 2 test accounts for role "${role}", found ${list.length}`,
          });
        }
      }
      for (const role of Object.keys(cfg.accounts.accounts)) {
        if (!roles.has(role)) {
          ctx.addIssue({
            code: "custom",
            path: ["accounts", "accounts", role],
            message: `"${role}" isn't one of the roles (${cfg.roles.join(", ")})`,
          });
        }
      }
      const wantsToken = cfg.auth.type === "header";
      for (const [role, list] of Object.entries(cfg.accounts.accounts)) {
        list.forEach((a, i) => {
          if (wantsToken && !a.token) {
            ctx.addIssue({
              code: "custom",
              path: ["accounts", "accounts", role, i],
              message: 'auth type "header" needs a token for every account',
            });
          }
          if (!wantsToken && !(a.email && a.password)) {
            ctx.addIssue({
              code: "custom",
              path: ["accounts", "accounts", role, i],
              message: `auth type "${cfg.auth.type}" needs an email and password for every account`,
            });
          }
        });
      }
    }
    if (cfg.accounts.method === "signup" && cfg.auth.type === "header") {
      ctx.addIssue({
        code: "custom",
        path: ["accounts", "method"],
        message: 'accounts made by signup need to sign in, so auth type can\'t be "header"',
      });
    }
    if (cfg.accounts.method === "signup" && cfg.accounts.signup_role && !roles.has(cfg.accounts.signup_role)) {
      ctx.addIssue({
        code: "custom",
        path: ["accounts", "signup_role"],
        message: `"${cfg.accounts.signup_role}" isn't one of the roles (${cfg.roles.join(", ")})`,
      });
    }
  });

export type Config = z.infer<typeof configSchema>;
export type AuthConfig = Config["auth"];
export type AccountsConfig = Config["accounts"];
export type Account = z.infer<typeof account>;
