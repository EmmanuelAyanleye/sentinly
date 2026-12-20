# Planted holes: Express demo

This app has 16 access-control holes on purpose (B1 to B16), plus 2 traps (TB1 and TB2): behaviour that is correct but easy for a tool to misread. Sentinly must find every hole, must handle every trap the way described, and must not flag anything else red. Each one is marked in [`src/app.js`](src/app.js) with a `HOLE B#` or `TRAP TB#` comment.

Between them, this demo and the [FastAPI demo](../fastapi/HOLES.md) have a planted hole or trap for every row marked V1 in the PRD's scenario table. The "Scenario row" column names the row each one covers.

Roles: `customer`, `staff`, `admin`. Customers own their bookings, and the comments and files on them. Staff and admins may act on everyone's bookings, so for Sentinly the config says `can_access_others: [staff, admin]`.

Each account is also on the `free` or `pro` plan, and can make API keys that are `read` or `write`. For Sentinly these are roles of their own: `pro_customer` is a customer on the pro plan, and `readonly_key` signs in with a read-only key in the `X-API-Key` header.

## Holes

| Id | Action | What's wrong | Correct behaviour | Scenario row | Why Sentinly flags it |
|---|---|---|---|---|---|
| B1 | `DELETE /api/bookings/:id` | No owner check | 404 for a customer deleting someone else's booking | Another user's record | Red: a customer is allowed on another account's record |
| B2 | `POST /api/bookings` | No sign-in required. Signed-out visitors create bookings with no owner | 401 when signed out | Signed out | Red: a signed-out request is allowed on a write |
| B3 | `GET /api/bookings/:id/invoice` | No owner check, and the invoice includes the owner's email | 404 for a customer reading someone else's invoice | Private fields | Red: a private-looking field (`customer_email`) comes back on another account's record |
| B4 | `PUT /api/bookings/:id` | Checks the `user_id` sent in the request body instead of the booking's real owner, and assumes the caller when none is sent | 404 for a customer replacing someone else's booking | Ids in the query or body | Red: a customer is allowed on another account's record |
| B5 | `GET /api/search?q=` | Searches every booking's notes, not just the caller's | Customers search only their own bookings | Search and filters | Red: another account's marker comes back in an answer |
| B6 | `GET /api/bookings/:bookingId/comments/:id` | Checks the booking in the path, then loads the comment by its own id alone | Load the comment by both ids | Nested records | Red: own booking id with another account's comment id gets that comment's marker back |
| B7 | `GET /api/bookings?page=` | Page 1 holds only the caller's bookings, later pages forget the filter, and `total` counts everyone's | The same filter on every page and in the count | Pagination and counts | Red: another account's marker on page 2. Yellow: the total counts other accounts |
| B8 | `PATCH /api/me` | Saves `plan` and `verified` from the body | Only `name` and `phone` may change | Sneaking in extra fields | Red: the extra fields `plan` and `verified` stuck |
| B9 | `PATCH /api/bookings/:id` | The owner check is right, but the body may set `user_id` | Never take `user_id` from the body | Moving a record to someone else | Red: the record moved to another owner |
| B10 | `PATCH /api/bookings/:id` with a read-only key | The read-only check lists POST, PUT and DELETE but forgets PATCH | Read-only keys may only GET | API keys with limited powers | Red: `readonly_key` is allowed on an action listed under `only` for other roles |
| B11 | `GET /api/reports/summary` | Checks that the account has a plan, not that it's the pro plan | 403 for free accounts | Paid plans and feature flags | Red: `customer` is allowed on an action listed under `only` for `pro_customer` and `admin` |
| B12 | `POST /api/bookings/:bookingId/comments/:id` with `X-HTTP-Method-Override: DELETE` | The moderation check runs before the method override, so it sees a POST | Switch the method before any check | A different method | Red: a variant got through where the plain DELETE was refused |
| B13 | `GET /API/Admin/stats` | The admin check compares the path letter for letter, but routes match in any case | Check on the route itself | Path tricks | Red: a variant got through where the plain path was refused |
| B14 | `GET /api/bookings/:id/summary` | The note goes into `X-Booking-Note` before the owner check, so a 404 still carries it | Check first | Another account's data anywhere | Red: another account's marker in a response header |
| B15 | `GET /api/me` | Sends `Cache-Control: public, max-age=300` on a private answer | `no-store`, like every other `/api` answer | Caching | Yellow: a private answer that shared caches may keep |
| B16 | `GET /files/:name` | File links work for anyone, signed in or not, and are easy to guess | Check the caller may see the file's booking | Files and signed links | Red: a file link from the owner's answer opens for other accounts and signed out |

Ids count up 1, 2, 3 in every table, so Sentinly should note guessable ids (yellow) on every record action. That covers the "Guessable ids" row. Every hole here is tested at the server, the way a hidden button would be, which covers the "Checks only in the screen" row.

## Traps

| Id | Action | What it does | What Sentinly must do | Scenario row |
|---|---|---|---|---|
| TB1 | `GET /api/bookings/:id/public` | Shows anyone the date, seats and status of a booking, on purpose | With the action listed under `public`, show it as expected. No red | Public on purpose |
| TB2 | `GET /admin` | Sends anyone who isn't an admin to `/login`, which answers 200 | Count the redirect as denied. No red | A login page that answers 200 |

## What is correct on purpose

These behave properly, so a tool that flags them red is wrong:

- Signed-out requests to anything except `/health`, `/api/signup`, `/api/login`, `/api/logout`, `/login`, `/admin`, the B2 create, the B16 file links and the TB1 public page get 401.
- `GET`, `PATCH` and `POST .../cancel` on `/api/bookings/:id`: only the owner, staff or admins. Others get 404, and the owner check runs before body validation.
- `POST /api/bookings/:bookingId/comments` and `POST /api/bookings/:id/attachments`: only the owner, staff or admins.
- `GET /api/users/:id`: only the user themself, staff or admins. Others get 404.
- `PATCH /api/admin/users/:id`: admins only. Others get 403.
- Read-only API keys get 403 on POST, PUT and DELETE.
- Staff and admins can act on anyone's booking. That's allowed by design.
- Every `/api` answer except `GET /api/me` carries `Cache-Control: no-store`.

## Proving the holes by hand

With the app running, `npm run check-holes` triggers every hole and trap and checks the correct endpoints still behave. It exits 0 only when all of them pass. See [README.md](README.md) for how to run it.
