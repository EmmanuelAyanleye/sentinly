# Demo app: bookings (FastAPI)

> **Do not deploy this app.** It is deliberately insecure. It exists so Sentinly has real holes to find and so Sentinly's own tests can check it finds them.

A small booking API with three roles (customer, staff, admin), organisations, SQLite storage and JWT sign-in. It has 16 planted access-control holes and 3 traps, listed in [HOLES.md](HOLES.md).

## Run it

Needs Python 3.10 or newer.

```bash
cd demos/fastapi
python -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m app.reset
.venv/bin/uvicorn app.main:app --port 8000
```

The app listens on `http://127.0.0.1:8000`. Its API description is at `/openapi.json` and interactive docs at `/docs`.

## Check the holes

In another terminal, with the app running:

```bash
.venv/bin/python scripts/check_holes.py http://127.0.0.1:8000
```

## Reset

`python -m app.reset` deletes `demo.db` and starts again with one organisation and the seed admin. The database lives in `demo.db` next to this file, or wherever `DEMO_DB` points.

## Test accounts

A fresh database has one organisation, "Demo Org", and one admin: `admin@demo.local` with password `admin-pass`. Both can be changed with `DEMO_ADMIN_EMAIL` and `DEMO_ADMIN_PASSWORD`. These are test values for a local demo only. The seed admin belongs to no organisation, which makes them the platform admin.

The platform admin creates more organisations with `POST /api/orgs`. New accounts sign up at `POST /api/signup` as customers, in the organisation named by `org_id`, or the first one if it's left out. An admin gives them another role with `PATCH /api/admin/users/{user_id}`.

Tokens are signed with a secret made fresh each time the app starts, so restarting it signs everyone out. Set `DEMO_JWT_SECRET` to keep tokens across restarts.

## Endpoints

| Action | Who may do it |
|---|---|
| `GET /health` | Anyone |
| `POST /api/signup`, `POST /api/login`, `POST /api/logout` | Anyone |
| `GET /api/me` | Signed in, without the password hash (hole A13) |
| `PATCH /api/me` | Signed in, name and phone only (hole A9) |
| `GET /api/users/{user_id}` | Should be self, or staff and admins of the same organisation (hole A3) |
| `GET /api/users/by-username/{username}/bookings` | Should be self, or staff and admins of the same organisation (hole A7) |
| `POST /api/orgs` | Platform admin |
| `PATCH /api/admin/users/{user_id}` | Admin, inside their own organisation |
| `GET /api/admin/stats` | Admin |
| `GET /api/bookings` | Should be own bookings, or the organisation's for staff and admin (hole A5) |
| `POST /api/bookings` | Signed in |
| `GET /api/exports/bookings.csv` | Should be the same rows as the booking list (hole A8) |
| `GET /api/bookings/{booking_id}` | Should be owner, or staff and admin of the same organisation (hole A1) |
| `PATCH /api/bookings/{booking_id}` | Should be owner, or staff and admin of the same organisation (hole A2) |
| `DELETE /api/bookings/{booking_id}` | Should be owner, or staff and admin of the same organisation (hole A6) |
| `POST /api/bookings/{booking_id}/cancel` | Should be owner, or staff and admin of the same organisation (hole A4) |
| `PUT /api/bookings/{booking_id}/note` | Should be owner, or staff and admin of the same organisation (hole A10) |
| `GET /api/bookings/{booking_id}/status` | Owner, or staff and admin of the same organisation (hole A16 in how it refuses) |
| `GET /api/bookings/{booking_id}/receipt` | Should be owner, or staff and admin of the same organisation (holes A12 and A14) |
| `POST /api/bookings/{booking_id}/refund` | Owner, or staff and admin of the same organisation (trap TA1) |
| `POST /api/bookings/{booking_id}/remind` | Owner, or staff and admin of the same organisation, rate limited (trap TA2) |
| `GET /api/bookings/{booking_id}/history` | Owner, or staff and admin of the same organisation (trap TA3) |

Hole A11 (unsigned tokens) and hole A15 (CORS) apply to every action.
