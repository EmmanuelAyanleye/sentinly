"""`python manage.py reset_demo`: an empty test database with the role groups and a seed admin."""
import os

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core.management import call_command
from django.core.management.base import BaseCommand

from bookings.roles import ROLES


class Command(BaseCommand):
    help = "Wipe the demo database and recreate the role groups and the seed admin."

    def handle(self, *args, **options):
        call_command("migrate", verbosity=0)
        call_command("flush", interactive=False, verbosity=0)
        for role in ROLES:
            Group.objects.get_or_create(name=role)
        admin = get_user_model().objects.create_user(
            username=os.environ.get("DEMO_ADMIN_EMAIL", "admin@demo.local"),
            email=os.environ.get("DEMO_ADMIN_EMAIL", "admin@demo.local"),
            password=os.environ.get("DEMO_ADMIN_PASSWORD", "admin-pass"),
        )
        admin.groups.add(Group.objects.get(name="admin"))
        self.stdout.write("Reset the demo database.")
