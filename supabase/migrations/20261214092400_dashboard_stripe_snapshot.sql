-- A single atomic, server-only reporting snapshot. No wallet or order writes.
create table public.dashboard_stripe_snapshot (
  id text primary key check (id in ('live','test')),
  revision uuid not null,
  checked_at timestamptz not null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object')
);
alter table public.dashboard_stripe_snapshot enable row level security;
revoke all on public.dashboard_stripe_snapshot from public, anon, authenticated;
grant select, insert, update on public.dashboard_stripe_snapshot to service_role;
notify pgrst, 'reload schema';
