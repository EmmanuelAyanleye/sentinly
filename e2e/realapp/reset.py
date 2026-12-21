# Reset for the real-app check: empty the template's tables, then let its own init_db
# put the first superuser back. Run from the app's backend folder with its Python.
from sqlmodel import Session, delete

from app.core.db import engine, init_db
from app.models import Item, User

with Session(engine) as session:
    session.exec(delete(Item))
    session.exec(delete(User))
    session.commit()
    init_db(session)
