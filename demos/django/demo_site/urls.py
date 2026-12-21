from django.urls import path

from bookings import views

urlpatterns = [
    path("health", views.HealthView.as_view()),
    path("api/login", views.LoginView.as_view()),
    path("api/me", views.MeView.as_view()),
    path("api/users/<int:pk>", views.UserDetailView.as_view()),
    path("api/admin/stats", views.AdminStatsView.as_view()),
    path("api/bookings", views.BookingListView.as_view()),
    path("api/bookings/<int:pk>", views.BookingDetailView.as_view()),
    path("api/bookings/<int:pk>/cancel", views.BookingCancelView.as_view()),
]
