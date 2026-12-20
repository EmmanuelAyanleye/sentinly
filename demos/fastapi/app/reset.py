"""Reset the demo database: `python -m app.reset`."""

from .db import DB_PATH, SEED_ADMIN, reset

if __name__ == "__main__":
    reset()
    print(f"Reset {DB_PATH.name}. Seed admin: {SEED_ADMIN['email']}")
