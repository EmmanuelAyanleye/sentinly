import secrets

from django.conf import settings
from django.core.validators import MaxValueValidator, MinValueValidator
from django.db import models


class Booking(models.Model):
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="bookings")
    date = models.DateField()
    seats = models.PositiveSmallIntegerField(validators=[MinValueValidator(1), MaxValueValidator(20)])
    note = models.CharField(max_length=500, blank=True, default="")
    status = models.CharField(max_length=20, default="active")

    def as_json(self):
        return {"id": self.pk, "owner_id": self.owner_id, "date": self.date.isoformat(), "seats": self.seats, "note": self.note, "status": self.status}


class ApiToken(models.Model):
    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="api_token")
    key = models.CharField(max_length=64, unique=True)

    @classmethod
    def for_user(cls, user):
        token, _ = cls.objects.get_or_create(user=user, defaults={"key": secrets.token_urlsafe(32)})
        return token.key
