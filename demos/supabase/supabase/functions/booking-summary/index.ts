// A summary of one booking, for the confirmation email.
//
// HOLE S5: it reads the booking with the secret (service role) key, which skips
// row-level security, and takes the booking id from the request without checking it
// belongs to the caller. Correct: read it with the caller's own token, or check
// booking.user_id against the signed-in user first.
import { createClient } from "npm:@supabase/supabase-js@2";

Deno.serve(async (req) => {
  const caller = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: user } = await caller.auth.getUser();
  if (!user?.user) return Response.json({ error: "sign in" }, { status: 401 });

  const { booking_id } = await req.json().catch(() => ({}));
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: booking } = await admin.from("bookings").select("id, date, seats, note, status").eq("id", booking_id).maybeSingle();
  if (!booking) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ summary: `${booking.seats} seats on ${booking.date}`, booking });
});
