"""The bookings API. Class-based views, JSON in and out, a bearer token to sign in.

Planted holes (see HOLES.md): D1 reads any booking, D2 cancels any booking,
D3 shows any user's email. Everything else checks the owner or the group.
"""
import datetime
import json

from django.contrib.auth import authenticate, get_user_model
from django.core.exceptions import ValidationError
from django.http import HttpResponse, JsonResponse
from django.utils.decorators import method_decorator
from django.views import View
from django.views.decorators.cache import never_cache
from django.views.decorators.csrf import csrf_exempt

from .models import ApiToken, Booking
from .roles import ROLES


def role_of(user):
    names = set(user.groups.values_list("name", flat=True))
    return next((r for r in reversed(ROLES) if r in names), None)


def may_act_on_others(user):
    return role_of(user) in ("staff", "admin")


@method_decorator(csrf_exempt, name="dispatch")
@method_decorator(never_cache, name="dispatch")
class JsonView(View):
    """Reads the JSON body and the bearer token. Subclasses set needs_sign_in."""

    needs_sign_in = True

    def dispatch(self, request, *args, **kwargs):
        try:
            self.data = json.loads(request.body or b"{}")
        except ValueError:
            return JsonResponse({"error": "the body isn't JSON"}, status=400)
        if not isinstance(self.data, dict):
            return JsonResponse({"error": "the body must be an object"}, status=400)
        request.user = None
        header = request.headers.get("Authorization", "")
        if header.startswith("Bearer "):
            token = ApiToken.objects.select_related("user").filter(key=header[7:]).first()
            request.user = token.user if token and token.user.is_active else None
        if self.needs_sign_in and request.user is None:
            return JsonResponse({"error": "sign in"}, status=401)
        return super().dispatch(request, *args, **kwargs)


class HealthView(JsonView):
    needs_sign_in = False

    def get(self, request):
        return JsonResponse({"ok": True})


class LoginView(JsonView):
    needs_sign_in = False

    def post(self, request):
        user = authenticate(username=self.data.get("username"), password=self.data.get("password"))
        if user is None:
            return JsonResponse({"error": "wrong username or password"}, status=401)
        return JsonResponse({"access_token": ApiToken.for_user(user), "token_type": "bearer"})


class MeView(JsonView):
    def get(self, request):
        u = request.user
        return JsonResponse({"id": u.pk, "username": u.username, "email": u.email, "role": role_of(u)})


class UserDetailView(JsonView):
    def get(self, request, pk):
        # HOLE D3: any signed-in user reads any user's email.
        u = get_user_model().objects.filter(pk=pk).first()
        if u is None:
            return JsonResponse({"error": "not found"}, status=404)
        return JsonResponse({"id": u.pk, "username": u.username, "email": u.email})


class AdminStatsView(JsonView):
    def get(self, request):
        if role_of(request.user) != "admin":
            return JsonResponse({"error": "admins only"}, status=403)
        return JsonResponse({"bookings": Booking.objects.count(), "users": get_user_model().objects.count()})


def clean_booking(data, partial):
    """The fields a create or edit may set. Never the owner or the status."""
    out = {}
    if "date" in data or not partial:
        try:
            out["date"] = datetime.date.fromisoformat(str(data.get("date")))
        except ValueError:
            raise ValidationError("date must be YYYY-MM-DD")
    if "seats" in data or not partial:
        seats = data.get("seats")
        if not isinstance(seats, int) or not 1 <= seats <= 20:
            raise ValidationError("seats must be 1 to 20")
        out["seats"] = seats
    if "note" in data:
        if not isinstance(data["note"], str) or len(data["note"]) > 500:
            raise ValidationError("note must be text, up to 500 characters")
        out["note"] = data["note"]
    return out


class BookingListView(JsonView):
    model = Booking
    fields = ["date", "seats", "note"]

    def get(self, request):
        rows = Booking.objects.all() if may_act_on_others(request.user) else Booking.objects.filter(owner=request.user)
        return JsonResponse([b.as_json() for b in rows.order_by("pk")], safe=False)

    def post(self, request):
        try:
            fields = clean_booking(self.data, partial=False)
        except ValidationError as err:
            return JsonResponse({"error": err.messages[0]}, status=422)
        booking = Booking.objects.create(owner=request.user, **fields)
        return JsonResponse(booking.as_json(), status=201)


class BookingDetailView(JsonView):
    model = Booking
    fields = ["date", "seats", "note"]

    def mine(self, request, pk):
        booking = Booking.objects.filter(pk=pk).first()
        if booking is None or (booking.owner_id != request.user.pk and not may_act_on_others(request.user)):
            return None
        return booking

    def get(self, request, pk):
        # HOLE D1: no owner check on reading one booking.
        booking = Booking.objects.filter(pk=pk).first()
        if booking is None:
            return JsonResponse({"error": "not found"}, status=404)
        return JsonResponse(booking.as_json())

    def patch(self, request, pk):
        booking = self.mine(request, pk)
        if booking is None:
            return JsonResponse({"error": "not found"}, status=404)
        try:
            fields = clean_booking(self.data, partial=True)
        except ValidationError as err:
            return JsonResponse({"error": err.messages[0]}, status=422)
        for name, value in fields.items():
            setattr(booking, name, value)
        booking.save()
        return JsonResponse(booking.as_json())

    def delete(self, request, pk):
        booking = self.mine(request, pk)
        if booking is None:
            return JsonResponse({"error": "not found"}, status=404)
        booking.delete()
        return HttpResponse(status=204)


class BookingCancelView(JsonView):
    model = Booking

    def post(self, request, pk):
        # HOLE D2: any signed-in user cancels any booking.
        booking = Booking.objects.filter(pk=pk).first()
        if booking is None:
            return JsonResponse({"error": "not found"}, status=404)
        booking.status = "cancelled"
        booking.save()
        return JsonResponse(booking.as_json())
