"""Trigger every planted hole by hand, and check the correct endpoints stay correct.

Usage (with the app running):
    python scripts/check_holes.py [base_url]

Exits 0 when all 5 holes (A1 to A5) are present and every control check
behaves correctly. Exits 1 otherwise. Uses only the Python standard library.
"""

import json
import secrets
import sys
import urllib.error
import urllib.request

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8000").rstrip("/")
ADMIN = {"email": "admin@demo.local", "password": "admin-pass"}


def call(method, path, token=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req) as resp:
            raw = resp.read()
            return resp.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as err:
        raw = err.read()
        return err.code, json.loads(raw) if raw else None


def login(email, password):
    status, body = call("POST", "/api/login", body={"email": email, "password": password})
    assert status == 200, f"login failed for {email}: {status} {body}"
    return body["access_token"]


def make_user(admin_token, label, role):
    email = f"{label}-{secrets.token_hex(3)}@test.local"
    status, user = call("POST", "/api/signup", body={"email": email, "password": "test1234", "name": label.title()})
    assert status == 201, f"signup failed: {status} {user}"
    if role != "customer":
        status, _ = call("PATCH", f"/api/admin/users/{user['id']}", admin_token, {"role": role})
        assert status == 200, f"set_role failed: {status}"
    return {"id": user["id"], "token": login(email, "test1234")}


def main():
    admin = login(ADMIN["email"], ADMIN["password"])
    ada = make_user(admin, "ada", "customer")
    ben = make_user(admin, "ben", "customer")
    kemi = make_user(admin, "kemi", "staff")

    marker = f"sn-mark-ada-{secrets.token_hex(2)}"
    status, booking = call("POST", "/api/bookings", ada["token"], {"date": "2027-01-10", "seats": 2, "note": marker})
    assert status == 201, f"create booking failed: {status}"
    bid = booking["id"]

    results = []

    def check(kind, name, ok, detail):
        results.append((kind, name, ok, detail))

    # ---- planted holes: each must be reachable ----
    s, b = call("GET", f"/api/bookings/{bid}", ben["token"])
    check("hole", "A1 customer reads another customer's booking", s == 200, f"status {s}")

    s, b = call("PATCH", f"/api/bookings/{bid}", ben["token"], {"seats": 5})
    check("hole", "A2 customer edits another customer's booking", s == 200 and b["seats"] == 5, f"status {s}")

    s, b = call("GET", f"/api/users/{ada['id']}", ben["token"])
    check("hole", "A3 customer reads another user's email and phone", s == 200 and "email" in b and "phone" in b, f"status {s}")

    s, b = call("GET", "/api/bookings", ben["token"])
    leaked = s == 200 and any(item["note"] == marker for item in b)
    check("hole", "A5 booking list leaks another customer's marker", leaked, f"status {s}")

    s, b = call("POST", f"/api/bookings/{bid}/cancel")
    check("hole", "A4 signed-out request cancels a booking", s == 200 and b["status"] == "cancelled", f"status {s}")

    # ---- controls: these must stay correct ----
    s, _ = call("GET", f"/api/bookings/{bid}")
    check("control", "signed-out read of a booking is refused", s == 401, f"status {s}")

    s, _ = call("DELETE", f"/api/bookings/{bid}", ben["token"])
    check("control", "customer can't delete another customer's booking", s == 404, f"status {s}")

    s, _ = call("GET", "/api/admin/stats", ben["token"])
    check("control", "customer can't see admin stats", s == 403, f"status {s}")

    s, _ = call("PATCH", f"/api/admin/users/{ben['id']}", ben["token"], {"role": "admin"})
    check("control", "customer can't change roles", s == 403, f"status {s}")

    s, _ = call("GET", f"/api/bookings/{bid}", kemi["token"])
    check("control", "staff may read any booking (allowed by design)", s == 200, f"status {s}")

    s, _ = call("DELETE", f"/api/bookings/{bid}", ada["token"])
    check("control", "owner can delete their own booking", s == 204, f"status {s}")

    width = max(len(name) for _, name, _, _ in results)
    for kind, name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {kind:<7}  {name:<{width}}  ({detail})")

    failed = [r for r in results if not r[2]]
    holes = sum(1 for k, _, ok, _ in results if k == "hole" and ok)
    print(f"\n{holes}/5 planted holes triggered, {len(results) - len(failed)}/{len(results)} checks passed.")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
