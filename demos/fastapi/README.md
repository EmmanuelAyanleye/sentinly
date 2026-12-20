# Demo app: bookings (FastAPI)

> **Do not deploy this app.** It is deliberately insecure. It exists so Sentinly has real holes to find and so Sentinly's own tests can check it finds them.

A small booking API with three roles (customer, staff, admin), SQLite storage and bearer-token sign-in. It has five planted access-control holes, listed in [HOLES.md](HOLES.md).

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

`python -m app.reset` deletes `demo.db` and starts again with only the seed admin. The database lives in `demo.db` next to this file, or wherever `DEMO_DB` points.

## Test accounts

A fresh database has one admin: `admin@demo.local` with password `admin-pass`. Both can be changed with `DEMO_ADMIN_EMAIL` and `DEMO_ADMIN_PASSWORD`. These are test values for a local demo only.

New accounts sign up at `POST /api/signup` as customers. An admin gives them another role with `PATCH /api/admin/users/{user_id}`.

## Endpoints

| Action | Who may do it |
|---|---|
| `GET /health` | Anyone |
| `POST /api/signup`, `POST /api/login`, `POST /api/logout` | Anyone |
| `GET /api/me` | Signed in |
| `GET /api/users/{user_id}` | Should be self, staff or admin (hole A3) |
| `PATCH /api/admin/users/{user_id}` | Admin |
| `GET /api/admin/stats` | Admin |
| `GET /api/bookings` | Should be own bookings, or all for staff and admin (hole A5) |
| `POST /api/bookings` | Signed in |
| `GET /api/bookings/{booking_id}` | Should be owner, staff or admin (hole A1) |
| `PATCH /api/bookings/{booking_id}` | Should be owner, staff or admin (hole A2) |
| `DELETE /api/bookings/{booking_id}` | Owner, staff or admin |
| `POST /api/bookings/{booking_id}/cancel` | Should be owner, staff or admin (hole A4) |
