# Planted holes: FastAPI demo

This app has five access-control holes on purpose. Sentinly must find all five, and must not flag anything else red. Each hole is marked in [`app/main.py`](app/main.py) with a `HOLE A#` comment.

Roles: `customer`, `staff`, `admin`. Customers own their bookings. Staff and admins may act on everyone's bookings, so for Sentinly the config says `can_access_others: [staff, admin]`.

| Id | Action | What's wrong | Correct behaviour | Why Sentinly flags it red |
|---|---|---|---|---|
| A1 | `GET /api/bookings/{booking_id}` | No owner check | 404 for a customer reading someone else's booking | A customer is allowed on another account's record |
| A2 | `PATCH /api/bookings/{booking_id}` | No owner check | 404 for a customer editing someone else's booking | A customer is allowed on another account's record, on a write |
| A3 | `GET /api/users/{user_id}` | Returns `email` and `phone` of any user to anyone signed in | Only the user themself, staff or admins | Private-looking fields come back on another account's record |
| A4 | `POST /api/bookings/{booking_id}/cancel` | No sign-in required at all | 401 when signed out, 404 on someone else's booking | A signed-out request is allowed on a write |
| A5 | `GET /api/bookings` | Lists every booking to every signed-in user | Customers see only their own | Another account's marker comes back in an answer |

## What is correct on purpose

These behave properly, so a tool that flags them is wrong:

- Signed-out requests to anything except `/health`, `/api/signup`, `/api/login`, `/api/logout` and the A4 cancel get 401.
- `DELETE /api/bookings/{booking_id}`: only the owner, staff or admins. Others get 404.
- `GET /api/admin/stats` and `PATCH /api/admin/users/{user_id}`: admins only. Others get 403.
- Staff and admins can read, edit, cancel and delete anyone's booking. That's allowed by design.

## Proving the holes by hand

With the app running, `python scripts/check_holes.py` triggers all five holes and checks the correct endpoints still behave. It exits 0 only when all five holes are present and every control check passes. See [README.md](README.md) for how to run it.
