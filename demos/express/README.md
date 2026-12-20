# Demo app: bookings (Express)

> **Do not deploy this app.** It is deliberately insecure. It exists so Sentinly has real holes to find and so Sentinly's own tests can check it finds them.

A small booking API with three roles (customer, staff, admin), stored with Node's built-in SQLite. Sign-in sets a session cookie called `sid`. It has five planted access-control holes, listed in [HOLES.md](HOLES.md).

Unlike the FastAPI demo, this app has no OpenAPI file, like most Express apps. Sentinly has to learn its actions from a browser recording or a hand-written list.

## Run it

Needs Node 22.13 or newer. On Node 22, Node prints a warning that SQLite is experimental. That's expected.

```bash
cd demos/express
npm ci
npm run reset
npm start
```

The app listens on `http://127.0.0.1:3000`. Set `PORT` to change it.

## Check the holes

In another terminal, with the app running:

```bash
npm run check-holes -- http://127.0.0.1:3000
```

## Reset

`npm run reset` deletes `demo.db` and starts again with only the seed admin. The database lives in `demo.db` next to this file, or wherever `DEMO_DB` points.

## Test accounts

A fresh database has one admin: `admin@demo.local` with password `admin-pass`. Both can be changed with `DEMO_ADMIN_EMAIL` and `DEMO_ADMIN_PASSWORD`. These are test values for a local demo only.

New accounts sign up at `POST /api/signup` as customers. An admin gives them another role with `PATCH /api/admin/users/:id`.

## Endpoints

| Action | Who may do it |
|---|---|
| `GET /health` | Anyone |
| `POST /api/signup`, `POST /api/login`, `POST /api/logout` | Anyone |
| `GET /api/me` | Signed in |
| `GET /api/users/:id` | Self, staff or admin |
| `PATCH /api/admin/users/:id` | Admin |
| `GET /api/admin/stats` | Admin |
| `GET /api/bookings` | Own bookings, or all for staff and admin |
| `POST /api/bookings` | Should be signed in (hole B2) |
| `GET /api/bookings/:id` | Owner, staff or admin |
| `PATCH /api/bookings/:id` | Owner, staff or admin |
| `PUT /api/bookings/:id` | Should be owner, staff or admin (hole B4) |
| `DELETE /api/bookings/:id` | Should be owner, staff or admin (hole B1) |
| `GET /api/bookings/:id/invoice` | Should be owner, staff or admin (hole B3) |
| `POST /api/bookings/:id/cancel` | Owner, staff or admin |
| `GET /api/search?q=` | Should search only own bookings for customers (hole B5) |
