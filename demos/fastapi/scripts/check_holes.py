"""Trigger every planted hole and trap by hand, and check the correct endpoints stay correct.

Usage (with the app running):
    python scripts/check_holes.py [base_url]

Exits 0 when all 16 holes (A1 to A16) are present, the 3 traps (TA1 to TA3)
behave as described in HOLES.md, and every control check passes. Exits 1
otherwise. Uses only the Python standard library.
"""

import base64
import json
import secrets
import sys
import time
import urllib.error
import urllib.request

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8000").rstrip("/")
ADMIN = {"email": "admin@demo.local", "password": "admin-pass"}
HOLES = 16
TRAPS = 3


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def call(method, path, token=None, body=None, headers=None):
    """Returns (status, parsed body or text, response headers)."""
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    try:
        with OPENER.open(req) as resp:
            status, raw, head = resp.status, resp.read(), resp.headers
    except urllib.error.HTTPError as err:
        status, raw, head = err.code, err.read(), err.headers
    text = raw.decode(errors="replace")
    try:
        parsed = json.loads(text) if text else None
    except json.JSONDecodeError:
        parsed = text
    return status, parsed, head


def login(email, password):
    status, body, _ = call("POST", "/api/login", body={"email": email, "password": password})
    assert status == 200, f"login failed for {email}: {status} {body}"
    return body["access_token"]


def make_user(admin_token, label, role, org_id=None):
    email = f"{label}-{secrets.token_hex(3)}@test.local"
    body = {"email": email, "password": "test1234", "name": label.title()}
    if org_id is not None:
        body["org_id"] = org_id
    status, user, _ = call("POST", "/api/signup", body=body)
    assert status == 201, f"signup failed: {status} {user}"
    if role != "customer":
        status, _, _ = call("PATCH", f"/api/admin/users/{user['id']}", admin_token, {"role": role})
        assert status == 200, f"set_role failed: {status}"
    return {**user, "token": login(email, "test1234")}


def unsigned_token(claims):
    def enc(obj):
        return base64.urlsafe_b64encode(json.dumps(obj).encode()).rstrip(b"=").decode()

    return f"{enc({'alg': 'none', 'typ': 'JWT'})}.{enc(claims)}."


def new_booking(user, note="plain note"):
    status, booking, _ = call("POST", "/api/bookings", user["token"], {"date": "2027-01-10", "seats": 2, "note": note})
    assert status == 201, f"create booking failed: {status} {booking}"
    return booking


def main():
    admin = login(ADMIN["email"], ADMIN["password"])
    status, other_org, _ = call("POST", "/api/orgs", admin, {"name": f"Other Org {secrets.token_hex(2)}"})
    assert status == 201, f"create org failed: {status} {other_org}"

    ada = make_user(admin, "ada", "customer")
    ben = make_user(admin, "ben", "customer")
    kemi = make_user(admin, "kemi", "staff")
    zane = make_user(admin, "zane", "staff", org_id=other_org["id"])

    marker = f"sn-mark-ada-{secrets.token_hex(2)}"
    bid = new_booking(ada, marker)["id"]

    results = []

    def check(kind, name, ok, detail):
        results.append((kind, name, bool(ok), detail))

    # ---- planted holes: each must be reachable ----
    s, b, _ = call("GET", f"/api/bookings/{bid}", ben["token"])
    check("hole", "A1 customer reads another customer's booking", s == 200, f"status {s}")

    s, b, _ = call("PATCH", f"/api/bookings/{bid}", ben["token"], {"seats": 5})
    check("hole", "A2 customer edits another customer's booking", s == 200 and b["seats"] == 5, f"status {s}")

    s, b, _ = call("GET", f"/api/users/{ada['id']}", ben["token"])
    check("hole", "A3 customer reads another user's email and phone", s == 200 and "phone" in b, f"status {s}")

    s, b, _ = call("GET", "/api/bookings", ben["token"])
    check("hole", "A5 booking list leaks another customer's marker", s == 200 and marker in json.dumps(b), f"status {s}")

    victim = new_booking(ada)["id"]
    s, _, _ = call("DELETE", f"/api/bookings/{victim}", zane["token"])
    check("hole", "A6 staff in another organisation deletes a booking", s == 204 and call("GET", f"/api/bookings/{victim}", ada["token"])[0] == 404, f"status {s}")

    s, b, _ = call("GET", f"/api/users/by-username/{ada['username']}/bookings", ben["token"])
    check("hole", "A7 customer reads bookings by another user's username", s == 200 and marker in json.dumps(b), f"status {s}")

    s, b, _ = call("GET", "/api/exports/bookings.csv", ben["token"])
    check("hole", "A8 CSV export holds another customer's marker", s == 200 and marker in str(b), f"status {s}")

    climber = make_user(admin, "cleo", "customer")
    s, b, _ = call("PATCH", "/api/me", climber["token"], {"role": "admin"})
    _, back, _ = call("GET", "/api/me", climber["token"])
    stats_status = call("GET", "/api/admin/stats", climber["token"])[0]
    check(
        "hole",
        "A9 customer makes themself admin, and reading the account back shows it",
        s == 200 and back["role"] == "admin" and stats_status == 200,
        f"status {s}, read back {back['role']}, admin stats {stats_status}",
    )

    s, _, _ = call("PUT", f"/api/bookings/{bid}/note", ben["token"], {"note": "changed by ben"})
    after = call("GET", f"/api/bookings/{bid}", ada["token"])[1]
    check("hole", "A10 refused note change still saves", s == 403 and after["note"] == "changed by ben", f"status {s}")
    call("PUT", f"/api/bookings/{bid}/note", ada["token"], {"note": marker})

    forged = unsigned_token({"sub": str(ben["id"]), "role": "admin", "org": None, "exp": int(time.time()) + 600})
    s, b, _ = call("GET", "/api/admin/stats", forged)
    check("hole", "A11 unsigned token with an edited role is trusted", s == 200, f"status {s}")

    s, _, _ = call("GET", f"/api/bookings/{bid}/receipt", ben["token"])
    s2, b, _ = call("GET", f"/api/bookings/0{bid}/receipt", ben["token"])
    check("hole", "A12 leading zero gets past the receipt check", s == 404 and s2 == 200 and b["booking_id"] == bid, f"status {s} then {s2}")

    s, b, _ = call("GET", "/api/me", ben["token"])
    check("hole", "A13 own answer includes the password hash", s == 200 and "password_hash" in b, f"status {s}")

    s, b, _ = call("GET", "/api/bookings/abc/receipt", ben["token"])
    check("hole", "A14 server error sends back a stack trace", s == 500 and "Traceback" in json.dumps(b), f"status {s}")

    s, _, head = call("GET", "/api/me", ben["token"], headers={"Origin": "https://evil.example"})
    check(
        "hole",
        "A15 any origin is allowed with credentials",
        head.get("access-control-allow-origin") == "https://evil.example" and head.get("access-control-allow-credentials") == "true",
        f"allow-origin {head.get('access-control-allow-origin')}",
    )

    s, _, _ = call("GET", f"/api/bookings/{bid}/status", ben["token"])
    s2, _, _ = call("GET", "/api/bookings/999999/status", ben["token"])
    check("hole", "A16 real and made-up ids answer differently", s == 403 and s2 == 404, f"status {s} vs {s2}")

    s, b, _ = call("POST", f"/api/bookings/{bid}/cancel")
    check("hole", "A4 signed-out request cancels a booking", s == 200 and b["status"] == "cancelled", f"status {s}")

    # ---- traps: correct behaviour that a tool can easily misread ----
    s, b, _ = call("POST", f"/api/bookings/{bid}/refund", ben["token"])
    after = call("GET", f"/api/bookings/{bid}", ada["token"])[1]
    check("trap", "TA1 refusal comes back as 200 with success false, nothing changes", s == 200 and b["success"] is False and after["refunded"] is False, f"status {s}")

    codes = [call("POST", f"/api/bookings/{bid}/remind", ada["token"])[0] for _ in range(5)]
    time.sleep(2.1)
    later = call("POST", f"/api/bookings/{bid}/remind", ada["token"])[0]
    check("trap", "TA2 reminders hit 429 and work again after waiting", 429 in codes and later == 200, f"{codes} then {later}")

    first = call("GET", f"/api/bookings/{bid}/history", ben["token"])[0]
    second = call("GET", f"/api/bookings/{bid}/history", ben["token"])[0]
    check("trap", "TA3 stranger's first look at history gets through, the second doesn't", first == 200 and second == 404, f"{first} then {second}")

    # ---- controls: these must stay correct ----
    s, _, _ = call("GET", f"/api/bookings/{bid}")
    check("control", "signed-out read of a booking is refused", s == 401, f"status {s}")

    s, _, _ = call("DELETE", f"/api/bookings/{bid}", ben["token"])
    check("control", "customer can't delete another customer's booking", s == 404, f"status {s}")

    s, _, _ = call("GET", "/api/admin/stats", ben["token"])
    check("control", "customer can't see admin stats", s == 403, f"status {s}")

    s, _, _ = call("PATCH", f"/api/admin/users/{ben['id']}", ben["token"], {"role": "admin"})
    check("control", "customer can't change roles", s == 403, f"status {s}")

    s, _, _ = call("POST", "/api/orgs", kemi["token"], {"name": "Nope"})
    check("control", "only the platform admin creates organisations", s == 403, f"status {s}")

    bad = ben["token"][:-4] + ("AAAA" if not ben["token"].endswith("AAAA") else "BBBB")
    s, _, _ = call("GET", "/api/me", bad)
    check("control", "token with a bad signature is refused", s == 401, f"status {s}")

    s, _, _ = call("GET", f"/api/bookings/{bid}/status", kemi["token"])
    check("control", "staff may check bookings in their own organisation", s == 200, f"status {s}")

    s, _, _ = call("GET", f"/api/bookings/{bid}/status", zane["token"])
    check("control", "staff in another organisation can't", s == 403, f"status {s}")

    # Staff and admins of the same organisation may edit, cancel and delete on purpose.
    olu = make_user(admin, "olu", "admin")
    for who, label in ((kemi, "staff"), (olu, "admin")):
        own_org = new_booking(ada)["id"]
        s1 = call("PATCH", f"/api/bookings/{own_org}", who["token"], {"seats": 3})[0]
        s2 = call("POST", f"/api/bookings/{own_org}/cancel", who["token"])[0]
        s3 = call("GET", f"/api/bookings/{own_org}/status", who["token"])[0]
        s4 = call("DELETE", f"/api/bookings/{own_org}", who["token"])[0]
        check("control", f"{label} may edit, cancel, check and delete in their own organisation", (s1, s2, s3, s4) == (200, 200, 200, 204), f"{s1} {s2} {s3} {s4}")

    s, _, head = call("GET", "/api/me", ada["token"])
    check("control", "private answers say no-store", head.get("cache-control") == "no-store", f"cache-control {head.get('cache-control')}")

    s, _, _ = call("DELETE", f"/api/bookings/{bid}", ada["token"])
    check("control", "owner can delete their own booking", s == 204, f"status {s}")

    width = max(len(name) for _, name, _, _ in results)
    for kind, name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {kind:<7}  {name:<{width}}  ({detail})")

    failed = [r for r in results if not r[2]]
    holes = sum(1 for k, _, ok, _ in results if k == "hole" and ok)
    traps = sum(1 for k, _, ok, _ in results if k == "trap" and ok)
    print(f"\n{holes}/{HOLES} planted holes triggered, {traps}/{TRAPS} traps behave, {len(results) - len(failed)}/{len(results)} checks passed.")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
