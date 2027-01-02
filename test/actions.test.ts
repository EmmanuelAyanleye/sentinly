import { SAMPLE_DAY } from "../src/actions/sample-date.js";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { sampleObject, sampleValue } from "../src/actions/bodies.js";
import { collectActions } from "../src/actions/collect.js";
import { actionsFromHar, looksLikeId, templatePath } from "../src/actions/har.js";
import { actionsFromOpenApi } from "../src/actions/openapi.js";
import { compareActions, shapeOf } from "../src/actions/types.js";
import { loadConfig } from "../src/config/load.js";
import { HttpClient } from "../src/http.js";
import { tempDir } from "./helpers.js";

const fastapiDoc = JSON.parse(readFileSync(new URL("./fixtures/fastapi-demo.openapi.json", import.meta.url), "utf8"));
const http = new HttpClient();

describe("OpenAPI", () => {
  it("lists every operation of the FastAPI demo", () => {
    const keys = actionsFromOpenApi(fastapiDoc).map((a) => a.key).sort();
    expect(keys).toEqual([
      "DELETE /api/bookings/{booking_id}",
      "GET /api/admin/stats",
      "GET /api/bookings",
      "GET /api/bookings/{booking_id}",
      "GET /api/bookings/{booking_id}/history",
      "GET /api/bookings/{booking_id}/receipt",
      "GET /api/bookings/{booking_id}/status",
      "GET /api/exports/bookings.csv",
      "GET /api/me",
      "GET /api/users/by-username/{username}/bookings",
      "GET /api/users/{user_id}",
      "GET /health",
      "PATCH /api/admin/users/{user_id}",
      "PATCH /api/bookings/{booking_id}",
      "PATCH /api/me",
      "POST /api/bookings",
      "POST /api/bookings/{booking_id}/cancel",
      "POST /api/bookings/{booking_id}/refund",
      "POST /api/bookings/{booking_id}/remind",
      "POST /api/login",
      "POST /api/logout",
      "POST /api/orgs",
      "POST /api/signup",
      "PUT /api/bookings/{booking_id}/note",
    ]);
  });

  it("resolves body schemas through $ref", () => {
    const patch = actionsFromOpenApi(fastapiDoc).find((a) => a.key === "PATCH /api/bookings/{booking_id}");
    expect(Object.keys(patch?.bodySchema?.properties ?? {})).toEqual(["date", "seats", "note"]);
    expect(patch?.params).toEqual(["booking_id"]);
  });

  it("doesn't ask a page that needs something in its address who is signed in", async () => {
    const op = (parameters: object[] = []) => ({ get: { parameters, responses: {} } });
    const dir = tempDir({
      "openapi.json": JSON.stringify({ openapi: "3.0.0", paths: { "/me": op(), "/people": op([{ name: "email", in: "query", required: true }]), "/news": op([{ name: "page", in: "query" }]) } }),
      "sentinly.yml": "version: 1\napp: { url: http://localhost:1 }\nactions: { openapi: openapi.json }\nauth: { type: cookie, login: POST /login, body: { email: '{email}' } }\nroles: [user]\naccounts: { method: signup, signup: POST /signup, signup_body: { email: '{email}' } }\n",
    });
    const loaded = loadConfig("sentinly.yml", dir, {});
    await collectActions(loaded, http);
    expect(loaded.reads).toEqual(["/me", "/news"]);
  });

  it("reads required query parameters and survives circular refs", () => {
    const doc = {
      paths: {
        "/search": { get: { parameters: [{ name: "q", in: "query", required: true }, { name: "page", in: "query" }] } },
        "/tree": { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } } } },
      },
      components: { schemas: { Node: { type: "object", properties: { child: { $ref: "#/components/schemas/Node" } } } } },
    };
    const [search, tree] = actionsFromOpenApi(doc);
    expect(search?.requiredQuery).toEqual(["q"]);
    expect(tree?.bodySchema?.properties?.child).toBeDefined();
  });
});

describe("OpenAPI size limits", () => {
  it("stays small and quick when each schema points twice at the next, 40 deep", () => {
    const schemas: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) {
      const next = { $ref: `#/components/schemas/S${i + 1}` };
      schemas[`S${i}`] = { type: "object", properties: { a: next, b: next } };
    }
    schemas.S40 = { type: "string" };
    const doc = {
      openapi: "3.0.0",
      paths: { "/api/x": { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/S0" } } } } } } },
      components: { schemas },
    };
    const started = Date.now();
    const [action] = actionsFromOpenApi(doc as never);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(JSON.stringify(action?.bodySchema).length).toBeLessThan(200_000);
    expect(action?.bodySchema?.properties?.a?.type).toBe("object");
  });
});

describe("browser recordings", () => {
  it.each([
    ["42", true],
    ["0f8fad5b-d9cb-469f-a165-70867728950e", true],
    ["507f1f77bcf86cd799439011", true],
    ["ckl3x9qz80000abcd1234efgh", true],
    ["bookings", false],
    ["v2", false],
    ["new", false],
  ])("treats %s as an id: %s", (segment, expected) => expect(looksLikeId(segment)).toBe(expected));

  it("turns real ids into placeholders named after the resource", () => {
    expect(templatePath("/api/bookings/42")).toBe("/api/bookings/{id}");
    expect(templatePath("/api/bookings/42/items/7")).toBe("/api/bookings/{booking_id}/items/{id}");
    expect(templatePath("/api/companies/9/invoices")).toBe("/api/companies/{id}/invoices");
    expect(templatePath("/api/companies/9/invoices/3")).toBe("/api/companies/{company_id}/invoices/{id}");
    expect(templatePath("/api/bookings/42/cancel")).toBe("/api/bookings/{id}/cancel");
  });

  it("keeps only the app's own requests, merges repeats and keeps a JSON body", () => {
    const app = "http://localhost:3000";
    const entries = [
      { request: { method: "GET", url: "http://127.0.0.1:3000/api/bookings/12?expand=1" } },
      { request: { method: "GET", url: "http://localhost:3000/api/bookings/13" } },
      { request: { method: "PATCH", url: "http://localhost:3000/api/bookings/13", postData: { mimeType: "application/json", text: '{"seats":4}' } } },
      { request: { method: "GET", url: "http://localhost:3000/assets/app.js" } },
      { _resourceType: "image", request: { method: "GET", url: "http://localhost:3000/logo" } },
      { request: { method: "GET", url: "https://fonts.example.com/css" } },
      { request: { method: "GET", url: "http://localhost:4000/api/other" } },
      { request: { method: "OPTIONS", url: "http://localhost:3000/api/bookings" } },
    ];
    const actions = actionsFromHar(entries, app);
    expect(actions.map((a) => a.key)).toEqual(["GET /api/bookings/{id}", "PATCH /api/bookings/{id}"]);
    expect(actions[1]?.exampleBody).toEqual({ seats: 4 });
  });

  it("drops the app's base path", () => {
    const actions = actionsFromHar([{ request: { method: "GET", url: "http://localhost:3000/v1/things/5" } }], "http://localhost:3000/v1");
    expect(actions[0]?.key).toBe("GET /things/{id}");
  });
});

describe("sample bodies", () => {
  it("fills required fields and respects limits and formats", () => {
    expect(
      sampleObject(
        {
          type: "object",
          required: ["date", "seats", "code", "email"],
          properties: {
            date: { type: "string", format: "date" },
            seats: { type: "integer", minimum: 1, maximum: 20 },
            code: { type: "string", minLength: 12 },
            email: { type: "string", format: "email" },
            nickname: { type: "string" },
          },
        },
        {},
      ),
    ).toEqual({ code: "sentinlyxxxx", date: SAMPLE_DAY, email: "sentinly-{unique}@example.com", seats: 1 });
  });

  it("prefers the owner's create values and the schema's own suggestions", () => {
    const schema = {
      type: "object",
      required: ["status"],
      properties: { status: { enum: ["active", "cancelled"] }, seats: { anyOf: [{ type: "integer" }, { type: "null" }] } },
    };
    expect(sampleObject(schema, { seats: 2, unrelated: "x" })).toEqual({ seats: 2, status: "active" });
    expect(sampleValue({ type: "string", example: "hello" })).toBe("hello");
  });

  it("sends at least one field for an edit with nothing required", () => {
    expect(sampleObject({ type: "object", properties: { note: { type: "string" } } }, {})).toEqual({ note: "sentinly" });
  });
});

const FASTAPI_CONFIG = (extra = "") => `version: 1
app:
  url: http://localhost:8000
actions:
  openapi: ./openapi.json
  ignore: [GET /health]
${extra}
resources:
  bookings:
    create: POST /api/bookings
    body: { date: "2027-01-10", seats: 2, note: "{marker}" }
    routes: ["GET /api/bookings/{id}", "PATCH /api/bookings/{id}", "DELETE /api/bookings/{id}"]
auth:
  type: token
  login: POST /api/login
  body: { email: "{email}", password: "{password}" }
accounts:
  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  set_role: PATCH /api/admin/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: a@t, password: p }
roles: [customer, staff, admin]
`;

describe("collecting actions", () => {
  async function collect(config: string, files: Record<string, string> = {}) {
    const dir = tempDir({ "sentinly.yml": config, "openapi.json": JSON.stringify(fastapiDoc), ...files });
    return collectActions(loadConfig("sentinly.yml", dir, {}), http);
  }

  it("matches the FastAPI demo's actions to resources and skips Sentinly's own actions", async () => {
    const map = await collect(FASTAPI_CONFIG());
    const summary = Object.fromEntries(map.actions.map((a) => [a.key, [a.kind, a.resource ?? null, a.resourceGuessed ?? false]]));
    expect(summary).toEqual({
      "GET /api/admin/stats": ["plain", null, false],
      "PATCH /api/admin/users/{user_id}": ["unmatched", null, false],
      "GET /api/bookings": ["plain", null, false],
      "POST /api/bookings": ["create", "bookings", false],
      "GET /api/bookings/{booking_id}": ["record", "bookings", false],
      "PATCH /api/bookings/{booking_id}": ["record", "bookings", false],
      "DELETE /api/bookings/{booking_id}": ["record", "bookings", false],
      "POST /api/bookings/{booking_id}/cancel": ["record", "bookings", true],
      "GET /api/bookings/{booking_id}/history": ["record", "bookings", true],
      "PUT /api/bookings/{booking_id}/note": ["record", "bookings", true],
      "GET /api/bookings/{booking_id}/receipt": ["record", "bookings", true],
      "POST /api/bookings/{booking_id}/refund": ["record", "bookings", true],
      "POST /api/bookings/{booking_id}/remind": ["record", "bookings", true],
      "GET /api/bookings/{booking_id}/status": ["record", "bookings", true],
      "GET /api/exports/bookings.csv": ["plain", null, false],
      "GET /api/me": ["plain", null, false],
      "PATCH /api/me": ["plain", null, false],
      "POST /api/orgs": ["plain", null, false],
      "GET /api/users/by-username/{username}/bookings": ["unmatched", null, false],
      "GET /api/users/{user_id}": ["unmatched", null, false],
    });
    expect(map.skipped).toEqual([
      { key: "GET /health", reason: "listed in actions.ignore" },
      { key: "POST /api/login", reason: "Sentinly's own sign-in action" },
      { key: "POST /api/logout", reason: "would sign the test account out" },
      { key: "POST /api/signup", reason: "Sentinly's own sign-up action" },
    ]);
  });

  it("builds an edit body valid for the owner from the schema and the create body", async () => {
    const map = await collect(FASTAPI_CONFIG());
    const patch = map.actions.find((a) => a.key === "PATCH /api/bookings/{booking_id}");
    expect(patch).toMatchObject({ bodyFrom: "openapi", body: { date: "2027-01-10", note: "{marker}", seats: 2 } });
    const setRole = map.actions.find((a) => a.key === "PATCH /api/admin/users/{user_id}");
    expect(setRole?.body).toEqual({ role: "customer" });
    expect(map.actions.find((a) => a.key === "POST /api/bookings")?.body).toBeUndefined();
  });

  it("merges a recording with OpenAPI without duplicates, keeping OpenAPI's spelling", async () => {
    const har = JSON.stringify({
      log: {
        entries: [
          { request: { method: "GET", url: "http://localhost:8000/api/bookings/7" } },
          { request: { method: "GET", url: "http://localhost:8000/api/reports/7" } },
        ],
      },
    });
    const map = await collect(FASTAPI_CONFIG().replace("openapi: ./openapi.json", "openapi: ./openapi.json\n  har: ./rec.har"), { "rec.har": har });
    const read = map.actions.find((a) => shapeOf(a.method, a.path) === "GET /api/bookings/{}");
    expect(read).toMatchObject({ key: "GET /api/bookings/{booking_id}", sources: ["openapi", "har", "extra"] });
    expect(map.actions.some((a) => a.key === "GET /api/reports/{id}")).toBe(true);
    expect(map.counts).toEqual({ openapi: 24, har: 2, extra: 4 });
  });

  it("uses update_body over everything, and flags edits with no body source", async () => {
    const config = `version: 1
app:
  url: http://localhost:3000
actions:
  extra: ["PUT /api/notes/{id}"]
resources:
  bookings:
    create: POST /api/bookings
    body: { date: "2027-01-10", seats: 2 }
    update_body: { seats: 3 }
    routes: ["PATCH /api/bookings/{id}", "PUT /api/bookings/{id}"]
auth: { type: header }
accounts:
  method: manual
  accounts:
    user: [{ token: a }, { token: b }]
roles: [user]
`;
    const map = await collect(config);
    expect(map.actions.find((a) => a.key === "PATCH /api/bookings/{id}")).toMatchObject({ body: { seats: 3 }, bodyFrom: "update_body" });
    // PUT replaces the whole record, so it keeps the create body's other fields.
    expect(map.actions.find((a) => a.key === "PUT /api/bookings/{id}")).toMatchObject({
      body: { date: "2027-01-10", seats: 3 },
      bodyFrom: "update_body",
    });
    expect(map.actions.find((a) => a.key === "PUT /api/notes/{id}")).toMatchObject({ kind: "unmatched", needsBody: true });
  });

  it("matches nested records to the child resource and names the parent's placeholder", async () => {
    const config = `version: 1
app:
  url: http://localhost:3000
actions:
  extra:
    - "GET /api/bookings/{bookingId}/comments/{id}"
    - "DELETE /api/bookings/{bookingId}/comments/{id}"
    - "POST /api/bookings/{bookingId}/comments/{id}/flag"
resources:
  bookings:
    create: POST /api/bookings
    body: { date: "2027-01-10", seats: 2 }
  comments:
    parent: bookings
    create: "POST /api/bookings/{booking_id}/comments"
    body: { text: "{marker}" }
auth:
  type: cookie
  login: POST /api/login
  body: { email: "{email}", password: "{password}" }
accounts:
  method: manual
  accounts:
    customer: [{ email: a@t, password: p }, { email: b@t, password: p }]
roles: [customer]
`;
    const map = await collectActions(loadConfig("sentinly.yml", tempDir({ "sentinly.yml": config }), {}), http);
    const pick = (key: string) => {
      const a = map.actions.find((x) => x.key === key);
      return a && { kind: a.kind, resource: a.resource, idParam: a.idParam, parentParams: a.parentParams, guessed: a.resourceGuessed ?? false };
    };
    expect(pick("POST /api/bookings/{booking_id}/comments")).toEqual({
      kind: "create",
      resource: "comments",
      idParam: undefined,
      parentParams: ["booking_id"],
      guessed: false,
    });
    expect(pick("GET /api/bookings/{bookingId}/comments/{id}")).toEqual({
      kind: "record",
      resource: "comments",
      idParam: "id",
      parentParams: ["bookingId"],
      guessed: true,
    });
    // Deeper than one record under the create path: not guessed.
    expect(pick("POST /api/bookings/{bookingId}/comments/{id}/flag")?.kind).toBe("record");
    expect(pick("POST /api/bookings/{bookingId}/comments/{id}/flag")?.resource).toBe("comments");
  });

  it("tags public actions and actions limited by only, adding them if no source listed them", async () => {
    const extra = `public:
  - GET /api/bookings/{id}/public
only:
  GET /api/admin/stats: [admin]`;
    const map = await collect(FASTAPI_CONFIG().replace("roles: [customer, staff, admin]", `roles: [customer, staff, admin]\n${extra}`));
    const pub = map.actions.find((a) => a.key === "GET /api/bookings/{id}/public");
    expect(pub).toMatchObject({ public: true, sources: ["extra"], kind: "record", resource: "bookings" });
    expect(map.actions.find((a) => a.key === "GET /api/admin/stats")?.onlyRoles).toEqual(["admin"]);
    expect(map.actions.find((a) => a.key === "GET /api/me")?.public).toBeUndefined();
  });

  it("gives the same order every time", async () => {
    const a = await collect(FASTAPI_CONFIG());
    const b = await collect(FASTAPI_CONFIG());
    expect(a).toEqual(b);
    const sorted = [...a.actions].sort(compareActions);
    expect(sorted.map((x) => x.key)).toEqual(a.actions.map((x) => x.key));
  });
});

describe("sample emails", () => {
  it("gives a field named like an email an address, even with no format, unique on each send", async () => {
    const { sampleObject } = await import("../src/actions/bodies.js");
    const schema = { type: "object", properties: { email: { type: "string" }, backup_email: { type: "string" }, emailed: { type: "boolean" }, full_name: { type: "string" } }, required: ["email", "backup_email", "emailed", "full_name"] };
    expect(sampleObject(schema, {})).toEqual({ backup_email: "sentinly-{unique}@example.com", email: "sentinly-{unique}@example.com", emailed: true, full_name: "sentinly" });
  });
});
