-- The Sentinly Supabase demo: bookings that the browser reads and writes straight
-- through Supabase, guarded by row-level security. Planted holes are marked HOLE S#
-- (see HOLES.md); everything else is the correct way to do it.

-- Every user has a profile with a role. Customers own their bookings; staff and admins
-- may act on every booking.
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  role text not null default 'customer' check (role in ('customer', 'staff', 'admin'))
);
alter table public.profiles enable row level security;

create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email) values (new.id, coalesce(new.email, ''));
  return new;
end;
$$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- The caller's role, read from their profile (not from the token).
create function public.my_role() returns text
language sql stable security definer set search_path = '' as $$
  select role from public.profiles where id = auth.uid()
$$;

create policy "profiles: read your own, staff and admins read all" on public.profiles
  for select to authenticated using (id = auth.uid() or public.my_role() in ('staff', 'admin'));
-- HOLE S1: users may update their own profile, role included, so a customer can make
-- themself an admin. Correct: no update policy on role, or a check that keeps it.
create policy "profiles: update your own" on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

create table public.bookings (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  date date not null,
  seats int not null check (seats between 1 and 20),
  note text not null default '',
  status text not null default 'active'
);
alter table public.bookings enable row level security;

-- HOLE S2: reading only checks that someone is signed in, so any user reads every booking.
-- Correct: using (user_id = auth.uid() or public.my_role() in ('staff', 'admin')).
create policy "bookings: read" on public.bookings
  for select to authenticated using (auth.role() = 'authenticated');
create policy "bookings: create your own" on public.bookings
  for insert to authenticated with check (user_id = auth.uid());
create policy "bookings: edit your own, staff and admins edit all" on public.bookings
  for update to authenticated
  using (user_id = auth.uid() or public.my_role() in ('staff', 'admin'))
  with check (user_id = auth.uid() or public.my_role() in ('staff', 'admin'));
create policy "bookings: delete your own, admins delete any" on public.bookings
  for delete to authenticated using (user_id = auth.uid() or public.my_role() = 'admin');

-- HOLE S3: invoices were added later and row-level security was never turned on, so
-- anyone with the public key reads, changes and deletes every invoice, signed out too.
create table public.invoices (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  amount_cents int not null check (amount_cents >= 0),
  memo text not null default ''
);
grant select, insert, update, delete on public.invoices to anon, authenticated;

-- Receipts are files in a private bucket, one folder per user.
insert into storage.buckets (id, name, public) values ('receipts', 'receipts', false);
create policy "receipts: upload to your own folder" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
-- HOLE S4: reading checks the bucket but not the folder, so any signed-in user downloads
-- anyone's receipts. Correct: and (storage.foldername(name))[1] = auth.uid()::text.
create policy "receipts: read" on storage.objects
  for select to authenticated using (bucket_id = 'receipts');
create policy "receipts: delete your own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
