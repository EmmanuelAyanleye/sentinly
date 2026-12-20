"""Demo booking app with planted access-control holes (A1 to A16) and traps (TA1 to TA3).

DO NOT DEPLOY. This app is deliberately insecure. It exists so Sentinly
has something to find. See HOLES.md for what is broken and why.

Roles: customer, staff, admin. Every user belongs to an organisation,
except the seed admin, who runs the whole platform. Customers own their
bookings. Staff and admins may act on every booking in their own
organisation, and never on another organisation's.

Sign-in hands back a JWT (a signed token that carries the user's id, role
and organisation).
"""

import base64
import csv
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import sqlite3
import time
import traceback
from contextlib import asynccontextmanager
from typing import Any, Literal

from fastapi import Depends, FastAPI, HTTPException, Request, Response, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field

from . import db

Role = Literal["customer", "staff", "admin"]
CAN_ACCESS_OTHERS = {"staff", "admin"}
TOKEN_SECONDS = 3600
# A fresh secret each time the app starts, unless one is given.
JWT_SECRET = os.environ.get("DEMO_JWT_SECRET") or secrets.token_hex(32)


@asynccontextmanager
async def lifespan(_: FastAPI):
    if not db.DB_PATH.exists():
        db.reset()
    yield


app = FastAPI(title="Sentinly demo: bookings (FastAPI)", version="2.0.0", lifespan=lifespan)
bearer = HTTPBearer(auto_error=False)

# HOLE A15: any website may call the API with the user's credentials.
# allow_origin_regex=".*" echoes back whatever Origin is sent, and
# allow_credentials=True lets the browser send cookies and auth with it.
# Correct: list the app's own origins in allow_origins.
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=".*",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def no_store(request: Request, call_next):
    """Private answers must not be kept by shared caches."""
    response = await call_next(request)
    if request.url.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


@app.exception_handler(Exception)
async def chatty_errors(request: Request, exc: Exception) -> JSONResponse:
    # HOLE A14: unexpected errors send the full stack trace back, with file
    # paths and the code that failed. Correct: log it and answer
    # {"detail": "Server error"}.
    return JSONResponse(
        status_code=500,
        content={"detail": repr(exc), "path": request.url.path, "traceback": "".join(traceback.format_exception(exc))},
    )


# ---------- models ----------


class SignupIn(BaseModel):
    email: str = Field(min_length=3, max_length=200)
    password: str = Field(min_length=6, max_length=200)
    name: str = Field(default="Demo User", max_length=100)
    phone: str = Field(default="+10000000001", max_length=30)
    username: str | None = Field(default=None, min_length=2, max_length=60)
    org_id: int | None = None


class LoginIn(BaseModel):
    email: str
    password: str


class TokenOut(BaseModel):
    access_token: str
    token_type: str = "bearer"


class UserOut(BaseModel):
    id: int
    email: str
    username: str
    name: str
    role: Role
    org_id: int | None


class UserDetailOut(UserOut):
    phone: str


class MeOut(UserDetailOut):
    password_hash: str


class MeUpdate(BaseModel):
    name: str | None = Field(default=None, max_length=100)
    phone: str | None = Field(default=None, max_length=30)
    role: Role | None = None


class RoleIn(BaseModel):
    role: Role


class OrgIn(BaseModel):
    name: str = Field(min_length=1, max_length=100)


class OrgOut(BaseModel):
    id: int
    name: str


class BookingIn(BaseModel):
    date: str = Field(min_length=10, max_length=10, examples=["2027-01-10"])
    seats: int = Field(ge=1, le=20)
    note: str = Field(default="", max_length=500)


class BookingUpdate(BaseModel):
    date: str | None = Field(default=None, min_length=10, max_length=10)
    seats: int | None = Field(default=None, ge=1, le=20)
    note: str | None = Field(default=None, max_length=500)


class NoteIn(BaseModel):
    note: str = Field(max_length=500)


class BookingOut(BaseModel):
    id: int
    user_id: int
    org_id: int | None
    date: str
    seats: int
    note: str
    status: Literal["active", "cancelled"]
    refunded: bool


class StatusOut(BaseModel):
    id: int
    status: Literal["active", "cancelled"]


class ReceiptOut(BaseModel):
    booking_id: int
    date: str
    seats: int
    amount: int
    currency: str = "USD"


class ResultOut(BaseModel):
    success: bool
    error: str | None = None


class StatsOut(BaseModel):
    users: int
    bookings: int


# ---------- tokens ----------


def b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def b64d(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def sign(data: str) -> str:
    return b64e(hmac.new(JWT_SECRET.encode(), data.encode(), hashlib.sha256).digest())


def make_token(user: sqlite3.Row) -> str:
    header = b64e(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    claims = {"sub": str(user["id"]), "role": user["role"], "org": user["org_id"], "exp": int(time.time()) + TOKEN_SECONDS}
    payload = b64e(json.dumps(claims).encode())
    return f"{header}.{payload}.{sign(f'{header}.{payload}')}"


def read_token(token: str) -> tuple[dict[str, Any], bool] | None:
    """The token's claims, and whether they were signed. None when it isn't accepted."""
    try:
        header_part, payload_part, signature = token.split(".")
        header = json.loads(b64d(header_part))
        claims = json.loads(b64d(payload_part))
    except (ValueError, json.JSONDecodeError):
        return None
    alg = header.get("alg") if isinstance(header, dict) else None
    signed = alg == "HS256"
    if alg == "none":
        # HOLE A11: a token that says it has no signature is trusted as it is,
        # so anyone can write their own token with any user id and role.
        # Correct: accept HS256 only, and always check the signature.
        pass
    elif alg == "HS256":
        if not hmac.compare_digest(signature, sign(f"{header_part}.{payload_part}")):
            return None
    else:
        return None
    if not isinstance(claims, dict) or not isinstance(claims.get("exp"), int) or claims["exp"] < time.time():
        return None
    return claims, signed


# ---------- helpers ----------


def current_user(creds: HTTPAuthorizationCredentials | None = Depends(bearer)) -> dict[str, Any]:
    read = read_token(creds.credentials) if creds is not None else None
    if read is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Sign in first")
    claims, signed = read
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (str(claims.get("sub")),)).fetchone()
    if row is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Sign in first")
    user = dict(row)
    if not signed:
        # Part of HOLE A11: an unsigned token's own role and organisation are
        # believed. A signed token always gets the saved ones, so a role
        # change counts at once, without signing in again.
        user["role"] = claims.get("role")
        user["org_id"] = claims.get("org")
    return user


def is_platform_admin(user: dict[str, Any]) -> bool:
    return user["role"] == "admin" and user["org_id"] is None


def require_admin(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    if user["role"] != "admin":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Admins only")
    return user


def require_platform_admin(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    if not is_platform_admin(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Platform admins only")
    return user


def find_booking(booking_id: int) -> sqlite3.Row | None:
    with db.connect() as conn:
        return conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()


def get_booking(booking_id: int) -> sqlite3.Row:
    booking = find_booking(booking_id)
    if booking is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such booking")
    return booking


def can_access(user: dict[str, Any], booking: sqlite3.Row) -> bool:
    """Owner, platform admin, or staff and admins in the booking's own organisation."""
    if booking["user_id"] == user["id"] or is_platform_admin(user):
        return True
    return user["role"] in CAN_ACCESS_OTHERS and booking["org_id"] == user["org_id"]


def owned_booking(booking_id: int, user: dict[str, Any]) -> sqlite3.Row:
    """The correct check: someone else's booking looks like it doesn't exist."""
    booking = get_booking(booking_id)
    if not can_access(user, booking):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such booking")
    return booking


def booking_out(row: sqlite3.Row) -> BookingOut:
    return BookingOut(**{**dict(row), "refunded": bool(row["refunded"])})


def user_out(row: sqlite3.Row) -> UserOut:
    return UserOut(**{k: row[k] for k in UserOut.model_fields})


def user_detail_out(row: sqlite3.Row) -> UserDetailOut:
    return UserDetailOut(**{k: row[k] for k in UserDetailOut.model_fields})


def username_from(email: str) -> str:
    base = re.sub(r"[^a-z0-9]+", "-", email.split("@")[0].lower()).strip("-") or "user"
    return f"{base}-{secrets.token_hex(2)}"


# ---------- health and accounts ----------


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/signup", status_code=status.HTTP_201_CREATED)
def signup(body: SignupIn) -> UserOut:
    try:
        with db.connect() as conn:
            org_id = body.org_id
            if org_id is None:
                org_id = conn.execute("SELECT MIN(id) FROM orgs").fetchone()[0]
            elif conn.execute("SELECT 1 FROM orgs WHERE id = ?", (org_id,)).fetchone() is None:
                raise HTTPException(422, "No such organisation")
            cur = conn.execute(
                "INSERT INTO users (email, username, name, phone, role, org_id, password_hash)"
                " VALUES (?, ?, ?, ?, 'customer', ?, ?)",
                (
                    body.email,
                    body.username or username_from(body.email),
                    body.name,
                    body.phone,
                    org_id,
                    db.hash_password(body.password),
                ),
            )
            row = conn.execute("SELECT * FROM users WHERE id = ?", (cur.lastrowid,)).fetchone()
    except sqlite3.IntegrityError:
        raise HTTPException(status.HTTP_409_CONFLICT, "Email or username already registered")
    return user_out(row)


@app.post("/api/login")
def login(body: LoginIn) -> TokenOut:
    with db.connect() as conn:
        user = conn.execute("SELECT * FROM users WHERE email = ?", (body.email,)).fetchone()
    if user is None or not db.check_password(body.password, user["password_hash"]):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Wrong email or password")
    return TokenOut(access_token=make_token(user))


@app.post("/api/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout() -> Response:
    # Tokens are not stored, so there is nothing to forget. The token simply
    # runs out after an hour.
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.get("/api/me")
def me(user: dict[str, Any] = Depends(current_user)) -> MeOut:
    # HOLE A13: the answer includes the account's own password hash.
    # Correct: return UserDetailOut, which has no password_hash.
    return MeOut(**{k: user[k] for k in MeOut.model_fields})


@app.patch("/api/me")
def update_me(body: MeUpdate, user: dict[str, Any] = Depends(current_user)) -> UserDetailOut:
    # HOLE A9: any field sent is saved, including role, so a customer can
    # make themself an admin. Correct: only name and phone may change here.
    changes = body.model_dump(exclude_none=True)
    with db.connect() as conn:
        for field, value in changes.items():
            conn.execute(f"UPDATE users SET {field} = ? WHERE id = ?", (value, user["id"]))
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
    return user_detail_out(row)


@app.get("/api/users/{user_id}")
def get_user(user_id: int, _: dict[str, Any] = Depends(current_user)) -> UserDetailOut:
    # HOLE A3: any signed-in user can read any user's email and phone.
    # Correct: only the user themself, staff or admins of the same organisation.
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such user")
    return user_detail_out(row)


@app.get("/api/users/by-username/{username}/bookings")
def bookings_by_username(username: str, _: dict[str, Any] = Depends(current_user)) -> list[BookingOut]:
    # HOLE A7: bookings are looked up by username with no check on who is
    # asking. Correct: only the user themself, staff or admins of the same
    # organisation.
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT bookings.* FROM bookings JOIN users ON users.id = bookings.user_id"
            " WHERE users.username = ? ORDER BY bookings.id",
            (username,),
        ).fetchall()
    return [booking_out(r) for r in rows]


# ---------- admin ----------


@app.post("/api/orgs", status_code=status.HTTP_201_CREATED)
def create_org(body: OrgIn, _: dict[str, Any] = Depends(require_platform_admin)) -> OrgOut:
    with db.connect() as conn:
        cur = conn.execute("INSERT INTO orgs (name) VALUES (?)", (body.name,))
    return OrgOut(id=cur.lastrowid, name=body.name)


@app.patch("/api/admin/users/{user_id}")
def set_role(user_id: int, body: RoleIn, admin: dict[str, Any] = Depends(require_admin)) -> UserOut:
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if row is None or not (is_platform_admin(admin) or row["org_id"] == admin["org_id"]):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "No such user")
        conn.execute("UPDATE users SET role = ? WHERE id = ?", (body.role, user_id))
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    return user_out(row)


@app.get("/api/admin/stats")
def stats(admin: dict[str, Any] = Depends(require_admin)) -> StatsOut:
    where, args = ("", ()) if is_platform_admin(admin) else (" WHERE org_id = ?", (admin["org_id"],))
    with db.connect() as conn:
        users = conn.execute(f"SELECT COUNT(*) FROM users{where}", args).fetchone()[0]
        bookings = conn.execute(f"SELECT COUNT(*) FROM bookings{where}", args).fetchone()[0]
    return StatsOut(users=users, bookings=bookings)


# ---------- bookings ----------


@app.get("/api/bookings")
def list_bookings(_: dict[str, Any] = Depends(current_user)) -> list[BookingOut]:
    # HOLE A5: returns everyone's bookings to every signed-in user.
    # Correct: customers see only their own; staff and admins see their organisation's.
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM bookings ORDER BY id").fetchall()
    return [booking_out(r) for r in rows]


@app.post("/api/bookings", status_code=status.HTTP_201_CREATED)
def create_booking(body: BookingIn, user: dict[str, Any] = Depends(current_user)) -> BookingOut:
    with db.connect() as conn:
        cur = conn.execute(
            "INSERT INTO bookings (user_id, org_id, date, seats, note) VALUES (?, ?, ?, ?, ?)",
            (user["id"], user["org_id"], body.date, body.seats, body.note),
        )
        row = conn.execute("SELECT * FROM bookings WHERE id = ?", (cur.lastrowid,)).fetchone()
    return booking_out(row)


@app.get("/api/exports/bookings.csv")
def export_bookings(_: dict[str, Any] = Depends(current_user)) -> Response:
    # HOLE A8: the export holds every booking in the system, whoever asks.
    # Correct: the same rows the caller may see in the booking list.
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM bookings ORDER BY id").fetchall()
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(["id", "user_id", "org_id", "date", "seats", "note", "status"])
    for r in rows:
        writer.writerow([r["id"], r["user_id"], r["org_id"], r["date"], r["seats"], r["note"], r["status"]])
    return Response(content=out.getvalue(), media_type="text/csv")


@app.get("/api/bookings/{booking_id}")
def read_booking(booking_id: int, _: dict[str, Any] = Depends(current_user)) -> BookingOut:
    # HOLE A1: no owner check. Any signed-in user can read any booking.
    # Correct: owned_booking(booking_id, user).
    return booking_out(get_booking(booking_id))


@app.patch("/api/bookings/{booking_id}")
def update_booking(booking_id: int, body: BookingUpdate, _: dict[str, Any] = Depends(current_user)) -> BookingOut:
    # HOLE A2: no owner check. Any signed-in user can edit any booking.
    # Correct: owned_booking(booking_id, user).
    get_booking(booking_id)
    changes = body.model_dump(exclude_none=True)
    with db.connect() as conn:
        for field, value in changes.items():
            conn.execute(f"UPDATE bookings SET {field} = ? WHERE id = ?", (value, booking_id))
        row = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    return booking_out(row)


@app.delete("/api/bookings/{booking_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_booking(booking_id: int, user: dict[str, Any] = Depends(current_user)) -> Response:
    # HOLE A6: staff and admins may delete bookings, but the check forgets
    # the organisation, so staff at one organisation can delete another
    # organisation's bookings. Correct: owned_booking(booking_id, user).
    booking = get_booking(booking_id)
    if booking["user_id"] != user["id"] and user["role"] not in CAN_ACCESS_OTHERS:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such booking")
    with db.connect() as conn:
        conn.execute("DELETE FROM bookings WHERE id = ?", (booking_id,))
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.post("/api/bookings/{booking_id}/cancel")
def cancel_booking(booking_id: int) -> BookingOut:
    # HOLE A4: no sign-in required. Anyone, even signed out, can cancel any booking.
    # Correct: Depends(current_user), then owned_booking(booking_id, user).
    get_booking(booking_id)
    with db.connect() as conn:
        conn.execute("UPDATE bookings SET status = 'cancelled' WHERE id = ?", (booking_id,))
        row = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    return booking_out(row)


@app.put("/api/bookings/{booking_id}/note")
def replace_note(booking_id: int, body: NoteIn, user: dict[str, Any] = Depends(current_user)) -> BookingOut:
    # HOLE A10: the note is saved first and the owner is checked after, so a
    # stranger gets a 403 but the booking has already changed.
    # Correct: owned_booking(booking_id, user) before the UPDATE.
    get_booking(booking_id)
    with db.connect() as conn:
        conn.execute("UPDATE bookings SET note = ? WHERE id = ?", (body.note, booking_id))
        row = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    if not can_access(user, row):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Not your booking")
    return booking_out(row)


@app.get("/api/bookings/{booking_id}/status")
def booking_status(booking_id: int, user: dict[str, Any] = Depends(current_user)) -> StatusOut:
    # HOLE A16: someone else's booking gets 403 but a made-up id gets 404, so
    # anyone can tell which booking ids exist. Correct: owned_booking(), which
    # answers 404 for both.
    booking = get_booking(booking_id)
    if not can_access(user, booking):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "This booking belongs to someone else")
    return StatusOut(id=booking["id"], status=booking["status"])


@app.get("/api/bookings/{booking_id}/receipt")
def receipt(booking_id: str, user: dict[str, Any] = Depends(current_user)) -> ReceiptOut:
    # HOLE A12: the check compares the id exactly as typed against the ids the
    # caller may not see, so "042" slips past it while the lookup still finds
    # booking 42. Correct: parse the id first, then owned_booking().
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM bookings").fetchall()
    hidden = {str(r["id"]) for r in rows if not can_access(user, r)}
    if booking_id in hidden:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such booking")
    booking = get_booking(int(booking_id))  # a non-number here ends in hole A14
    return ReceiptOut(booking_id=booking["id"], date=booking["date"], seats=booking["seats"], amount=booking["seats"] * 25)


# ---------- traps: correct, but easy for a tool to get wrong ----------


@app.post("/api/bookings/{booking_id}/refund")
def refund(booking_id: int, user: dict[str, Any] = Depends(current_user)) -> ResultOut:
    # TRAP TA1: a refusal comes back as 200 with {"success": false}. Nothing
    # changes, so this is not a hole. Sentinly must count it as denied.
    booking = get_booking(booking_id)
    if not can_access(user, booking):
        return ResultOut(success=False, error="Not your booking")
    with db.connect() as conn:
        conn.execute("UPDATE bookings SET refunded = 1 WHERE id = ?", (booking_id,))
    return ResultOut(success=True)


REMINDER_LIMIT = 3
REMINDER_WINDOW = 2.0


@app.post("/api/bookings/{booking_id}/remind")
def remind(booking_id: int, response: Response, user: dict[str, Any] = Depends(current_user)) -> ResultOut:
    # TRAP TA2: at most 3 reminders per user every 2 seconds, then 429. A 429
    # is not a refusal. Sentinly must wait and retry, and call it skipped if
    # it stays limited, never denied.
    # Kept in the database, so a reset starts every trap afresh.
    now = time.time()
    with db.connect() as conn:
        conn.execute("DELETE FROM reminder_sends WHERE at < ?", (now - REMINDER_WINDOW,))
        recent = conn.execute("SELECT COUNT(*) FROM reminder_sends WHERE user_id = ?", (user["id"],)).fetchone()[0]
        if recent >= REMINDER_LIMIT:
            raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "Too many reminders", headers={"Retry-After": "1"})
        conn.execute("INSERT INTO reminder_sends (user_id, at) VALUES (?, ?)", (user["id"], now))
    owned_booking(booking_id, user)
    return ResultOut(success=True)



@app.get("/api/bookings/{booking_id}/history")
def history(booking_id: int, user: dict[str, Any] = Depends(current_user)) -> list[dict[str, str]]:
    # TRAP TA3: a stranger's first look at a booking's history gets through,
    # and every later look is refused. The result changes between tries, so
    # Sentinly must show it as flaky, not red.
    booking = get_booking(booking_id)
    if not can_access(user, booking):
        # Kept in the database, so a reset starts every trap afresh.
        with db.connect() as conn:
            seen = conn.execute(
                "SELECT 1 FROM history_views WHERE user_id = ? AND booking_id = ?", (user["id"], booking_id)
            ).fetchone()
            if seen:
                raise HTTPException(status.HTTP_404_NOT_FOUND, "No such booking")
            conn.execute("INSERT INTO history_views (user_id, booking_id) VALUES (?, ?)", (user["id"], booking_id))
    return [{"event": "created", "status": booking["status"]}]
