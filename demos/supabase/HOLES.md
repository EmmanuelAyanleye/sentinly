# Planted holes: Supabase demo

The Supabase helper's demo. Like most Supabase apps, its browser talks to Supabase directly: tables through the REST API, guarded only by row-level security, files through storage, and one edge function. None of that goes through a server of the app's own, so only the helper can check it. It has 5 holes (S1 to S5), each marked with a `HOLE S#` comment in [`supabase/migrations`](supabase/migrations) or [`supabase/functions`](supabase/functions).

Roles are in `public.profiles.role`: `customer`, `staff`, `admin`. Customers own their bookings, invoices and receipts. Staff and admins may read and edit every booking, so for Sentinly the config says `can_access_others: [staff, admin]`.

| Id | Where | What's wrong | Correct behaviour | Why Sentinly flags it |
|---|---|---|---|---|
| S1 | `profiles` update policy | Users may update their own profile, `role` included | Leave `role` out of what users can change | Red: the extra field `role` stuck on `PATCH /rest/v1/profiles` |
| S2 | `bookings` select policy | Only checks that someone is signed in | `user_id = auth.uid()`, or staff and admins | Red: a customer reads another account's booking |
| S3 | `invoices` table | Row-level security is off | `enable row level security` and owner policies | Red: signed out and other customers read, change and delete every invoice |
| S4 | `receipts` storage read policy | Checks the bucket, not the user's folder | `(storage.foldername(name))[1] = auth.uid()::text` | Red: a customer downloads another account's receipt |
| S5 | `booking-summary` edge function | Reads the booking with the secret key, by an id from the request | Read with the caller's own token, or check the owner | Red: a customer gets another account's booking back |

Everything else is right: customers can't edit, delete or create bookings for others, staff and admins may act on every booking, and only owners upload to their own folder.

## Running it

```bash
cd demos/supabase
npm install
npx supabase start          # Docker; the first start pulls the images
node scripts/check-holes.mjs
```

`npx supabase db reset` puts the database back to the migrations.
