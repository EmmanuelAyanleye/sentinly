# Planted holes: Express demo

This app has five access-control holes on purpose. Sentinly must find all five, and must not flag anything else red. Each hole is marked in [`src/app.js`](src/app.js) with a `HOLE B#` comment.

Roles: `customer`, `staff`, `admin`. Customers own their bookings. Staff and admins may act on everyone's bookings, so for Sentinly the config says `can_access_others: [staff, admin]`.

| Id | Action | What's wrong | Correct behaviour | Why Sentinly flags it red |
|---|---|---|---|---|
| B1 | `DELETE /api/bookings/:id` | No owner check | 404 for a customer deleting someone else's booking | A customer is allowed on another account's record |
| B2 | `POST /api/bookings` | No sign-in required. Signed-out visitors create bookings with no owner | 401 when signed out | A signed-out request is allowed on a write |
| B3 | `GET /api/bookings/:id/invoice` | No owner check, and the invoice includes the owner's email | 404 for a customer reading someone else's invoice | A private-looking field (`customer_email`) comes back on another account's record |
| B4 | `PUT /api/bookings/:id` | Checks the `user_id` sent in the request body instead of the booking's real owner, and assumes the caller when none is sent | 404 for a customer replacing someone else's booking | A customer is allowed on another account's record |
| B5 | `GET /api/search?q=` | Searches every booking's notes, not just the caller's | Customers search only their own bookings | Another account's marker comes back in an answer |

## What is correct on purpose

These behave properly, so a tool that flags them is wrong:

- Signed-out requests to anything except `/health`, `/api/signup`, `/api/login`, `/api/logout` and the B2 create get 401.
- `GET`, `PATCH` and `POST .../cancel` on `/api/bookings/:id`: only the owner, staff or admins. Others get 404, and the owner check runs before body validation.
- `GET /api/users/:id`: only the user themself, staff or admins. Others get 404.
- `GET /api/bookings`: customers see only their own bookings.
- `GET /api/admin/stats` and `PATCH /api/admin/users/:id`: admins only. Others get 403.
- Staff and admins can act on anyone's booking. That's allowed by design.

## Proving the holes by hand

With the app running, `npm run check-holes` triggers all five holes and checks the correct endpoints still behave. It exits 0 only when all five holes are present and every control check passes. See [README.md](README.md) for how to run it.
