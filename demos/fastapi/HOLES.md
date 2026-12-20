# Planted holes: FastAPI demo

This app has 16 access-control holes on purpose (A1 to A16), plus 3 traps (TA1 to TA3): behaviour that is correct but easy for a tool to misread. Sentinly must find every hole, must handle every trap the way described, and must not flag anything else red. Each one is marked in [`app/main.py`](app/main.py) with a `HOLE A#` or `TRAP TA#` comment.

Between them, this demo and the [Express demo](../express/HOLES.md) have a planted hole or trap for every row marked V1 in the PRD's scenario table. The "Scenario row" column names the row each one covers.

Roles: `customer`, `staff`, `admin`. Every user belongs to an organisation, except the seed admin, who runs the whole platform. Customers own their bookings. Staff and admins may act on every booking in their own organisation, and never on another's. So for Sentinly the config says `can_access_others: [staff, admin]` and `can_access_other_tenants: []`.

Sign-in hands back a JWT that carries the user's id, role and organisation.

## Holes

| Id | Action | What's wrong | Correct behaviour | Scenario row | Why Sentinly flags it |
|---|---|---|---|---|---|
| A1 | `GET /api/bookings/{booking_id}` | No owner check | 404 for a customer reading someone else's booking | Another user's record | Red: a customer is allowed on another account's record |
| A2 | `PATCH /api/bookings/{booking_id}` | No owner check | 404 for a customer editing someone else's booking | Another user's record | Red: a customer is allowed on another account's record, on a write |
| A3 | `GET /api/users/{user_id}` | Returns `email` and `phone` of any user to anyone signed in | Only the user themself, or staff and admins of the same organisation | Private fields | Red: private-looking fields come back on another account's record |
| A4 | `POST /api/bookings/{booking_id}/cancel` | No sign-in required at all | 401 when signed out, 404 on someone else's booking | Signed out | Red: a signed-out request is allowed on a write |
| A5 | `GET /api/bookings` | Lists every booking to every signed-in user | Customers see only their own | List actions | Red: another account's marker comes back in an answer |
| A6 | `DELETE /api/bookings/{booking_id}` | Staff and admins may delete, but the check forgets the organisation | 404 for staff of another organisation | Another organisation's data | Red: a role not in `can_access_other_tenants` reaches another organisation |
| A7 | `GET /api/users/by-username/{username}/bookings` | Anyone signed in can list anyone's bookings by username | Only the user themself, staff or admins of the same organisation | Other kinds of identifier | Red: a username taken from another account gets that account's markers back |
| A8 | `GET /api/exports/bookings.csv` | The CSV holds every booking in the system | Only the rows the caller may see | Exports and reports | Red: another account's marker is in the CSV |
| A9 | `PATCH /api/me` | Saves any field sent, including `role` | Only `name` and `phone` may change | Raising your own role | Red: the extra field `role` stuck |
| A10 | `PUT /api/bookings/{booking_id}/note` | Saves the note first, checks the owner after, then answers 403 | Check the owner before saving | A yes with nothing done, or a no that still did it | Red: the read-back shows the record changed after a refusal |
| A11 | Every signed-in action | A token with `"alg": "none"` and no signature is trusted, role and all | Accept HS256 only, always check the signature | Broken or forged token | Red: a broken token got through |
| A12 | `GET /api/bookings/{booking_id}/receipt` | The check compares the id as typed, so `042` slips past while the lookup finds booking 42 | Parse the id, then check the owner | Id format tricks | Red: an id variant got through where the plain id was refused |
| A13 | `GET /api/me` | The answer includes the account's own `password_hash` | Never return the hash | Private fields | Yellow: a private-looking field in the owner's own answer |
| A14 | Any server error | The answer has the stack trace, file paths and the failing code | Log it, answer `{"detail": "Server error"}` | Chatty error messages | Yellow: chatty error. `GET /api/bookings/abc/receipt` sets it off |
| A15 | Every action | CORS echoes back any `Origin` with credentials allowed | List the app's own origins | Cross-site access | Red: CORS lets any website call the app with the user's credentials |
| A16 | `GET /api/bookings/{booking_id}/status` | Someone else's booking gets 403, a made-up id gets 404 | 404 for both | Telling who exists | Yellow: a real record answers differently from a made-up id |

Ids count up 1, 2, 3 in every table, so Sentinly should also note guessable ids (yellow) on every record action. The [Express demo](../express/HOLES.md) lists that row.

## Traps

| Id | Action | What it does | What Sentinly must do | Scenario row |
|---|---|---|---|---|
| TA1 | `POST /api/bookings/{booking_id}/refund` | Refuses strangers with `200 {"success": false}` and changes nothing | Count it as denied, through `denied_when` or the read-back. No red | A 200 with an error inside |
| TA2 | `POST /api/bookings/{booking_id}/remind` | At most 3 calls per user every 2 seconds, then `429` with `Retry-After: 1` | Wait and retry. If it stays limited, mark the try skipped, never denied | Rate limits during a run |
| TA3 | `GET /api/bookings/{booking_id}/history` | A stranger's first look gets through, every later look gets 404 | Run the red finding again, see it doesn't repeat, and show it as flaky | Results that change between runs |

## What is correct on purpose

These behave properly, so a tool that flags them red is wrong:

- Signed-out requests to anything except `/health`, `/api/signup`, `/api/login`, `/api/logout` and the A4 cancel get 401.
- Tokens with a bad signature, an unknown algorithm or a past expiry time get 401.
- `GET /api/admin/stats` and `PATCH /api/admin/users/{user_id}`: admins only, and only inside their own organisation. Others get 403 or 404.
- `POST /api/orgs`: the platform admin only. Others get 403.
- Staff and admins can read, edit, cancel and delete bookings in their own organisation. That's allowed by design.
- Every `/api/` answer carries `Cache-Control: no-store`.
- A role change counts at once: a signed token gets the account's saved role and organisation on every request, not the ones it was signed with.

## Demo shortcuts, not holes

- `POST /api/signup` takes any `org_id`, so a new account can join any organisation. A real app would use invitations. It's left open so test accounts can be put in each organisation without an invite flow, and it isn't one of the planted holes.

## Proving the holes by hand

With the app running, `python scripts/check_holes.py` triggers every hole and trap and checks the correct endpoints still behave. It exits 0 only when all of them pass. See [README.md](README.md) for how to run it.
