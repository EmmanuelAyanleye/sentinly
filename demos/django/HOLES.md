# Planted holes: Django demo

The Django helper's demo. It's here to show the helper sets up a Django project with no hand-written config (section 14), so it has 3 holes (D1 to D3) rather than one for every scenario row: the [FastAPI](../fastapi/HOLES.md) and [Express](../express/HOLES.md) demos cover those. Each hole is marked in [`bookings/views.py`](bookings/views.py) with a `HOLE D#` comment.

Roles are Django groups: `customer`, `staff`, `admin` (listed in [`bookings/roles.py`](bookings/roles.py)). Customers own their bookings. Staff and admins may read and edit every booking, so for Sentinly the config says `can_access_others: [staff, admin]`. Only admins see the stats.

There's no signup route: the Django helper makes the test users straight in the test database, each in the group named after its role. Sign-in hands back a bearer token.

## Holes

| Id | Action | What's wrong | Correct behaviour | Why Sentinly flags it |
|---|---|---|---|---|
| D1 | `GET /api/bookings/<int:pk>` | No owner check | 404 for a customer reading someone else's booking | Red: a customer is allowed on another account's record |
| D2 | `POST /api/bookings/<int:pk>/cancel` | No owner check | 404 for a customer cancelling someone else's booking | Red: a customer is allowed on another account's record, on a write |
| D3 | `GET /api/users/<int:pk>` | Any signed-in user reads any user's email | Only the user themself, or staff and admins | Red: a customer gets another account's data back |

Everything else checks the owner or the group: edit and delete answer 404 to other customers, the list shows customers only their own bookings, the stats are admin only, and a create ignores an `owner` field.

## Running it

```bash
cd demos/django
python -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python manage.py reset_demo          # empty database, the role groups, the seed admin
.venv/bin/python manage.py runserver 127.0.0.1:8001 --noreload
.venv/bin/python scripts/check_holes.py        # in another terminal
```

The seed admin is `admin@demo.local` / `admin-pass` (or `DEMO_ADMIN_EMAIL` / `DEMO_ADMIN_PASSWORD`). Sentinly doesn't need it: the helper makes its own users.
