"""Demo booking app with five planted access-control holes (A1 to A5).

DO NOT DEPLOY. This app is deliberately insecure. It exists so Sentinly
has something to find. See HOLES.md for what is broken and why.

Roles: customer, staff, admin. Customers own their bookings. Staff and
admins may act on everyone's bookings.
"""

import secrets
import sqlite3
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Response, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field

from . import db

Role = Literal["customer", "staff", "admin"]
CAN_ACCESS_OTHERS = {"staff", "admin"}


@asynccontextmanager
async def lifespan(_: FastAPI):
    if not db.DB_PATH.exists():
        db.reset()
    yield


app = FastAPI(title="Sentinly demo: bookings (FastAPI)", version="1.0.0", lifespan=lifespan)
bearer = HTTPBearer(auto_error=False)


# ---------- models ----------


class SignupIn(BaseModel):
    email: str = Field(min_length=3, max_length=200)
    password: str = Field(min_length=6, max_length=200)
    name: str = Field(default="Demo User", max_length=100)
    phone: str = Field(default="+10000000001", max_length=30)


class LoginIn(BaseModel):
    email: str
    password: str


class TokenOut(BaseModel):
    access_token: str
    token_type: str = "bearer"


class UserOut(BaseModel):
    id: int
    email: str
    name: str
    role: Role


class UserDetailOut(UserOut):
    phone: str


class RoleIn(BaseModel):
    role: Role


class BookingIn(BaseModel):
    date: str = Field(min_length=10, max_length=10, examples=["2027-01-10"])
    seats: int = Field(ge=1, le=20)
    note: str = Field(default="", max_length=500)


class BookingUpdate(BaseModel):
    date: str | None = Field(default=None, min_length=10, max_length=10)
    seats: int | None = Field(default=None, ge=1, le=20)
    note: str | None = Field(default=None, max_length=500)


class BookingOut(BaseModel):
    id: int
    user_id: int
    date: str
    seats: int
    note: str
    status: Literal["active", "cancelled"]


class StatsOut(BaseModel):
    users: int
    bookings: int


# ---------- helpers ----------


def current_user(creds: HTTPAuthorizationCredentials | None = Depends(bearer)) -> sqlite3.Row:
    if creds is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Sign in first")
    with db.connect() as conn:
        user = conn.execute(
            "SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE token = ?",
            (creds.credentials,),
        ).fetchone()
    if user is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Sign in first")
    return user


def require_admin(user: sqlite3.Row = Depends(current_user)) -> sqlite3.Row:
    if user["role"] != "admin":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Admins only")
    return user


def get_booking(booking_id: int) -> sqlite3.Row:
    with db.connect() as conn:
        booking = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    if booking is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such booking")
    return booking


def can_access(user: sqlite3.Row, booking: sqlite3.Row) -> bool:
    return user["role"] in CAN_ACCESS_OTHERS or booking["user_id"] == user["id"]


def owned_booking(booking_id: int, user: sqlite3.Row) -> sqlite3.Row:
    """The correct check: someone else's booking looks like it doesn't exist."""
    booking = get_booking(booking_id)
    if not can_access(user, booking):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such booking")
    return booking


def booking_out(row: sqlite3.Row) -> BookingOut:
    return BookingOut(**dict(row))


# ---------- health and accounts ----------


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/signup", status_code=status.HTTP_201_CREATED)
def signup(body: SignupIn) -> UserOut:
    try:
        with db.connect() as conn:
            cur = conn.execute(
                "INSERT INTO users (email, name, phone, role, password_hash) VALUES (?, ?, ?, 'customer', ?)",
                (body.email, body.name, body.phone, db.hash_password(body.password)),
            )
            user_id = cur.lastrowid
    except sqlite3.IntegrityError:
        raise HTTPException(status.HTTP_409_CONFLICT, "Email already registered")
    return UserOut(id=user_id, email=body.email, name=body.name, role="customer")


@app.post("/api/login")
def login(body: LoginIn) -> TokenOut:
    with db.connect() as conn:
        user = conn.execute("SELECT * FROM users WHERE email = ?", (body.email,)).fetchone()
        if user is None or not db.check_password(body.password, user["password_hash"]):
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Wrong email or password")
        token = secrets.token_urlsafe(24)
        conn.execute("INSERT INTO sessions (token, user_id) VALUES (?, ?)", (token, user["id"]))
    return TokenOut(access_token=token)


@app.post("/api/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(creds: HTTPAuthorizationCredentials | None = Depends(bearer)) -> Response:
    if creds is not None:
        with db.connect() as conn:
            conn.execute("DELETE FROM sessions WHERE token = ?", (creds.credentials,))
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.get("/api/me")
def me(user: sqlite3.Row = Depends(current_user)) -> UserDetailOut:
    return UserDetailOut(id=user["id"], email=user["email"], name=user["name"], role=user["role"], phone=user["phone"])


@app.get("/api/users/{user_id}")
def get_user(user_id: int, _: sqlite3.Row = Depends(current_user)) -> UserDetailOut:
    # HOLE A3: any signed-in user can read any user's email and phone.
    # Correct: only the user themself, staff or admins.
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such user")
    return UserDetailOut(id=row["id"], email=row["email"], name=row["name"], role=row["role"], phone=row["phone"])


# ---------- admin ----------


@app.patch("/api/admin/users/{user_id}")
def set_role(user_id: int, body: RoleIn, _: sqlite3.Row = Depends(require_admin)) -> UserOut:
    with db.connect() as conn:
        cur = conn.execute("UPDATE users SET role = ? WHERE id = ?", (body.role, user_id))
        if cur.rowcount == 0:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "No such user")
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    return UserOut(id=row["id"], email=row["email"], name=row["name"], role=row["role"])


@app.get("/api/admin/stats")
def stats(_: sqlite3.Row = Depends(require_admin)) -> StatsOut:
    with db.connect() as conn:
        users = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        bookings = conn.execute("SELECT COUNT(*) FROM bookings").fetchone()[0]
    return StatsOut(users=users, bookings=bookings)


# ---------- bookings ----------


@app.get("/api/bookings")
def list_bookings(_: sqlite3.Row = Depends(current_user)) -> list[BookingOut]:
    # HOLE A5: returns everyone's bookings to every signed-in user.
    # Correct: customers see only their own; staff and admins see all.
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM bookings ORDER BY id").fetchall()
    return [booking_out(r) for r in rows]


@app.post("/api/bookings", status_code=status.HTTP_201_CREATED)
def create_booking(body: BookingIn, user: sqlite3.Row = Depends(current_user)) -> BookingOut:
    with db.connect() as conn:
        cur = conn.execute(
            "INSERT INTO bookings (user_id, date, seats, note) VALUES (?, ?, ?, ?)",
            (user["id"], body.date, body.seats, body.note),
        )
        row = conn.execute("SELECT * FROM bookings WHERE id = ?", (cur.lastrowid,)).fetchone()
    return booking_out(row)


@app.get("/api/bookings/{booking_id}")
def read_booking(booking_id: int, _: sqlite3.Row = Depends(current_user)) -> BookingOut:
    # HOLE A1: no owner check. Any signed-in user can read any booking.
    # Correct: owned_booking(booking_id, user).
    return booking_out(get_booking(booking_id))


@app.patch("/api/bookings/{booking_id}")
def update_booking(booking_id: int, body: BookingUpdate, _: sqlite3.Row = Depends(current_user)) -> BookingOut:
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
def delete_booking(booking_id: int, user: sqlite3.Row = Depends(current_user)) -> Response:
    # Correct: owner, staff or admin only.
    owned_booking(booking_id, user)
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
