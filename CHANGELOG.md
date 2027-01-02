# Changelog

## Next

- `npx sentinly contribute` is new. Run it in a clone of somebody else's project and it looks for access holes there. Their code runs inside Docker, with none of your files or keys and no internet while it's tested. Everything is tried twice, and nothing is sent to anyone.
- `npx sentinly contribute show 1` turns a finding into a report you can send: the proof, commands that show it happen, a suggested fix, and where it goes. Holes always go somewhere private.
- `npx sentinly contribute verify 1` tries a finding again after you changed the code, with everything else, and says whether your fix closed it, opened something new or broke something. `contribute pr 1` then writes the pull request's text.
- `verify` only passes a fix when the owner still gets the record they asked for. An answer with their own profile or another of their records in it isn't enough, and neither is the record with somebody else's ID or another amount in it. Sentinly makes three records for each account and reads each one, so a fix that gives everybody their first record fails too. So does one whose edit or delete now also hits something else: another record of the owner's or of another user's, of any kind, or somebody's account. Every field counts, also the ones the app fills in itself. If some of the record's fields are gone, it names them. Taking passwords and their salts out of the answers is fine. When Sentinly can't tell, it says so, exits with 1, and `pr` writes nothing.
- A draft's steps say that installing the packages and starting the app runs that project's code on your computer, outside Docker.
- Backticks in an answer, a request or a rule stay inside their code block, in the draft, the four boxes for GitHub, the pull request's text and the prompt for a coding agent.
- The README says that an app written to fool Sentinly can change its own results, because the tests run in the same container as the app.
- `contribute` shows what the project asks of contributors, and looks on GitHub for the same hole reported before.
- `contribute` can use an AI, with your own key in `SENTINLY_AI_KEY`: Gemini, or any address that takes OpenAI-style requests, like Ollama on your computer. It helps with the setup, suggests what else to try and words the draft. Only a test that ran can call something a hole, and everything works without a key. You see what would be sent, and to whom, and nothing goes without your yes to that. `--yes` doesn't count for it. Passwords and keys that Sentinly recognizes in the code are taken out first. It stays off for a project that doesn't clearly allow AI help.
- With a key and Docker, `contribute` also runs a Firebase project's own Cloud Functions on a bad record, to see what that does to other people.
- An answer with nothing in it, like an empty list, isn't called a hole any more when a made-up ID gets the same one. If the record's owner gets it too, the report says that read wasn't checked.
- An app that sends its page for every address it doesn't know isn't taken for one that let somebody in.
- A change to a record your app only shows in a list is now looked up in that list. If nothing changed, it isn't red.
- An edit that would send just what the record already has, like the same date and number of seats, is sent with another value. Before, nothing changed, so a route that lets anybody edit anybody's record was only worth a look.
- Sentinly follows a route to its controller in another file, and reads the rules `express-validator` is given, so it knows what to send more often.
- More apps work by themselves: ones that sign in with a short username, ones that need a secret `.env.example` leaves empty, and ones that can use SQLite as well as Postgres or MySQL.
- Apps where nobody can sign up alone now work: the first account is the admin, who adds everybody else. Sentinly finds out whether that admin comes from a setup page, the first sign-up, your settings or the app itself, makes one in its throwaway copy with a random password, and has it make the test accounts. It never does this on an app that's already running. `contribute` isn't unsure about that page or sign-up because it refuses everybody afterwards, since that's its job.
- An app whose sign-in gives back both a cookie and a token, and guards the cookie in a way Sentinly can't follow, is tested with the token.
- Apps that sign people in with a link and no password now work, when they print the link in the console as most do on a developer's computer. Sentinly reads it from its throwaway copy's output, waits for each account's own link, and asks the app whose account that opened. If it's somebody else's, it stops. A page with the address of whoever pays for the account on it doesn't count as that, when another page says the account is the right one. If the app doesn't say, the address it printed beside the link counts. Without one of those either, Sentinly says it can't tell, also in `--json`, doesn't call the app clean, and marks what would be a hole as unsure.
- Apps that compare a CSRF cookie with a header, and let their own page make the value up, now work too. The cookie's name is read however the code has it, like `req.cookies.csrf_token`.
- Routes written as `router.route("/notes/:id").get(...).put(...)` are read.
- A time zone in your `.env` is kept in the copy, a migration script that asks whether to go on is told yes, and `database:migrate` is found like `db:migrate`.
- An app that signs in with a token, and only has a cookie for its CSRF guard, isn't said to accept a tampered sign-in any more.
- When an app can't be tested, Sentinly says why in plain words before it starts anything: it has no accounts, everybody shares one password, people only sign in through a service like Google, it works over WebSockets, it's a desktop app, or its server isn't Node.js. An example inside a project isn't taken for the project any more.
- A new record's ID is found in answers like `{ "insertId": 7 }` and `{ "success": true, "code": 201, "data": { "id": 7 } }`.
- When Sentinly can't tell a record's ID and tries the account's own instead, an answer that turns out to be the caller's own record isn't called a hole. The report lists that action as one it couldn't try on anybody else's record, and the terminal says so too.
- The date Sentinly puts in a form is worked out on every run. It was always January 10, 2027, so from that day on an app that refuses past dates would have turned its test records away. `sentinly.yml` now says `{in_25_days}`, which is 25 days from the day you run it. When your app refuses that day, with a 400, 409 or 422, Sentinly tries others, nearer and further away, before it gives up. If every day is refused, like for a duplicate, it stops and shows what your app said. That also covers a date written out in your `sentinly.yml`.
- On a Mac with Node.js 24, a bug in Node.js could end Sentinly with `setTypeOfService EINVAL` when the app closed a connection at the wrong moment. It doesn't any more.
- Only reading `/health`, `/ping` and the like is taken for public. When somebody signed out can send a POST there, Sentinly looks at everything it can read before and after. If that changed something or gave back private data, it's a hole. It's one too when the POST is refused without a field, or answers with a new ID or with what it was sent, because then it's there to keep something. If it did nothing that shows, it's listed as worth a look. A DELETE, PUT or PATCH there is always a hole, as before.
- Sentinly reads more of your routes' paths: ones that come from a list or a loop, from a name that's set elsewhere, and from a setting with a default, like `process.env.API_BASE ?? "/api"`. The throwaway copy is started with that default. A path that could be more than one thing is still listed as one it couldn't try.
- When your app answers "too many requests", the summary says how many tries that cost.
- When Firebase's emulator loses its port to another program right as it starts, Sentinly tries again on another one. If it stops for some other reason, you see what the emulator itself said.
- When an app doesn't start, you see the error itself and not the lines of code around it.
- JSON nested more than 500 levels deep no longer stops the run. That one action is marked unsure, with the reason, and the rest is still tried.
- When one of Sentinly's own requests gets no answer, you see which one, what happened and what to do next. It used to say only "fetch failed", or "no answer within 10 seconds" whatever had happened. A request that got no answer isn't sent a second time, and a Supabase edge function isn't called again after an error of its own.
- When the app stops in the middle of a run, or is still there and doesn't answer any more, Sentinly says so and at which request, doesn't call the app clean, and exits with 2 if it found nothing else. The report page and the GitHub Action's comment say it too. What `check` didn't get to stays in the lock file as it was and isn't listed as a change, so `approve --all` can't take a hole out that nobody fixed. An app that hung used to take many minutes and was then called clean.
- One request that got no answer is named, and the app isn't called clean. If it was a change to somebody's record, Sentinly reads the record back and says what became of it. If the record is gone or changed, and the same happens the second time, that's a hole. That includes a delete that takes every record with it, as long as the accounts can still sign in after it. If they can't, the app may have started again without its data, and it's marked unsure.
- A record in somebody's own list isn't taken for another account's any more, when the app saved it but never confirmed that.
- `--help` and the README say what the exit codes mean. 0 also covers a run that was unsure about something.
- On a very busy computer, Sentinly no longer stops a safe app and says part of it ran without protection, when Node.js was only slow to start.
- A record that changes by itself, like one with a view counter or the time it was last read, isn't taken for one that a refused request changed.
- An app that goes on listening and closes every connection counts as one that stopped answering. The run says at which request, and exits with 2.

## 0.1.3 (2026-12-28)

Firestore projects get new checks, so `check` may list findings that weren't there before.

- Sentinly tries to delete fields your rules protect. A rule like "the field is missing, or the same as it was" looks safe, but lets people delete that field. That shows as red, with what to write instead.
- It also tries choosing a protected field when the record is added. That's marked unsure, and only when your app never sends the field itself.
- It adds fields your rules don't name, like a list with somebody else's ID in it. If the rule accepts them, that's marked unsure, because it depends on what your code does with them.
- It sends records with only the fields your rule asks for. If that's accepted, it's marked unsure too, because backend code that reads such a record may fail.
- Adding or removing only yourself on a list in somebody's record, like a post's followers, isn't called a takeover any more. It's still red when being on the list lets you do something new, or when you can add or remove other people.
- Notes about what wasn't tested no longer mention deletes that Firestore always refuses.
- Those notes show the whole condition, with its closing brackets.
- When GitHub has no free Mac to build on, a release still goes out with the other downloads. That's what held up the ones for 0.1.2.

## 0.1.2 (2026-12-28)

Please update. In 0.1.0 and 0.1.1, an app that deletes or copies over files in its own `node_modules` while it's being tested could change your real packages.

- A run can't delete or overwrite your real `node_modules` any more. The throwaway copy links to it, and some paths went through those links. ([#35](https://github.com/EmmanuelAyanleye/sentinly/pull/35))
- Express apps that mount each router under its own path now work, like `app.use("/api/notes", notes)`. Before, Sentinly tried to sign up at the wrong address and stopped. ([#30](https://github.com/EmmanuelAyanleye/sentinly/pull/30))
- When Sentinly can't tell where a route is, it says so and shows what to add to `sentinly.yml`. Routes nobody tried are counted right after "Nothing looks risky". ([#30](https://github.com/EmmanuelAyanleye/sentinly/pull/30))
- Firestore: when a rule has two halves joined by `||` and only one was tested, the report says which part to check yourself. ([#32](https://github.com/EmmanuelAyanleye/sentinly/pull/32))
- Firestore: records that don't have a field the rule asks about are tried too. ([#34](https://github.com/EmmanuelAyanleye/sentinly/pull/34))
- The throwaway copy is harder to get out of. Node's own options, like the ones that write logs and profiles, can't write outside it, and neither can code that changes Node's built-in functions. ([#31](https://github.com/EmmanuelAyanleye/sentinly/pull/31), [#33](https://github.com/EmmanuelAyanleye/sentinly/pull/33))
- On a slow computer, a Firestore run could leave Firebase's emulator running after it finished. It's stopped every time now.

After you update, `check` may list some routes as new. Those are ones 0.1.1 couldn't see.

## 0.1.1 (2026-12-27)

- The assumptions in the report are now in a drop-down, closed at first. The bar says how many are unsure and how many could hide a risk if they're wrong. ([#28](https://github.com/EmmanuelAyanleye/sentinly/pull/28))
- Messages, help, the report and the docs now say `npx sentinly check` and so on. They used to say `sentinly check`, which gives "command not found" unless you use the single-file download. ([#29](https://github.com/EmmanuelAyanleye/sentinly/pull/29))
- The README says what `check`, `replay`, `approve` and `review` are for, and where to find an id. ([#29](https://github.com/EmmanuelAyanleye/sentinly/pull/29))
- A mistyped command or option now tells you how to see the right ones. ([#29](https://github.com/EmmanuelAyanleye/sentinly/pull/29))
- When Firebase's emulator stops while it's starting, Sentinly says why. ([#29](https://github.com/EmmanuelAyanleye/sentinly/pull/29))
- The example workflow uses a released version of the GitHub Action instead of `main`. ([#27](https://github.com/EmmanuelAyanleye/sentinly/pull/27))

## 0.1.0 (2026-12-26)

The first release.

- `npx sentinly` tests a Node.js API that keeps its data in SQLite, with nothing to set up. It runs a throwaway copy of the app on an empty database, so your own app and data aren't touched. ([#21](https://github.com/EmmanuelAyanleye/sentinly/pull/21), [#24](https://github.com/EmmanuelAyanleye/sentinly/pull/24))
- It guesses what's meant to be public and who's staff, gives a reason for each guess, and lets you correct one with `--fix`. ([#22](https://github.com/EmmanuelAyanleye/sentinly/pull/22))
- It tests Firestore rules in Firebase's local emulator, and names the rule and line behind each finding. ([#26](https://github.com/EmmanuelAyanleye/sentinly/pull/26))
- For other apps, `init`, `doctor` and `map` set it up in steps. FastAPI, Django and Supabase projects get extra help. ([#12](https://github.com/EmmanuelAyanleye/sentinly/pull/12), [#13](https://github.com/EmmanuelAyanleye/sentinly/pull/13), [#14](https://github.com/EmmanuelAyanleye/sentinly/pull/14), [#15](https://github.com/EmmanuelAyanleye/sentinly/pull/15))
- It can sign in to apps that ask for a CSRF token. ([#20](https://github.com/EmmanuelAyanleye/sentinly/pull/20))
- The lock file records who can do what, with one line for each result. ([#9](https://github.com/EmmanuelAyanleye/sentinly/pull/9))
- The report is one HTML page that works offline. ([#10](https://github.com/EmmanuelAyanleye/sentinly/pull/10))
- `check` shows what changed since the lock file, `approve` accepts a change, `review` goes through the results in your browser, and `replay` sends one request again. ([#11](https://github.com/EmmanuelAyanleye/sentinly/pull/11))
- A GitHub Action runs the check on pull requests and comments what changed. ([#16](https://github.com/EmmanuelAyanleye/sentinly/pull/16))
- Single-file downloads for Linux, Windows and Apple silicon Macs, for people without Node.js. ([#18](https://github.com/EmmanuelAyanleye/sentinly/pull/18))
