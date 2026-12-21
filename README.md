# Sentinly

Who can do what in your app, checked on every change.

Sentinly signs in to your app as every kind of user, tries every action, and writes down who can see and do what. It saves that map as a file in your project. Every time the code changes, it runs again and shows only what changed, like "a customer can now read another customer's booking", with one command that replays it so you can see it happen.

## Why

The most common serious bug in web apps is broken access control: one user reading or changing another user's data, or a normal user doing something only an admin should. It's number 1 in the [OWASP Top 10](https://top10.owasp.org/2025/A01_2025-Broken_Access_Control/index.html). Checking it by hand means trying every role against every action, on your own records and on someone else's, and doing it again after every change. Sentinly does that for you.

## Install

With Node 20 or later:

```bash
npx sentinly init           # or: npm install --save-dev sentinly
```

Without Node, download one file for your system from the [latest release](https://github.com/EmmanuelAyanleye/sentinly/releases/latest). Nothing else is needed:

```bash
# Linux (x64). Others: sentinly-linux-arm64, sentinly-macos-arm64, sentinly-windows-x64.exe
curl -fsSLo sentinly https://github.com/EmmanuelAyanleye/sentinly/releases/latest/download/sentinly-linux-x64
chmod +x sentinly && sudo mv sentinly /usr/local/bin/
sentinly --version
```

On macOS, if the file is blocked the first time, run `xattr -d com.apple.quarantine sentinly`. `SHA256SUMS` in the release has each file's checksum. There's no download for Intel Macs yet: use `npx sentinly` there.

## Quick start

Start your app locally against a test database, then:

```bash
sentinly init      # look at the project, ask a few questions, write sentinly.yml
sentinly doctor    # check the config: the app answers, every test account signs in
sentinly map       # try everything, write sentinly/sentinly.lock and open the report
```

Read the report, mark what's expected, and commit `sentinly.yml` and `sentinly/sentinly.lock`. From then on:

```bash
sentinly check     # run again; exit 1 and show only what changed since the lock
sentinly replay <id>      # send one finding's request again, with the answer and a curl line
sentinly approve <id>     # accept a change as expected (or --all), into the lock
sentinly review    # mark entries Expected or Wrong in the report, on localhost
```

Every command takes `--config <path>`, `--json` (for CI or an AI coding tool) and `--url <address>` (the app's address this time). `map` and `check` take `--role` and `--action` to run part of the app.

## Framework helpers

`init` works on any stack: it reads what it can from the code and leaves clear blanks for the rest, and `doctor` names any blank left. For these it does more:

| Framework | What the helper does |
|---|---|
| **FastAPI** | Loads the app with your project's Python and reads every route, its dependencies and the OpenAPI description. Writes the whole config, with role-only actions from `require_<role>` dependencies |
| **Django** | Reads the URL patterns and each view's model. Makes the test users straight in the test database, in groups named after the roles, and removes them after |
| **Supabase** | Reads the local stack and its schema. Makes test users with the local admin key, then checks row-level security as each user inside transactions that are rolled back, plus storage buckets and edge functions |

Helpers only ever work with a database on your own machine. They refuse any setting that points elsewhere, before loading your code.

## In CI

The [GitHub Action](action/README.md) runs `sentinly check` on each pull request, comments what changed, and fails the job when anything did. Your workflow starts the app and its test database; see the [example workflow](docs/example-workflow.yml).

## What it checks

- **Every action as every role**, on the account's own records, on another account's of the same role, on each other role's, and signed out. It also tries organisations, plans and API keys.
- **Proof, not guesses.** Each record carries a unique marker, so another account's data coming back is seen, not assumed.
- **The tricks:**
  - extra fields like `role` or `owner_id` on create and edit;
  - other spellings of a refused request (HEAD, method override, letter case, id formats);
  - broken and forged tokens;
  - other accounts' values swapped into query strings and bodies;
  - file links opened by others;
  - answers that leak, like private fields, chatty errors, CORS or counts.
- **A lock file in your repo.** One entry per line, sorted, so a changed permission is one changed line in a diff.
- **A report you can read.** One HTML page: a who-can-do-what grid, findings in plain sentences with a suggested fix in your framework's terms, and what it couldn't check.

The full config is described in [docs/config.md](docs/config.md).

## Safe by design

- Runs only against your own machine (`localhost`, `127.0.0.1` or `::1`), and refuses any other address before sending anything.
- Asks you to confirm the app uses a test database before it writes anything.
- Only touches records it created itself, and cleans up after each run, or runs your `reset` command.
- Keeps passwords, tokens and keys out of everything you read or commit: the lock, the report, the raw results and its output. Its own project key stays in `sentinly/state.json`, which git ignores.
- Never changes your code or permissions. It reports, shows proof and suggests a fix. A person decides.
- Free and open source. No sign-up, no tracking, no AI.

## Developing Sentinly

```bash
npm ci && npm test && npm run build
npm run build:binary      # bin/sentinly-<os>-<arch>, one file with Node inside
```

The demo apps in [`demos/`](demos) have planted holes, and [`e2e/demo-checks.mjs`](e2e/demo-checks.mjs) checks Sentinly finds each one. [`e2e/realapp`](e2e/realapp) maps a real open-source app it wasn't built for. [`e2e/acceptance.mjs`](e2e/acceptance.mjs) runs both and goes through version 1's acceptance list item by item. CI runs it on every pull request.

## Licence

MIT
