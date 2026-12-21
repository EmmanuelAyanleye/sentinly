# Supabase demo

A small bookings app on Supabase whose browser talks to Supabase directly: tables through row-level security, receipts in storage, and one edge function. It has 5 planted holes for the Sentinly Supabase helper. See [HOLES.md](HOLES.md) for the holes and how to run it.

With the local stack running (`npx supabase start`), set it up for Sentinly with no hand-written config:

```bash
npx sentinly init
npx sentinly doctor
npx sentinly map
```

The helper only ever works with the local stack: it reads `supabase status`, makes its test users with the local admin key, and runs the table checks inside transactions that are rolled back.
