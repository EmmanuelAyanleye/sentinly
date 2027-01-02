# sentinly.yml

`npx sentinly init` writes this file, and a framework helper fills all of it in. This page lists every key, for checking the guesses and filling the blanks. `npx sentinly doctor` checks the result.

Values in `${NAME}` come from environment variables, so passwords don't sit in the file. `{email}`, `{username}` (a short one, for apps that sign in with it), `{password}`, `{role}`, `{user_id}`, `{org_id}` and `{marker}` are filled in by Sentinly, and `{unique}` is different every time, for fields the app keeps unique, like a user's email. `{in_25_days}` is the day it is 25 days from now, like 2031-05-27, and any number of days works. If your app refuses that day, Sentinly tries others: 6 days and 1 day ahead, then 80, 170 and 300.

Actions are written `METHOD /path`, like `PATCH /api/bookings/{id}`. Any spelling of a placeholder matches (`{id}`, `{booking_id}`).

```yaml
version: 1
app:
  url: http://localhost:8000
  ready: /health
framework: auto
actions:
  openapi: /openapi.json
resources:
  bookings:
    create: POST /api/bookings
    body: { date: "{in_25_days}", seats: 2, note: "{marker}" }
    routes: [GET /api/bookings/{id}, PATCH /api/bookings/{id}, DELETE /api/bookings/{id}]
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
  admin: { email: "${SENTINLY_ADMIN_EMAIL}", password: "${SENTINLY_ADMIN_PASSWORD}" }
roles: [customer, staff, admin]
can_access_others: [staff, admin]
reset: python manage.py flush --no-input
```

## The app

| Key | Default | What it is |
|---|---|---|
| `version` | | Always `1` |
| `app.url` | | Where the app runs. Must be `localhost`, `127.0.0.1` or `::1`. `--url` replaces it for one run |
| `app.ready` | | A path that answers 2xx once the app is up. Waited for before a run |
| `framework` | `auto` | `auto`, `fastapi`, `django`, `supabase`, `firebase` or `none`. Picks the helper and the fix hints' terms |
| `start` | | How Sentinly starts its own throwaway copy of the app for each run: `command`, `folder` (from this file's; one outside the project is refused), `prepare`, `env` (settings only the copy gets) and `settings`. See below |
| `reset` | | A command that resets the test database, run before and after each run. Strongly recommended: without it, Sentinly only sends writes it can undo |

### A throwaway copy

`npx sentinly` writes `start` for you:

```yaml
start:
  command: npm run dev
  folder: server
  env: { WRITE_LIMIT_PER_MINUTE: "1000000" }   # rate limits, raised so they don't cut a run short
```

With it, `map`, `check`, `replay` and `doctor` each copy the project's code to a temporary folder, start it on a free port with an empty database, and delete it afterwards. Nothing needs resetting.

- **Not copied:** `.env` files, database files, `.git`, and what git ignores apart from built code. Installed packages are linked, and can't be written to. Prisma's generated client is the exception: the copy gets its own.
- **The copy can't connect to anything but itself,** listens only on this machine, and gets none of your environment and an empty home folder. It can't change files outside itself and the temp folder, and a SQLite file anywhere else opens as a new, empty one. This is enforced inside every Node.js process and worker it runs, and a process that runs without it is stopped.
- **Not started at all:** a `command` or `prepare` that runs something other than Node.js (Bun, Deno, Docker, a shell script), sets `NODE_OPTIONS`, installs packages, leads out of the copy by a full path, or stops whatever is on a port. The same goes for a Prisma app whose database isn't surely in the copy, and packages like DuckDB, LMDB or `pg-native`, which open files or connections in native code.
- **Not covered, and named at the end of the run and in the report:** a program that isn't Node.js, started by your app's own code, and native packages Sentinly doesn't know. Commands that only look (`cat`, `ls`, `git log`, `git status`) and file commands that stay in the copy aren't named. A redirect, `cp`, `mv`, `rm`, `tee` and the like that lead outside the copy fail instead, and so does a redirect whose file can't be told before it runs. Reading files outside the copy isn't blocked either.
- **`prepare`** runs first, for an app whose tables are made by a step of its own, like `npm run db:migrate`. When Prisma's schema is in another package of the workspace, Sentinly makes the tables from it without one.
- **If you stop it,** with Ctrl+C or by closing the terminal, the copy and its folder go too.
- **`settings: stand-in`** gives the copy a `.env` made from yours, for an app that can't start without one. It keeps only values that are clearly harmless: `true`, small numbers, words like `development`, pages on this machine like `http://localhost:3000`. Everything else gets a random value, whatever its name. Addresses of other machines, and of databases, caches and queues on this one, are left out.
- **Routes added later:** each run compares the code with this file. A new route is tried when it needs nothing Sentinly doesn't know, and shows up as a change. One that needs a body or a record is named instead, and `check` exits 1, until you add it under `actions.bodies` or `resources`, or list it under `actions.ignore`.
- **`app.url`** is only the address the lock file and the report show.
- **`--url`** uses an app that's already running instead.

### Firestore rules

For a Firebase project, `npx sentinly` writes a much shorter file, and nothing else in this page applies but `roles`, `can_access_others`, `public`, `shared` and `assumptions`:

```yaml
version: 1
framework: firebase
firebase:
  rules: firestore.rules   # from this file's folder, and inside the project
roles: [customer, admin]
can_access_others: [admin]
shared: [GET /reviews]
```

Actions are written like an API's. For a collection matched as `/orders/{orderId}`: `GET /orders` lists, `POST /orders` creates, `GET /orders/{orderId}` reads one, and `PATCH` and `DELETE` on it update and delete.

- **`roles`** are the kinds of user your rules tell apart. A name that isn't in the rules is tried as anybody who's signed in.
- **`map`, `check`, `replay` and `doctor`** all run the rules in Firebase's local emulator, and stop it afterwards. There's no address to give, so `--url` is refused.
- **In CI,** the job needs Java 21 and the Firebase CLI: `actions/setup-java`, then `npm install -g firebase-tools`.

## Where actions come from

| Key | Default | What it is |
|---|---|---|
| `actions.openapi` | | An OpenAPI description: a path on the app, or a file |
| `actions.har` | | A browser recording (`.har`) of someone using the app. Ids in its paths become `{id}`, and its bodies are used for edits |
| `actions.extra` | `[]` | More actions, typed by hand |
| `actions.ignore` | `[]` | Actions never to try, like `POST /api/logout` |
| `actions.bodies` | `{}` | What to send with an action, like `POST /api/me/avatar: { url: "https://example.com/a.png" }`. Comes before every other source |
| `actions.unsure` | `[]` | Actions `npx sentinly` couldn't find a working body for. Not tried, and listed in the report. Give one a body under `actions.bodies` to have it tried |

## Records

`resources` names each kind of record users own, and how one is made. Each test account makes its own, with a unique marker in a text field, so another account's data is recognised when it comes back.

| Key | Default | What it is |
|---|---|---|
| `create` | | The action that makes one |
| `body` | `{}` | Its body. Put `"{marker}"` in a text field |
| `id_field` | `id` | Where the new record's id is in the answer. With the default, an `id` one level down counts too: under a key named for the record (`{ "job": { "id": … } }` for `jobs`), or in an object that is the whole answer (`{ "data": { "id": … } }`). Never when the answer has an id-like key of its own, like `jobId`: set `id_field` to it |
| `routes` | `[]` | Every action on one record. Matched by path when left out |
| `update_body` | | The body for edits. Built from the OpenAPI schema when left out; required without one |
| `destructive` | `[]` | Actions beyond DELETE that use a record up, like a cancel. Each try gets a fresh copy |
| `parent` | | The resource this one belongs to, like comments to a post |

## Signing in

| `auth.type` | Keys | What it is |
|---|---|---|
| `token` | `login`, `body`, `token_field` (`access_token`), `header` (`Authorization`), `scheme` (`Bearer`), `encoding` (`json` or `form`) | Log in, then send the token from the answer |
| `cookie` | `login`, `body`, `encoding` | Log in, then send the cookies it set |
| `header` | `header`, `scheme` | Each account's `token` is sent as is |

For an app behind a double-submit CSRF guard, where every write (the login too) has to send back a token, add `auth.csrf`:

```yaml
auth:
  csrf:
    from: GET /auth/csrf      # the request that hands out the token
    field: csrfToken          # where the token is in its answer; or cookie: <the cookie that holds it>
    header: X-CSRF-Token      # the header writes send it back in (the default)
```

Sentinly fetches a token for signed out and for each account, and sends it with every request. Without one, the guard would refuse every write, and a write that shouldn't be allowed would look refused for the wrong reason. `init` fills this in when it finds a route like `GET /auth/csrf`. Some apps only compare a cookie with a header and let their own page make the value up. For those, leave `from` out and set `cookie` to the cookie's name.

For an app that signs people in with a link and no password, and prints that link in its console, add `auth.link`. It needs `start`, because Sentinly only reads what its own throwaway copy prints:

```yaml
auth:
  type: cookie
  link:
    send: POST /auth/magic-link       # asks for a link
    body: { email: "{email}" }
  login: POST /auth/verify            # takes the token that's in the link
  body: { token: "{link_token}" }     # for a GET, this goes in the address
```

## Test accounts

Two accounts per role, plus one per role in a second organisation when `tenants` is set.

| `accounts.method` | Keys | What it does |
|---|---|---|
| `signup` | `signup`, `signup_body`, `user_id_field` (`id`), `signup_role`, `set_role`, `set_role_body`, `role_bodies`, `admin`, `first_admin` | Signs each account up through the app, then the test super admin (`admin`) gives it its role. `role_bodies` holds per-role bodies for roles that are really plans, like `pro_customer: { role: customer, plan: pro }`. When there's only one role, signup gives it, and `set_role` and `admin` can be left out. The same goes when `signup_body` has `"{role}"` in it. With `start`, `role_column` (like `users.role`) sets each role straight in the copy's own database, with no admin account. For an app nobody can sign up to alone, `first_admin` says where its first admin comes from, and `signup` is then sent as that admin. Give it one of `create` and `body` (the request that makes the first account), `settings` (the ones your app makes it from when it starts, like `ADMIN_PASSWORD: "{password}"`) or `built_in` (the `name` and `password` of one your app comes with). It only works with `start`, so it's only ever made in the throwaway copy |
| `seed` | `command`, `accounts` | Runs your command, then signs in as the accounts it lists |
| `manual` | `accounts` | Signs in as the accounts it lists: per role, `email` and `password` (or `token`), and `tenant` (1 or 2) |
| `helper` | | The Django or Supabase helper makes them straight in the local test database, and removes them after |

## Roles and what's allowed

| Key | Default | What it is |
|---|---|---|
| `roles` | | Every kind of user. Signed out (`anonymous`) is always added |
| `can_access_others` | | Roles allowed to act on other accounts' records, like staff. Their tries are "expected", not red. Left out, every such try is "needs review" |
| `tenants` | | For apps where users belong to organisations: `create` (the action that makes one), `body`, `id_field`, and `field`, the signup field that ties a user to one |
| `can_access_other_tenants` | `[]` | Roles allowed across organisations, like a platform admin |
| `roles_not_tried` | `[]` | Kinds of user the code names that Sentinly couldn't make a test user of. Written by `npx sentinly`, and said at the end of every run |
| `only` | `{}` | Actions only some roles may use, like `GET /api/admin/stats: [admin]`. Any other role that gets through is red |
| `public` | `[]` | Actions anyone may use on purpose. Shown as expected |
| `shared` | | Firestore rules only: actions that are on purpose for everyone who's signed in, on other people's records too |
| `assumptions` | | Written by `sentinly`: why it put each action in `public` or left it out (`assumptions.public`), and each role in `can_access_others` or not (`assumptions.roles`), with `confidence` (`high` or `low`), `reason` and `by` (`guess`, or `you` once somebody corrected it with `--fix` or confirmed it with `--right`). The two lists are what counts; this only explains them |
| `api_keys` | `{}` | Roles that sign in with a key: `of` (the role that owns it), `create` and `body` (how one is made), `key_field` (`key`), `header` (`X-API-Key`), `scheme` |
| `denied_when` | `[]` | The app's own signs that a request was refused, like `{ status: 200, body_contains: '"success":false' }` |
| `extra_fields` | `[]` | More field names for the extra fields check, added to the built-in list (`role`, `is_admin`, `owner_id`, `user_id`, `org_id`, `verified`, `plan`) |
| `max_pages` | `5` | How many pages of a list to follow |
| `supabase.role_column` | | Supabase: where a user's role lives, like `public.profiles.role`. Left out, it goes in the user's `app_metadata` |

## Files Sentinly writes

| File | Commit it? | What it is |
|---|---|---|
| `sentinly.yml` | Yes | This file |
| `sentinly/sentinly.lock` | Yes | The approved map: one entry per line, sorted |
| `sentinly/sentinly.lock.new` | No | A new map when a lock already exists (`map --force` overwrites the lock) |
| `sentinly/report.html` | No | The report |
| `sentinly/runs/` | No | Each run's raw results |
| `sentinly/state.json` | No | Your test-database confirmation and the project key |

`sentinly/.gitignore` keeps the ones not to commit out of git.
