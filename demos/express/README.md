# Demo app: bookings (Express)

> **Do not deploy this app.** It is deliberately insecure. It exists so Sentinly has real holes to find and so Sentinly's own tests can check it finds them.

A small booking API with three roles (customer, staff, admin), stored with Node's built-in SQLite. Sign-in sets a session cookie called `sid`, and accounts can also make API keys for the `X-API-Key` header. Each account is on the free or the pro plan. It has 16 planted access-control holes and 2 traps, listed in [HOLES.md](HOLES.md).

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

`npm run reset` deletes `demo.db` and starts again with only the seed admin. It works while the app is running: the app opens the new file on its next request. The database lives in `demo.db` next to this file, or wherever `DEMO_DB` points.

## Test accounts

A fresh database has one admin: `admin@demo.local` with password `admin-pass`. Both can be changed with `DEMO_ADMIN_EMAIL` and `DEMO_ADMIN_PASSWORD`. These are test values for a local demo only.

New accounts sign up at `POST /api/signup` as customers on the free plan. An admin gives them another role or plan with `PATCH /api/admin/users/:id` and a body like `{"role": "customer", "plan": "pro"}`. A signed-in account makes an API key with `POST /api/keys` and `{"scope": "read"}` or `{"scope": "write"}`.

## Endpoints

| Action | Who may do it |
|---|---|
| `GET /health` | Anyone |
| `POST /api/signup`, `POST /api/login`, `POST /api/logout` | Anyone |
| `GET /api/me` | Signed in, never cached by others (hole B15) |
| `PATCH /api/me` | Signed in, name and phone only (hole B8) |
| `POST /api/keys` | Signed in with the cookie |
| `GET /api/users/:id` | Self, staff or admin |
| `PATCH /api/admin/users/:id` | Admin |
| `GET /api/admin/stats` | Admin, in any letter case (hole B13) |
| `GET /api/reports/summary` | Should be pro plan only (hole B11) |
| `GET /api/bookings?page=` | Own bookings, or all for staff and admin, on every page (hole B7) |
| `POST /api/bookings` | Should be signed in (hole B2) |
| `GET /api/bookings/:id` | Owner, staff or admin |
| `PATCH /api/bookings/:id` | Owner, staff or admin, never changing the owner (hole B9), never with a read-only key (hole B10) |
| `PUT /api/bookings/:id` | Should be owner, staff or admin (hole B4) |
| `DELETE /api/bookings/:id` | Should be owner, staff or admin (hole B1) |
| `GET /api/bookings/:id/invoice` | Should be owner, staff or admin (hole B3) |
| `GET /api/bookings/:id/summary` | Owner, staff or admin, with nothing leaked on refusal (hole B14) |
| `POST /api/bookings/:id/cancel` | Owner, staff or admin |
| `GET /api/bookings/:id/public` | Anyone, on purpose (trap TB1) |
| `POST /api/bookings/:bookingId/comments` | Owner, staff or admin |
| `GET /api/bookings/:bookingId/comments/:id` | Should be owner, staff or admin of that comment's booking (hole B6) |
| `DELETE /api/bookings/:bookingId/comments/:id` | Should be admin, whatever the method override says (hole B12) |
| `POST /api/bookings/:id/attachments` | Owner, staff or admin |
| `GET /files/:name` | Should be owner, staff or admin (hole B16) |
| `GET /api/search?q=` | Should search only own bookings for customers (hole B5) |
| `GET /login` | Anyone |
| `GET /admin` | Admin. Everyone else is sent to `/login` (trap TB2) |
