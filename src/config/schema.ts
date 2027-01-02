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
    // Which test organisation the account belongs to, when tenants is set.
    tenant: z.union([z.literal(1), z.literal(2)]).default(1),
  })
  .strict()
  .refine((a) => (a.email && a.password) || a.token, {
    message: "each account needs an email and password, or a token",
  });

const accountsPerRole = z.record(roleName, z.array(account));

const resource = z
  .object({
    // Another resource this one belongs to, like a comment to a post.
    parent: z.string().min(1).optional(),
    create: action,
    body: jsonBody.default({}),
    id_field: z.string().min(1).default("id"),
    routes: z.array(action).default([]),
    update_body: jsonBody.optional(),
    destructive: z.array(action).default([]),
  })
  .strict();

// A double-submit CSRF guard: every write must echo a token in a header, like X-CSRF-Token.
const csrf = z
  .object({
    // The request that hands out the token (and usually sets its cookie), like GET /auth/csrf. Left out,
    // with cookie set, when the app's own page makes one up and only has to send the same in both places.
    from: action.optional(),
    // Where the token is: a field of that answer, or a cookie it sets.
    field: z.string().min(1).optional(),
    cookie: z.string().min(1).optional(),
    header: z.string().min(1).default("X-CSRF-Token"),
  })
  .strict()
  .refine((c) => c.field !== undefined || c.cookie !== undefined, { message: "set field (where the token is in the answer, like csrfToken) or cookie (the cookie that holds it)" })
  .refine((c) => c.from !== undefined || c.field === undefined, { message: "set from, the request whose answer has that field" });

/** Signing in with a link the app sends, and prints on a developer's computer. Only ever read from the throwaway copy. */
const link = z
  .object({
    // The request that sends it, like POST /auth/magic-link. The login then takes {link_token}.
    send: action,
    body: jsonBody,
  })
  .strict()
  .optional();

const auth = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("token"),
      login: action,
      body: jsonBody,
      encoding: z.enum(["json", "form"]).default("json"),
      token_field: z.string().min(1).default("access_token"),
      header: z.string().min(1).default("Authorization"),
      scheme: z.string().default("Bearer"),
      csrf: csrf.optional(),
      link,
    })
    .strict(),
  z
    .object({
      type: z.literal("cookie"),
      login: action,
      body: jsonBody,
      encoding: z.enum(["json", "form"]).default("json"),
      csrf: csrf.optional(),
      link,
    })
    .strict(),
  z
    .object({
      type: z.literal("header"),
      header: z.string().min(1).default("Authorization"),
      scheme: z.string().default("Bearer"),
      csrf: csrf.optional(),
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
      // How an admin gives an account another role. Not needed when every account signs up as one role.
      set_role: action.optional(),
      set_role_body: jsonBody.optional(),
      // Per-role bodies for set_role, for roles that are really plans or flags,
      // like pro_customer: { role: customer, plan: pro }.
      role_bodies: z.record(roleName, jsonBody).default({}),
      // With start: the column that holds an account's role, like users.role, set straight in the
      // copy's own database. No admin account needed.
      role_column: z.string().regex(/^\w+\.\w+$/, "table.column, like users.role").optional(),
      // Signs in to give roles and make test organisations. Not needed when signup does it all.
      admin: z.object({ email: z.string().min(1), password: z.string().min(1) }).strict().optional(),
      // With start, for an app where nobody can sign up by themselves: its very first account is the
      // admin, and signup is sent as that admin. One of: a request that makes it, settings the app
      // makes it from when it starts, or one the app comes with.
      first_admin: z
        .object({
          create: action.optional(),
          body: jsonBody.optional(),
          settings: z.record(z.string(), z.string()).optional(),
          built_in: z.object({ name: z.string().min(1), password: z.string().min(1) }).strict().optional(),
        })
        .strict()
        .refine((f) => [f.create, f.settings, f.built_in].filter(Boolean).length === 1, { message: "give one of create, settings or built_in" })
        .optional(),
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

// Organisations, for apps where every user belongs to one. Version 1 always
// makes two: two accounts per role in the first, one per role in the second.
const tenants = z
  .object({
    count: z.literal(2, { message: "version 1 tests exactly 2 organisations" }).default(2),
    create: action.optional(),
    body: jsonBody.default({ name: "{marker}" }),
    id_field: z.string().min(1).default("id"),
    field: z.string().min(1),
  })
  .strict();

// A role that signs in with an API key in a header instead of logging in.
const apiKeyRole = z
  .object({
    of: roleName,
    create: action.optional(),
    body: jsonBody.default({}),
    key_field: z.string().min(1).default("key"),
    header: z.string().min(1).default("X-API-Key"),
    scheme: z.string().default(""),
  })
  .strict();

// The app's own signs that a request was refused, like 200 {"success": false}.
const deniedRule = z
  .object({
    status: z.number().int().min(100).max(599).optional(),
    body_contains: z.string().min(1).optional(),
  })
  .strict()
  .refine((r) => r.status !== undefined || r.body_contains !== undefined, {
    message: "give a status, body_contains, or both",
  });

const howSure = { confidence: z.enum(["high", "low"]).default("high"), reason: z.string().default(""), by: z.enum(["guess", "you"]).default("guess") };

export const configSchema = z
  .object({
    version: z.literal(1),
    app: z
      .object({
        url: z.string().min(1),
        ready: z.string().startsWith("/").optional(),
      })
      .strict(),
    // How Sentinly starts its own throwaway copy of the app for every run, on an empty database.
    // With it, app.url is only the address the lock file names, and nothing needs resetting.
    start: z
      .object({
        command: z.string().min(1),
        folder: z.string().min(1).default("."),
        // Run first, in the same folder of the copy, to make the empty database's tables.
        prepare: z.string().min(1).optional(),
        env: z.record(z.string(), z.string()).default({}),
        // stand-in: the copy gets a .env made from yours, with random secrets and nothing that
        // points at another machine. Only for an app that can't start without one.
        settings: z.enum(["none", "stand-in"]).default("none"),
      })
      .strict()
      .optional(),
    framework: z.enum(["auto", "fastapi", "supabase", "django", "firebase", "none"]).default("auto"),
    // For framework: firebase. The rules to test, from this file's folder. They run in Firebase's
    // local emulator, so nothing else about the app has to be said.
    firebase: z.object({ rules: z.string().min(1) }).strict().optional(),
    actions: z
      .object({
        openapi: z.string().min(1).optional(),
        har: z.string().min(1).optional(),
        extra: z.array(action).default([]),
        ignore: z.array(action).default([]),
        // The body to send with an action that isn't about making or editing a record.
        bodies: z.record(action, jsonBody).default({}),
        // Actions left out because nothing says what they expect in their body.
        unsure: z.array(action).default([]),
      })
      .strict()
      .default({ extra: [], ignore: [], bodies: {}, unsure: [] }),
    resources: z.record(z.string().min(1), resource).default({}),
    auth,
    accounts,
    roles: z.array(roleName).min(1),
    // Kinds of user the code names that no test user could be made for. Said at the end of every run.
    roles_not_tried: z.array(z.string().min(1)).default([]),
    can_access_others: z.array(roleName).optional(),
    tenants: tenants.optional(),
    can_access_other_tenants: z.array(roleName).default([]),
    api_keys: z.record(roleName, apiKeyRole).default({}),
    // Actions only some roles may use, like admin-only pages or pro-only
    // reports. Any other role, or signed out, that gets through is red.
    only: z.record(action, z.array(roleName).min(1)).default({}),
    public: z.array(action).default([]),
    // Reads that are for everyone who's signed in, whoever's record it is.
    shared: z.array(action).default([]),
    // Why Sentinly put an action in public or left it out, and a role in can_access_others or not.
    // Written by `sentinly` and `sentinly --fix`. The lists above are what counts.
    assumptions: z
      .object({
        public: z.record(action, z.object({ public: z.boolean(), ...howSure }).strict()).default({}),
        shared: z.record(action, z.object({ shared: z.boolean(), ...howSure }).strict()).optional(),
        roles: z.record(roleName, z.object({ allowed: z.boolean(), ...howSure }).strict()).default({}),
      })
      .strict()
      .optional(),
    denied_when: z.array(deniedRule).default([]),
    extra_fields: z.array(z.string().min(1)).default([]),
    max_pages: z.number().int().min(1).max(100).default(5),
    // For the Supabase helper: where a user's role lives, like public.profiles.role.
    // Without it, the helper puts the role in the user's app_metadata.
    supabase: z
      .object({ role_column: z.string().regex(/^\w+\.\w+\.\w+$/, "schema.table.column, like public.profiles.role").optional() })
      .strict()
      .optional(),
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
    const notARole = (path: (string | number)[], role: string) =>
      ctx.addIssue({ code: "custom", path, message: `"${role}" isn't one of the roles (${cfg.roles.join(", ")})` });
    for (const [i, role] of cfg.can_access_other_tenants.entries()) {
      if (!roles.has(role)) notARole(["can_access_other_tenants", i], role);
    }
    if (cfg.can_access_other_tenants.length > 0 && !cfg.tenants) {
      ctx.addIssue({
        code: "custom",
        path: ["can_access_other_tenants"],
        message: "only means something when tenants is set",
      });
    }
    for (const [act, list] of Object.entries(cfg.only)) {
      list.forEach((role, i) => {
        if (!roles.has(role)) notARole(["only", act, i], role);
      });
    }

    if (cfg.framework === "firebase") {
      if (!cfg.firebase) ctx.addIssue({ code: "custom", path: ["firebase", "rules"], message: "needed with framework: firebase: where your Firestore rules are, like firestore.rules" });
      // The accounts are made in the emulator. Nothing below is about them.
      return;
    }

    // API key roles: each is a role, made from accounts of another role.
    const keyRoles = new Set(Object.keys(cfg.api_keys));
    for (const [role, key] of Object.entries(cfg.api_keys)) {
      if (!roles.has(role)) notARole(["api_keys", role], role);
      if (!roles.has(key.of)) notARole(["api_keys", role, "of"], key.of);
      else if (keyRoles.has(key.of)) {
        ctx.addIssue({
          code: "custom",
          path: ["api_keys", role, "of"],
          message: `"${key.of}" is itself an API key role. Keys belong to accounts that sign in`,
        });
      }
      if (!key.create && cfg.accounts.method === "signup") {
        ctx.addIssue({
          code: "custom",
          path: ["api_keys", role, "create"],
          message: "accounts made by signup need the action that makes a key",
        });
      }
    }

    // Resources that belong to another resource.
    for (const [name, res] of Object.entries(cfg.resources)) {
      if (res.parent === undefined) continue;
      if (!(res.parent in cfg.resources)) {
        ctx.addIssue({
          code: "custom",
          path: ["resources", name, "parent"],
          message: `"${res.parent}" isn't one of the resources (${Object.keys(cfg.resources).join(", ")})`,
        });
        continue;
      }
      const seen = new Set([name]);
      let next: string | undefined = res.parent;
      while (next !== undefined) {
        if (seen.has(next)) {
          ctx.addIssue({ code: "custom", path: ["resources", name, "parent"], message: "parents go round in a circle" });
          break;
        }
        seen.add(next);
        next = cfg.resources[next]?.parent;
      }
    }

    if (cfg.tenants && !cfg.tenants.create && cfg.accounts.method === "signup") {
      ctx.addIssue({
        code: "custom",
        path: ["tenants", "create"],
        message: "accounts made by signup need the action that creates an organisation",
      });
    }

    if (cfg.accounts.method === "seed" || cfg.accounts.method === "manual") {
      const listed = cfg.accounts.accounts;
      for (const role of cfg.roles) {
        // Keys made by Sentinly don't need listing.
        if (cfg.api_keys[role]?.create) continue;
        const list = listed[role] ?? [];
        if (cfg.tenants) {
          const first = list.filter((a) => a.tenant === 1).length;
          const second = list.filter((a) => a.tenant === 2).length;
          if (first !== 2 || second !== 1) {
            ctx.addIssue({
              code: "custom",
              path: ["accounts", "accounts", role],
              message: `with tenants set, role "${role}" needs 2 accounts with tenant 1 and 1 with tenant 2, found ${first} and ${second}`,
            });
          }
        } else if (list.length !== 2) {
          ctx.addIssue({
            code: "custom",
            path: ["accounts", "accounts", role],
            message: `needs exactly 2 test accounts for role "${role}", found ${list.length}`,
          });
        }
      }
      for (const role of Object.keys(listed)) {
        if (!roles.has(role)) notARole(["accounts", "accounts", role], role);
      }
      for (const [role, list] of Object.entries(listed)) {
        const wantsToken = cfg.auth.type === "header" || keyRoles.has(role);
        list.forEach((a, i) => {
          if (wantsToken && !a.token) {
            ctx.addIssue({
              code: "custom",
              path: ["accounts", "accounts", role, i],
              message: keyRoles.has(role)
                ? `role "${role}" signs in with an API key, so every account needs a token`
                : 'auth type "header" needs a token for every account',
            });
          }
          if (!wantsToken && !(a.email && a.password)) {
            ctx.addIssue({
              code: "custom",
              path: ["accounts", "accounts", role, i],
              message: `auth type "${cfg.auth.type}" needs an email and password for every account`,
            });
          }
          if (a.tenant === 2 && !cfg.tenants) {
            ctx.addIssue({
              code: "custom",
              path: ["accounts", "accounts", role, i, "tenant"],
              message: "tenant 2 only means something when tenants is set",
            });
          }
        });
      }
    }
    if ("link" in cfg.auth && cfg.auth.link && !cfg.start) {
      ctx.addIssue({ code: "custom", path: ["auth", "link"], message: "only works with start: Sentinly only reads the links its own throwaway copy prints" });
    }
    if (cfg.accounts.method === "signup") {
      const acc = cfg.accounts;
      for (const role of Object.keys(acc.role_bodies)) {
        if (!roles.has(role)) notARole(["accounts", "role_bodies", role], role);
      }
      // A role other than the one signup gives needs set_role, and set_role needs the admin.
      const signedUp = signupRoleOf(cfg);
      const others = signupGivesRole(acc.signup_body) ? [] : cfg.roles.filter((r) => !cfg.api_keys[r]?.create && (r !== signedUp || acc.role_bodies[r] !== undefined));
      if (acc.role_column && !cfg.start) {
        ctx.addIssue({ code: "custom", path: ["accounts", "role_column"], message: "only works with start: Sentinly never writes in a database that isn't its own throwaway one" });
      }
      if (acc.first_admin && !cfg.start) {
        ctx.addIssue({ code: "custom", path: ["accounts", "first_admin"], message: "only works with start: Sentinly only ever makes the first admin of its own throwaway copy" });
      }
      if (others.length && !acc.set_role && !acc.role_column) {
        ctx.addIssue({ code: "custom", path: ["accounts", "set_role"], message: `needed to give ${others.join(", ")} ${others.length === 1 ? "its" : "their"} role${signedUp ? ` (signup makes ${signedUp})` : "; or set signup_role"}` });
      }
      if (acc.set_role && !acc.set_role_body && others.some((r) => acc.role_bodies[r] === undefined)) {
        ctx.addIssue({ code: "custom", path: ["accounts", "set_role_body"], message: "needed with set_role, like { role: \"{role}\" }" });
      }
      if (!acc.admin && !acc.first_admin && ((others.length && !acc.role_column) || cfg.tenants?.create)) {
        ctx.addIssue({ code: "custom", path: ["accounts", "admin"], message: `needed to ${others.length ? "give roles" : "make test organisations"}: the test admin's email and password` });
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

/** Does the signup body itself name the role, with "{role}"? Then every account signs up as what it is. */
export const signupGivesRole = (body: Record<string, unknown>): boolean => JSON.stringify(body).includes('"{role}"');

/** Does everything a run makes go away by itself: a reset command, or a throwaway copy? */
export const cleansUp = (cfg: Pick<Config, "reset" | "start">): boolean => Boolean(cfg.reset || cfg.start);

/** Does it run by itself, away from the developer's own app: a copy of it, or its rules in the emulator? */
export const runsApart = (cfg: Pick<Config, "framework" | "start">): boolean => cfg.framework === "firebase" || Boolean(cfg.start);

/**
 * The role signup gives every new account: signup_role, or the only role that signs in when
 * there's just one.
 */
export function signupRoleOf(cfg: Pick<Config, "roles" | "api_keys"> & { accounts: { method: string; signup_role?: string } }): string | undefined {
  if (cfg.accounts.method !== "signup") return undefined;
  if (cfg.accounts.signup_role) return cfg.accounts.signup_role;
  const signIn = cfg.roles.filter((r) => !cfg.api_keys[r]?.create);
  return signIn.length === 1 ? signIn[0] : undefined;
}
export type AuthConfig = Config["auth"];
export type AccountsConfig = Config["accounts"];
export type Account = z.infer<typeof account>;
export type TenantsConfig = z.infer<typeof tenants>;
export type ApiKeyRole = z.infer<typeof apiKeyRole>;
export type DeniedRule = z.infer<typeof deniedRule>;
