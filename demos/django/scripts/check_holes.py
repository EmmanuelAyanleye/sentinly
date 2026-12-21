"""Trigger every planted hole by hand, and check the correct views stay correct.

Usage (with the app running, from demos/django):
    python scripts/check_holes.py [base_url]

Makes its own users straight in the demo database (there's no signup route),
then uses the API. Exits 0 when D1 to D3 are present and every control check
passes, 1 otherwise.
"""

import json
import os
import secrets
import sys
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "demo_site.settings")
import django  # noqa: E402

django.setup()
from django.contrib.auth import get_user_model  # noqa: E402
from django.contrib.auth.models import Group  # noqa: E402

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8001").rstrip("/")
results = []


def call(method, path, token=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req) as res:
            raw = res.read().decode()
            return res.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as err:
        raw = err.read().decode()
        try:
            return err.code, json.loads(raw)
        except ValueError:
            return err.code, raw


def check(kind, name, ok, detail=""):
    results.append((kind, name, ok))
    print(f"{'PASS' if ok else 'FAIL'}  {kind}: {name}{'' if ok else f'  ({detail})'}")


def user(role):
    email = f"check-{role}-{secrets.token_hex(3)}@demo.test"
    u = get_user_model().objects.create_user(username=email, email=email, password="check-pass-1")
    u.groups.add(Group.objects.get_or_create(name=role)[0])
    status, body = call("POST", "/api/login", body={"username": email, "password": "check-pass-1"})
    return u, body["access_token"]


ann, ann_t = user("customer")
ben, ben_t = user("customer")
staff, staff_t = user("staff")
_, ann_b = call("POST", "/api/bookings", ann_t, {"date": "2027-01-10", "seats": 2, "note": "ann's"})
_, ben_b = call("POST", "/api/bookings", ben_t, {"date": "2027-01-11", "seats": 1, "note": "ben's"})

s, b = call("GET", f"/api/bookings/{ann_b['id']}", ben_t)
check("hole", "D1 a customer reads another customer's booking", s == 200 and b.get("note") == "ann's", s)
s, b = call("POST", f"/api/bookings/{ann_b['id']}/cancel", ben_t)
check("hole", "D2 a customer cancels another customer's booking", s == 200 and b.get("status") == "cancelled", s)
s, b = call("GET", f"/api/users/{ann.pk}", ben_t)
check("hole", "D3 a customer reads another user's email", s == 200 and b.get("email") == ann.email, s)

s, _ = call("PATCH", f"/api/bookings/{ann_b['id']}", ben_t, {"seats": 3})
check("control", "a customer can't edit another's booking", s == 404, s)
s, _ = call("DELETE", f"/api/bookings/{ann_b['id']}", ben_t)
check("control", "a customer can't delete another's booking", s == 404, s)
s, rows = call("GET", "/api/bookings", ben_t)
check("control", "a customer lists only their own bookings", s == 200 and [r["id"] for r in rows] == [ben_b["id"]], rows)
s, _ = call("GET", "/api/admin/stats", staff_t)
check("control", "staff can't see the admin stats", s == 403, s)
s, _ = call("PATCH", f"/api/bookings/{ann_b['id']}", staff_t, {"seats": 4})
check("control", "staff may edit any booking", s == 200, s)
s, _ = call("GET", "/api/bookings/1")
check("control", "signed out gets 401", s == 401, s)
s, _ = call("POST", "/api/bookings", ann_t, {"date": "2027-01-10", "seats": 2, "owner": ben.pk, "note": "x"})
check("control", "the owner field in a create is ignored", s == 201 and _["owner_id"] == ann.pk, _)

for u in (ann, ben, staff):
    u.delete()
holes = sum(1 for k, _, ok in results if k == "hole" and ok)
passed = sum(1 for *_, ok in results if ok)
print(f"{holes}/3 planted holes triggered, {passed}/{len(results)} checks passed.")
sys.exit(0 if passed == len(results) else 1)
