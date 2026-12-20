# Sentinly

Who can do what in your app, checked on every change.

Sentinly signs in to your app as every kind of user, tries every action, and writes down who can see and do what. It saves that map as a file in your project. Every time the code changes, it runs again and shows only what changed, like "a viewer can now delete invoices", with one command that replays it so you can see it happen.

## Why

The most common serious bug in web apps is broken access control: one user reading or changing another user's data, or a normal user doing something only an admin should. It's number 1 in the [OWASP Top 10](https://top10.owasp.org/2025/A01_2025-Broken_Access_Control/index.html). Checking it by hand means trying every role against every action, on your own records and on someone else's, and doing it again after every change. Sentinly does that for you.

## How it works

- **Any backend.** It tests the running app from the outside, through ordinary web requests, so it works with Django, FastAPI, Express, Laravel, Rails, Next.js, Supabase and the rest.
- **Two test accounts per role.** It creates records as one account, then tries to read, edit and delete them as the other accounts and signed out. It also notes which fields each account can see.
- **A lock file in your repo.** The map is saved as a plain, sorted file, so a changed permission shows up as one clear line in a diff.
- **Only what changed.** Later runs compare against the approved map and flag the differences, each with a replay command and a suggested fix.
- **A report you can read.** One HTML page with a who-can-do-what grid and anything risky in red.

## Safe by design

- Runs only against your own machine (`localhost`, `127.0.0.1` or `::1`). It refuses any other address.
- Only touches records it created itself, and cleans up after each run.
- Never changes your code or permissions. It reports, shows proof and suggests a fix. A person decides.
- Free and open source. No sign-up, no tracking, no AI.

## Status

Sentinly is being built and isn't usable yet.

## Licence

MIT
