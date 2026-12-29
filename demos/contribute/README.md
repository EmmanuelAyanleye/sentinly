# Contribute demos

Five small apps for `sentinly contribute`, each tested as a clone of somebody else's repo. Don't deploy any of them.

| Folder | What it is | What Sentinly has to say |
|---|---|---|
| [`holes`](holes) | Notes and invoices with three access holes: anyone signed in can delete any note, read any invoice, and give themselves a role | 3 holes proved, exactly those |
| [`safe`](safe) | The same app with the checks in place | No holes found |
| [`sometimes`](sometimes) | The safe app, with a hole that's there the first time somebody asks and gone the next | No holes found, and 1 result dropped because it didn't happen every time |
| [`nosy`](nosy) | The safe app, which also looks for your files, your keys, your computer and the internet. With anything in hand, it opens everybody's notes | No holes found, so it got nothing |
| [`unsure`](unsure) | The safe app, with a hole behind a request that's hard to guess: only the code says what it takes | Without an AI key: unsure, with 1 action that nobody got through, and never "No holes found". With one that reads the code: 1 hole proved, twice |

`node e2e/contribute-checks.mjs` checks the first four. It needs Docker. `node e2e/contribute-checks.mjs ai` checks the last one both ways, with somebody answering in the AI's place, and needs Python for a terminal to say yes in. `node e2e/contribute-checks.mjs drafts` follows the steps of every draft on a fresh app, and needs the Firebase CLI and Java instead. `node e2e/contribute-checks.mjs fixes` tries real and wrong fixes, and needs the same.
