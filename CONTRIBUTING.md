# Contributing

Bug reports, fixes and docs changes are all welcome.

For a small fix, just open a pull request. For anything big, like a new framework or a change to how results are decided, [open an issue](https://github.com/EmmanuelAyanleye/sentinly/issues) first so we can agree on it before you spend time on it.

Found a security problem? Don't open an issue. See [SECURITY.md](SECURITY.md).

## Set it up

You need Node.js 20 or newer. Fork the repo, then:

```bash
git clone https://github.com/<your-username>/sentinly.git
cd sentinly
npm ci
npm run build
node dist/cli.js --help
```

Don't clone it into your computer's temp folder. Sentinly lets the app it's testing write there, so some of the tests that check it can't write anywhere else will fail.

To try your build on another project, run it from that project's folder:

```bash
node /path/to/sentinly/dist/cli.js
```

## Run the tests

```bash
npm run typecheck
npm test
```

`npm test` takes about a minute. A few tests are skipped if you don't have Django or FastAPI installed. To run one file:

```bash
npx vitest run test/report.test.ts
```

If you changed how `npx sentinly` runs an app, run it on the Express demo too. This one needs Node.js 22.13 or newer:

```bash
npm run build
npm ci --prefix demos/express
node e2e/one-command-checks.mjs
```

If you changed the Firebase part, there's a check for that as well. It needs Java 21 or newer and the Firebase CLI, and takes a few minutes:

```bash
npm run build
firebase setup:emulators:firestore
node e2e/firebase-checks.mjs
```

The second line downloads Firebase's emulator, so you only need it the first time. Without it, the checks download it several times at once and some of them fail.

Most of the apps in `demos/` have security holes on purpose, listed in a `HOLES.md` next to the code. Please don't fix them.

## Open a pull request

1. Make a branch from `main`.
2. Keep it to one change.
3. Add a test with every fix. It should fail without your change.
4. Run `npm run typecheck` and `npm test`.
5. Open the pull request against `main`. Say what was wrong, what you changed and how you tested it.

The pull request template has a few headings from when the project was being planned. Delete the ones that don't fit.

If you used AI for any of it, say so in the pull request and say what for. That's fine, but you should understand the change and have run it yourself.
