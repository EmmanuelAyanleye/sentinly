import { SAMPLE_DAY } from "../src/actions/sample-date.js";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config/load.js";
import { helperConfigText } from "../src/helpers/config-text.js";
import { bodyFromFields, buildDjangoSetup, djangoPath, djangoSetup, makeDjangoAccounts, removeDjangoAccounts, settingsModule, type DjangoProbe } from "../src/helpers/django.js";
import { HelperError, remoteDatabaseSetting } from "../src/helpers/python.js";
import { tempDir } from "./helpers.js";

const field = (name: string, type: string, extra: Record<string, unknown> = {}) => ({ name, type, max_length: null, blank: false, has_default: false, choices: [], min: null, max: null, ...extra });
const view = (path: string, methods: string[], extra: Record<string, unknown> = {}) => ({ path, methods, view: "V", model: null, fields: [], token_field: null, login_fields: [], ...extra });

function probe(db = { engine: "django.db.backends.sqlite3", host: "", name: "db.sqlite3" }): DjangoProbe {
  const fields = [field("starts", "DateField"), field("qty", "PositiveIntegerField", { min: 1, max: 5 }), field("title", "CharField", { max_length: 200, blank: true, has_default: true }), field("kind", "CharField", { max_length: 10, choices: ["a", "b"] })];
  return {
    database: db,
    roles: [],
    reset_commands: ["reset_test_db"],
    views: [
      view("ping/", ["GET"]),
      view("auth/login/", ["POST"], { token_field: "key", login_fields: ["email", "password"] }),
      view("v1/orders/", ["GET", "POST"], { model: "Order", fields }),
      view("v1/orders/<int:pk>/", ["GET", "PUT", "DELETE"], { model: "Order", fields }),
      view("v1/orders/<int:pk>/close/", ["POST"], { model: "Order" }),
      view("v1/members/<int:id>/", ["GET"]),
    ],
  };
}

describe("the Django helper", () => {
  it("turns URL patterns into actions, naming bare ids after what they are", () => {
    expect(djangoPath("api/bookings/<int:pk>")).toBe("/api/bookings/{booking_id}");
    expect(djangoPath("/api/categories/<int:id>/items/<slug:item_slug>/")).toBe("/api/categories/{category_id}/items/{item_slug}/");
    expect(djangoPath("health")).toBe("/health");
  });

  it("builds a create body from the view's model fields", () => {
    expect(bodyFromFields(probe().views[2]!.fields)).toEqual({ starts: SAMPLE_DAY, qty: 2, kind: "a", title: "{marker}" });
    expect(bodyFromFields([field("code", "CharField", { max_length: 8 })])).toBeUndefined();
  });

  it("writes a whole config with helper-made accounts", () => {
    const dir = tempDir({ "shop/roles.py": 'ROLES = ("buyer", "seller", "admin")\n' });
    const setup = buildDjangoSetup(probe(), { url: "http://127.0.0.1:8010" }, { python: ".venv/bin/python", dir });
    expect(setup).toMatchObject({
      ready: "/ping/",
      auth: { type: "token", login: "POST /auth/login/", body: { email: "{email}", password: "{password}" }, token_field: "key" },
      accounts: { method: "helper" },
      roles: ["buyer", "seller", "admin"],
      reset: ".venv/bin/python manage.py reset_test_db",
      extra: ["POST /auth/login/", "GET /v1/orders/", "GET /v1/members/{member_id}/"],
    });
    expect(setup.resources).toEqual([
      {
        name: "orders",
        create: "POST /v1/orders/",
        body: { starts: SAMPLE_DAY, qty: 2, kind: "a", title: "{marker}" },
        routes: ["GET /v1/orders/{order_id}/", "PUT /v1/orders/{order_id}/", "DELETE /v1/orders/{order_id}/", "POST /v1/orders/{order_id}/close/"],
        destructive: ["POST /v1/orders/{order_id}/close/"],
      },
    ]);
    const cfg = parseConfig(helperConfigText(setup), {});
    expect(cfg.accounts.method).toBe("helper");
    expect(cfg.framework).toBe("django");
    expect(cfg.can_access_others).toBeUndefined();
  });

  it("refuses a database that isn't on this machine", () => {
    const build = (db: Partial<DjangoProbe["database"]>) => () =>
      buildDjangoSetup(probe({ engine: "django.db.backends.postgresql", host: "", name: "x", ...db }), { roles: ["a", "b"] }, { python: "python3", dir: tempDir() });
    expect(build({ host: "db.example.com" })).toThrow(/at db\.example\.com, not on this machine/);
    expect(build({ host: "localhost,10.0.0.9" })).toThrow(/at 10\.0\.0\.9/);
    expect(build({ host: "", service: "prod" })).toThrow(/at prod, not on this machine/);
    expect(build({ host: "localhost" })).not.toThrow();
    expect(build({ host: "/var/run/postgresql" })).not.toThrow();
    // An empty HOST with PGHOST set: the environment check stops it before any Django code loads.
    expect(remoteDatabaseSetting(tempDir(), { PGHOST: "203.0.113.10" })).toMatch(/203\.0\.113\.10/);
  });

  it("reads the settings module from manage.py", () => {
    expect(settingsModule(tempDir({ "manage.py": 'os.environ.setdefault("DJANGO_SETTINGS_MODULE", "mysite.settings")' }))).toBe("mysite.settings");
    expect(settingsModule(tempDir())).toBeUndefined();
  });

  // The real demo, where Django is installed: read it, then make and remove users in a scratch database.
  const demo = join(import.meta.dirname, "..", "demos", "django");
  const python = existsSync(join(demo, ".venv", "bin", "python")) ? join(demo, ".venv", "bin", "python") : "python3";
  // Where Django is meant to be, as in CI's demo-django job, these run and fail without it instead of being skipped.
  const hasDjango = Boolean(process.env.SENTINLY_TEST_DJANGO) || spawnSync(python, ["-c", "import django"], { cwd: demo }).status === 0;
  const scratch = join(tempDir(), "scratch.sqlite3");
  const before = process.env.DEMO_DB;
  afterAll(() => {
    if (before === undefined) delete process.env.DEMO_DB;
    else process.env.DEMO_DB = before;
  });

  // A small project whose backend is named like Postgres (it's SQLite underneath): the helper's
  // own Python must stop on the host the driver would use, before any query.
  function standIn(db: Record<string, unknown>): string {
    return tempDir({
      "manage.py": 'os.environ.setdefault("DJANGO_SETTINGS_MODULE", "proj.settings")\n',
      "proj/__init__.py": "",
      "proj/settings.py": `SECRET_KEY = "x"\nINSTALLED_APPS = ["django.contrib.auth", "django.contrib.contenttypes"]\nROOT_URLCONF = "proj.urls"\nDATABASES = {"default": ${JSON.stringify({ ENGINE: "fake_postgres", NAME: "x.sqlite3", ...db })}}\nUSE_TZ = True\n`,
      "proj/urls.py": "urlpatterns = []\n",
      "fake_postgres/__init__.py": "",
      "fake_postgres/base.py": "from django.db.backends.sqlite3.base import *  # noqa\n",
    });
  }
  it.skipIf(!hasDjango)("stops on the host the database driver would really use, before any query", () => {
    const env = { ...process.env, PATH: `${join(demo, ".venv", "bin")}:${process.env.PATH ?? ""}` };
    const saved = process.env.PATH;
    process.env.PATH = env.PATH;
    try {
      for (const [db, where] of [
        [{ HOST: "", OPTIONS: { host: "203.0.113.10" } }, "203.0.113.10"],
        [{ HOST: "", OPTIONS: { service: "prod" } }, "prod"],
        [{ HOST: "localhost", OPTIONS: { hostaddr: "203.0.113.10", connect_timeout: 3 } }, "203.0.113.10"],
        [{ HOST: "db.example.com" }, "db.example.com"],
      ] as const) {
        const dir = standIn(db);
        expect(() => djangoSetup(dir, { roles: ["a", "b"] })).toThrow(`The Django database is at ${where}, not on this machine`);
        expect(() => makeDjangoAccounts(dir, [{ email: "x@sentinly.test", password: "pw-123456789", role: "a" }])).toThrow(`at ${where}, not on this machine`);
        expect(existsSync(join(dir, "x.sqlite3"))).toBe(false);
      }
    } finally {
      process.env.PATH = saved;
    }
  });

  it.skipIf(!hasDjango)("reads the Django demo, and makes and removes test users in its database", () => {
    process.env.DEMO_DB = scratch;
    expect(spawnSync(python, ["manage.py", "reset_demo"], { cwd: demo, env: process.env }).status).toBe(0);
    const setup = djangoSetup(demo, { canAccessOthers: ["staff", "admin"] });
    expect(setup.roles).toEqual(["customer", "staff", "admin"]);
    expect(setup.resources[0]).toMatchObject({ name: "bookings", body: { date: SAMPLE_DAY, seats: 2, note: "{marker}" } });

    const ids = makeDjangoAccounts(demo, [
      { email: "sentinly-customer-1-abc123@example.com", password: "pw-one-123456", role: "customer" },
      { email: "sentinly-staff-1-abc123@example.com", password: "pw-two-123456", role: "staff" },
    ]);
    expect(ids).toHaveLength(2);
    const count = () =>
      spawnSync(python, ["-c", "import os,sys,django;sys.path.insert(0,'.');os.environ['DJANGO_SETTINGS_MODULE']='demo_site.settings';django.setup();from django.contrib.auth.models import User;print(User.objects.filter(groups__name='staff', username__endswith='@example.com').count())"], { cwd: demo, env: process.env, encoding: "utf8" }).stdout.trim();
    expect(count()).toBe("1");
    expect(removeDjangoAccounts(demo, "abc123")).toBe(2);
    expect(count()).toBe("0");
  });
});
