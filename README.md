# Sentinly

Who can do what in your app, checked on every change.

Sentinly signs in to your app as every kind of user, tries every action, and writes down who can see and do what. It saves that map as a file in your project. Every time the code changes, it runs again and shows only what changed, like "a customer can now read another customer's booking", with one command that replays it so you can see it happen.

## Why

The most common serious bug in web apps is broken access control: one user reading or changing another user's data, or a normal user doing something only an admin should. It's number 1 in the [OWASP Top 10](https://top10.owasp.org/2025/A01_2025-Broken_Access_Control/index.html). Checking it by hand means trying every role against every action, on your own records and on someone else's, and doing it again after every change. Sentinly does that for you.

## Try it

In your project's folder, with Node 20 or later:

```bash
npx sentinly
```

That's all, for a Node.js API whose database is a file, like SQLite. It's tested with Express; other servers with `app.get("/path", …)` style routes may work too. There's nothing to set up:

1. It starts **its own copy** of your app, on a new and empty database.
2. It works out how people sign up and in, which kinds of user there are, and what each form sends.
3. It works out what's meant to be public from your docs, your code and the pages that call each action, and lists every guess with its reason under Assumptions in the report. It asks you only about the ones it isn't sure of.
4. It tries everything as everyone, opens the report, and deletes the copy.

**Your own app isn't touched.** Not its database, its files, its running server or its `.env`. While it's a copy, your app's code can't connect to anything but itself, so no email is sent and no payment is made, and it can't change a file outside the copy and the temp folder. The only things added to your project are `sentinly.yml` and the `sentinly/` folder.

Sentinly can promise that only for code it can watch, which is what runs in Node.js. So:

- **It won't start** a script that runs Bun, Deno, Docker, a shell script or any other program, one that sets `NODE_OPTIONS`, one that installs packages, or one that leads out of the copy by a full path. It also won't load a database package it can't check, or start a Prisma app when it isn't sure where the database is. It says why, and you can set those up in steps (below).
- **If your app can't start without its `.env`**, the copy gets one made from yours. It keeps the names, and only values that are clearly harmless, like `true`, a port or `http://localhost:3000`. Every other value is replaced with a random one, and addresses of databases, caches and queues are left out. Without a `.env`, it's made from `.env.example`, and a secret left empty there gets a random value.
- **It tells you at the end** when your app's own code started another program or loaded native code Sentinly doesn't know. It can't say what those did. Every command your code gives a shell is read first, through pipes, `;`, `&&` and nested shells. One that would change a file outside the copy fails, like `echo x > /your/file` or `cp a /your/file`. A git command that does more than read, like `git commit`, runs and is named.
- **Reading isn't blocked.** If your app reads a file by its full path, the copy reads that same file.

Run the same command again any time. From the second time on, it shows only what changed. A route you've added since is tried too, or named when Sentinly can't tell how to try it.

If a guess is wrong, mark it Wrong in the report and run the command it gives you, like `npx sentinly --fix a3832f27c`. Sentinly saves the correction in `sentinly.yml`, runs again, and never asks about it again. `--right` settles a guess that's right.

With `--yes` or `--json` nobody is asked. What Sentinly isn't sure about is marked unsure and counts as not public, so a hole is never hidden. Only clear staff names (`admin`, `staff`, `support`, `moderator`, `superuser`) count as allowed to see other people's things. A route with no sign-in check isn't taken for public because of that: it's also what a hole looks like. Sentinly is only sure when your docs, your OpenAPI file or a comment says outright that this very route is for anyone, or its whole path is a plain one like `/health` or `/login` and nobody's data came back. Weaker signs, like a page anyone can open that calls it, or a comment inside the function, leave it unsure.

If your app has several kinds of user and keeps them in SQLite, Sentinly needs Node 22.13 or newer to make one of each. On an older Node it stops and says so. If it can't make one of the kinds your code names for another reason, it says that at the end and in the report.

Sentinly makes its own test users, so your app has to let it. Any of these will do:

- People sign up and sign in with a password.
- The first account is the admin, who adds the others. It can come from a setup page, the first sign-up, your settings or the app itself.
- People sign in with a link, and the app prints that link in its console on a developer's computer.

Some apps can't be tested this way, and Sentinly says which of these it is before it starts anything: no accounts at all, one password everybody shares, only Google or another service to sign in with (a test user there would be a real account, and Sentinly never uses those), nearly everything over WebSockets, a desktop app, or a server that isn't Node.js.

If your app starts in an unusual way, say how: `npx sentinly --start "node server.js"`.

When your app answers "too many requests" (429), Sentinly waits and sends that request again, up to three times. It takes a 429 to mean the app did nothing with it. If yours saves something first and answers 429 after that, the same thing is saved more than once. A request that gets no answer at all is never sent again.

## Firebase projects

If your project has `firestore.rules`, the same command tests those rules:

```bash
npx sentinly
```

It needs two free programs, and says how to install whichever is missing: Java 21 or newer, and the Firebase CLI (`npm install -g firebase-tools`).

1. It starts Firebase's own Firestore emulator on your computer, with a copy of your rules and an empty database.
2. It works out your collections, whose each record is, and the kinds of user, from your rules and your code. It asks only about what it isn't sure of.
3. It reads, lists, creates, updates and deletes as each kind of user and signed out, on their own records and on others'. It also tries to give a record away, take one over, make itself an admin, delete fields your rules protect, add ones they don't name, and leave out ones your app always sends.
4. The report names the rule that let each finding through, with its line, and what to write instead.

**Your real Firebase project isn't used.** The emulator runs under a made-up project name, without your sign-in or keys, so it can't reach your data.

Only Firestore's rules are tested so far. If your project also uses Storage, Realtime Database or Cloud Functions, the report says they weren't checked. The same goes for roles inside one record or team, like a viewer who could make themselves that team's admin. An API in the same project isn't tested in that run either, and Sentinly says how to test it.

Rules can ask for things Sentinly can't work out. When your rules let somebody do something and nobody it tried got through, it says so instead of calling that rule safe.

## Other apps

For Postgres, MySQL and MongoDB apps, and for Python and Supabase projects, set it up in steps. Start your app locally against a test database, then:

```bash
npx sentinly init      # look at the project, ask a few questions, write sentinly.yml
npx sentinly doctor    # check the config: the app answers, every test account signs in
npx sentinly map       # try everything, write sentinly/sentinly.lock and open the report
```

A website without a server or Firestore rules of its own has nothing for Sentinly to test.

## Contribute to other projects

Sentinly can look for access holes in an open-source project you'd like to help. Clone it, then in that folder:

```bash
npx sentinly contribute
```

That runs somebody else's code, so it's kept away from yours:

- It says what it's about to do and asks, the first time for every new repo.
- Everything runs inside [Docker](https://docs.docker.com/get-started/get-docker/): the app, its packages and Sentinly's own tests. Only files Git tracks go in. Your home folder, your keys, your settings and any `.env` stay out.
- It's online only while the packages install, and then only to public addresses. While it's being tested it has no network at all.
- Without Docker it explains the risk and stops, unless you say yes to that by itself. `--yes` isn't enough. It never installs the project's packages on your computer.

Everything is tried twice, on two fresh copies. What doesn't happen both times is dropped, and the summary says so. It ends with a short list of the holes, and exits with 1 when there are any to report, 0 when there are none and 2 when it couldn't test the project or the app stopped answering before the end. A 0 also covers "Unsure", so read what it says before you call a project clean. What it couldn't try, what nobody got through (the owner included) and what it can't judge is listed as unsure, and then it doesn't say "No holes found". The same goes for a request that got no answer, and for an app that stopped before the end. The details go in `~/.sentinly/contribute/`, not in the clone.

**An app that's written to fool Sentinly can fool it.** Sentinly's tests run in the same container as the app, as the same user. So the app can get at the test while it runs and change what it reports: hide a hole, or make one up. An app could also just behave while it's being tested. What comes out of the container is only read as data, so this is about whether you can believe the result, and not a way out of Docker. For an ordinary project with ordinary mistakes it makes no difference. But "No holes found" doesn't show that code you don't trust is safe.

Then look at one of them:

```bash
npx sentinly contribute show 1
```

You get a draft of the report: what's wrong, commands that show it happen, the request and the answer, why it matters, and a suggested fix with the file and line. It also says where to send it. A hole goes to the project's private form or security contact. If there isn't one, you get a public issue that asks for a contact and says nothing about the hole.

Before that, Sentinly reads the project's contributing and security files and shows you the lines that matter, like a rule against AI-written reports. Every line about AI is shown, and AI stays off unless one of them clearly allows it. It also searches the project's issues and pull requests on GitHub, open and closed, so you don't report what somebody else already did. It can't see private reports, so it never says a hole is new, only that it found no match. GitHub allows more searches with a token, so set `GITHUB_TOKEN` if you run into its limit.

If you'd like to fix it as well, change the code in the clone and run:

```bash
npx sentinly contribute verify 1
```

That tries the same finding on your changed code, and then everything else. It passes when the hole is closed, nothing else opened, and people can still get to their own things. Taking the whole route out doesn't pass when its owners were using it. Neither does a fix whose edit or delete now does something else as well, as far as Sentinly can see. After each of those it looks at the owner's account, another user's account, and one other record of every kind for both of them.

There are limits to that check:

- For each user it reads three records of every kind, so a fix that only works for somebody's first three records passes.
- After an edit or a delete by the owner, it looks at one other record of every kind, for them and one other user. What happens to their other records, or to a third user's, it doesn't see. The same goes for anything the app has no way to read, like a field that isn't in its answers.
- If the edit or delete already changed a field somewhere else before the fix, that field isn't compared, whatever is in it now.
- A value that moves with the clock, like "just now" or "3 days ago", isn't compared, because it's different each time anyway. Neither is a field that changes every time it's read, like a view counter.

So read the change yourself too.

`contribute show` also has a prompt you can paste into your own coding agent, unless AI is off for the project. In it, everything from the draft is quoted as information, so nothing written in the repo reads as a task for your agent. Once the check has passed, `npx sentinly contribute pr 1` writes the text of a pull request, with the results before and after your fix. A pull request is public, so agree on the timing with the maintainer first.

**Nothing is sent to anyone.** You read the draft, change what you like and send it yourself. It ends with a line that says it was found with Sentinly, and you can take that out. Sentinly also can't know what a project shares on purpose, like posts anyone may read. Read the project's docs before you report something, and follow its security policy.

### With an AI key, if you like

Everything above works without one. If you have a key for an AI, it can help in three places: setting up, where Sentinly's own guesses aren't sure; reading the code for things to try next; and wording the draft, with a fix for that code.

```bash
export SENTINLY_AI_KEY=...     # a Gemini key, which has a free plan
npx sentinly contribute
```

For another one, set `SENTINLY_AI_URL` and `SENTINLY_AI_MODEL` as well. Any address that takes OpenAI-style requests works, also a model on your own computer. With Ollama that's `SENTINLY_AI_URL=http://localhost:11434/v1`, and no key.

**The AI never decides what's a hole.** Sentinly turns its ideas into tests and runs them like the others, twice. An idea it can't test is listed as worth reading, and gets no draft.

Before anything is sent, you see who gets it, which files and about how much, and you're asked. Only you can say yes to that, in a terminal: `--yes` doesn't count, and with `--json` or in CI nothing is sent. If it needs more files later, you're asked about those too. `.env` files, files that hold keys, database dumps and anything Git ignores are never sent. Passwords and keys that Sentinly recognizes in the code are replaced with `[hidden]` first. It can't recognize all of them, so look at the list of files before you say yes. Some free plans, like Gemini's, use what you send to improve their products, so don't use one for private code. Sentinly has no key of its own, and doesn't save or print yours.

In a Firebase project with a key and Docker, Sentinly can also run the project's own Cloud Functions, against the same emulator. That shows what a bad record does to other people: a reply in somebody else's name, or a job that stops for everyone. It does that for functions that run at set times or when a document is added.

The AI stays off for a project that says no to AI help, or mentions it without clearly allowing it, and you see the line. If it helped with a draft, the draft says that. `--no-ai` leaves it out for one run.

### What it works for

It works for the same projects as `npx sentinly`: Node.js APIs where it can make test users (a sign-up, a first admin who adds everybody, or sign-in links the app prints) and a database in a file, and Firestore rules. For anything else it says why it can't. `--start` and `--folder` help when it can't tell how the app starts, and `--verbose` shows every step.

## After the first run

Read the report, then commit `sentinly.yml` and `sentinly/sentinly.lock`. The lock file is who can do what today. From then on, run `npx sentinly` again whenever you like to see what changed. It exits with 1 when something did. The first run exits with 0 whatever it finds, risky or unsure, and any run exits with 2 when the app couldn't be tested or stopped answering before the end. These do one part each:

| Command | What it's for |
|---|---|
| `npx sentinly check` | After you change your code: try everything again and show only what's different from the lock file. Exits with 1 when something is, so it can stop a pull request, and with 2 when the app couldn't be tested or stopped answering before the end |
| `npx sentinly replay <id>` | See one result for yourself: sends that one request again and shows the answer |
| `npx sentinly approve <id>` | A change is what you wanted: save it in the lock file, so it isn't reported again. `--all` takes every change, but leaves a risky entry alone when the last run got no answer about it or didn't try it |
| `npx sentinly review` | Go through the results in your browser and mark each one Expected or Wrong |

An `<id>` is the short code beside each result, in the report and in what `check` prints. `npx sentinly --help` lists every command and option.

Every command takes `--config <path>`, `--json` (for CI or an AI coding tool) and `--url <address>` (an app that's already running, this time). `map` and `check` take `--role` and `--action` to run part of the app.

## Install

`npx sentinly` needs no install. To keep one version in your project: `npm install --save-dev sentinly`. Either way, start every command with `npx`: `sentinly` by itself gives "command not found".

Without Node, download one file for your system from the [latest release](https://github.com/EmmanuelAyanleye/sentinly/releases/latest). Nothing else is needed:

```bash
# Linux (x64). Others: sentinly-linux-arm64, sentinly-macos-arm64, sentinly-windows-x64.exe
curl -fsSLo sentinly https://github.com/EmmanuelAyanleye/sentinly/releases/latest/download/sentinly-linux-x64
chmod +x sentinly && sudo mv sentinly /usr/local/bin/
sentinly --version
```

Installed this way, leave out the `npx`: `sentinly`, `sentinly check` and so on.

On macOS, if the file is blocked the first time, run `xattr -d com.apple.quarantine sentinly`. `SHA256SUMS` in the release has each file's checksum. There's no download for Intel Macs yet: use `npx sentinly` there.

## Framework helpers

`init` works on any stack: it reads what it can from the code and leaves clear blanks for the rest, and `doctor` names any blank left. For these it does more:

| Framework | What the helper does |
|---|---|
| **FastAPI** | Loads the app with your project's Python and reads every route, its dependencies and the OpenAPI description. Writes the whole config, with role-only actions from `require_<role>` dependencies |
| **Django** | Reads the URL patterns and each view's model. Makes the test users straight in the test database, in groups named after the roles, and removes them after |
| **Supabase** | Reads the local stack and its schema. Makes test users with the local admin key, then checks row-level security as each user inside transactions that are rolled back, plus storage buckets and edge functions |

Helpers only ever work with a database on your own machine. They refuse any setting that points elsewhere, before loading your code.

## In CI

The [GitHub Action](action/README.md) runs `npx sentinly check` on each pull request, comments what changed, and fails the job when anything did. If `npx sentinly` set your project up, the workflow only installs your packages: Sentinly starts its own copy there too. Otherwise the workflow starts the app and its test database. The [example workflow](docs/example-workflow.yml) shows both.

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
- **Fewer false alarms.** What a request made is its caller's own, so the token or receipt in the answer to a new order isn't a leak. A key every account gets, or somebody else's inside your own record, still is. Data anyone can already see isn't another account's: only the fields that aren't public are named. An action that had nothing to change on a new record is listed as not checked, with what would show its effect.
- **A lock file in your repo.** One entry per line, sorted, so a changed permission is one changed line in a diff.
- **A report you can read.** One HTML page: a who-can-do-what grid, findings in plain sentences with a suggested fix in your framework's terms, and what it couldn't check.

The full config is described in [docs/config.md](docs/config.md).

## Safe by design

- Runs only against your own machine (`localhost`, `127.0.0.1` or `::1`), and refuses any other address before sending anything.
- With `npx sentinly`, runs only on its own throwaway copy: a new database, none of your settings, and no connection to anything else.
- With an app you started yourself (a `sentinly.yml` with no `start`), asks you to confirm it uses a test database before it writes anything, and says at the end that it ran there and what it couldn't remove.
- On an app where fields change by themselves, like a view counter or the time a record was last read, a run sends more requests and makes a few more records of each kind for every account. That's how it tells those changes from what a request did. Keep it in mind before you put your own app's address in `sentinly.yml`, where those records go in the database that app uses.
- Only touches records it created itself, and cleans up after each run, or runs your `reset` command.
- Keeps passwords, tokens and keys out of everything you read or commit: the lock, the report, the raw results and its output. Its own project key stays in `sentinly/state.json`, which git ignores.
- Never changes your code or permissions. It reports, shows proof and suggests a fix. A person decides.
- Free and open source. No sign-up and no tracking. Only `contribute` can use an AI, and only with a key you give it.

## Developing Sentinly

```bash
npm ci && npm test && npm run build
npm run build:binary      # bin/sentinly-<os>-<arch>, one file with Node inside
```

The demo apps in [`demos/`](demos) have planted holes, and [`e2e/demo-checks.mjs`](e2e/demo-checks.mjs) checks Sentinly finds each one. [`e2e/firebase-checks.mjs`](e2e/firebase-checks.mjs) does the same for the four Firebase demos, on Firebase's real emulator. [`e2e/realapp`](e2e/realapp) maps a real open-source app it wasn't built for. [`e2e/acceptance.mjs`](e2e/acceptance.mjs) runs both and goes through version 1's acceptance list item by item. CI runs it on every pull request.

Want to help? Read [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, follow [SECURITY.md](SECURITY.md) and don't open a public issue.

## Licence

MIT
