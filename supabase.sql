-- Run this once in Supabase: Dashboard -> SQL Editor -> New query -> Run.

create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null default auth.uid() references auth.users(id) on delete cascade,
  host_name text,
  title text not null check (char_length(title) between 1 and 100),
  description text check (char_length(description) <= 1000),
  location text not null check (char_length(location) between 1 and 150),
  starts_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists public.rsvps (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  guests int not null check (guests between 1 and 20),
  contact text check (char_length(contact) <= 80),
  note text check (char_length(note) <= 200),
  created_at timestamptz not null default now()
);

alter table public.events enable row level security;
alter table public.rsvps  enable row level security;

-- Events: anyone with the link can read; only the owner can write.
create policy "events are public"   on public.events for select using (true);
create policy "owner inserts event" on public.events for insert to authenticated with check (owner = auth.uid());
create policy "owner updates event" on public.events for update to authenticated using (owner = auth.uid());
create policy "owner deletes event" on public.events for delete to authenticated using (owner = auth.uid());

-- RSVPs: anyone (neighbors, no account) can add one; only the event owner can see or remove them.
create policy "anyone can rsvp" on public.rsvps for insert to anon, authenticated
  with check (exists (select 1 from public.events e where e.id = event_id));
create policy "owner reads rsvps" on public.rsvps for select to authenticated
  using (exists (select 1 from public.events e where e.id = event_id and e.owner = auth.uid()));
create policy "owner deletes rsvps" on public.rsvps for delete to authenticated
  using (exists (select 1 from public.events e where e.id = event_id and e.owner = auth.uid()));

-- Added with email reminders (safe to re-run):
alter table public.rsvps add column if not exists email text check (char_length(email) <= 200);
