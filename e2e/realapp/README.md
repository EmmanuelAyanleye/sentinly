# The real app

Version 1 has to map one real open-source app that wasn't built for Sentinly, from start to
finish. This is that app: the FastAPI team's
[full-stack-fastapi-template](https://github.com/fastapi/full-stack-fastapi-template) (MIT),
at commit `19245037d83a87900fa78a23940a315cc98c8cc4`. Only its backend runs: users, items,
and superusers who manage both.

None of its code is in this repository. `app.sh start` clones that commit into `.app/`, starts
its Postgres in Docker on 127.0.0.1:5447, migrates it, adds the first superuser, and runs the
API on 127.0.0.1:8020. Each start makes fresh random test values (the secret key and passwords)
in `.app/app.env`. `app.sh stop` stops what it started.

```bash
e2e/realapp/app.sh start
node e2e/realapp-checks.mjs
e2e/realapp/app.sh stop
```

## What the check does

1. `sentinly init`, from nothing. The FastAPI helper reads the app from inside and writes the
   whole config: the OAuth2 form login, the roles `user` and `superuser` (from the
   `is_superuser` flag), items as records, the superuser-only actions, and password recovery
   as public.
2. Two lines filled in by hand, as a developer would: `can_access_others: [superuser]` (the
   helper's own guess) and `reset`. The template has no reset, so [`reset.py`](reset.py)
   empties its tables and lets the app's own `init_db` add the first superuser back.
3. `sentinly doctor`, then `sentinly map`, then a second map and `sentinly check`.

## What Sentinly finds

- **One red, and it's real.** In development mode the template adds
  `POST /api/v1/private/users/`, which makes users with no sign-in. It's on purpose for local
  work. If `FASTAPI_ENV=development` reached a deployed copy, anyone could make accounts.
- **Yellows worth a look.** The API sends no `Cache-Control` on private answers, and a user
  gets 403 for someone else's item but 404 for one that doesn't exist, which tells them which
  ids exist.
- **Nothing else is red.** Users can't read, edit or delete each other's items, and the
  superuser-only actions refuse users.

## What it taught Sentinly

Mapping it turned up gaps the demos didn't have, all fixed in section 18:

- FastAPI 0.165 keeps an included router as one route, so the helper read no routes.
- The project's `.venv` and `.env` were one folder up, at the repository's root.
- Login was a form, not JSON. Roles were an `is_superuser` flag, not a role field.
- Collections end in a slash (`POST /items/` next to `/items/{id}`).
- Test accounts used `@sentinly.test`, which Python's email-validator refuses. They now use
  `@example.com`, which takes no mail. Record bodies get a fresh address each time through the
  new `{unique}` placeholder, and a repeat sends a new one too, so the one red is confirmed.
- `DELETE /users/me` deleted a test account partway through the run. Actions that close the
  caller's own account now run last of all, and signed out's likely holes on them are repeated
  at once. The report lists them as tried only in part: no variants, broken tokens or extra
  fields.
- A health check was flagged as cacheable. A signed-in answer that's byte for byte what signed
  out got no longer is.
