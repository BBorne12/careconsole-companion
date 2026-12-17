-- CareConsole companion: the one table its Supabase function uses. Safe to run more than once.
-- Touches nothing else in the project. Each row is one signed-in tester's CareConsole session
-- (cookies + current page), encrypted with a key only that tester's browser tab holds.
create table if not exists public.careconsole_sessions (
  id          text primary key,          -- SHA-256 of the browser's token (the token itself is never stored)
  data        text not null,             -- AES-256-GCM encrypted, gzipped session; unreadable without the token
  expires_at  timestamptz not null,      -- 12 minutes after the last step (CareConsole's own limit is ~13)
  busy_until  timestamptz,               -- set while one step is in progress (one step at a time)
  created_at  timestamptz not null default now()
);
create index if not exists careconsole_sessions_expires_at on public.careconsole_sessions (expires_at);

-- Only the function (service role) may touch it: RLS on with no policies, and no grants to app users.
-- (This project doesn't grant new tables to the service role automatically, so grant it explicitly.)
alter table public.careconsole_sessions enable row level security;
revoke all on table public.careconsole_sessions from anon, authenticated;
grant select, insert, update, delete on table public.careconsole_sessions to service_role;

-- To remove everything later:  drop table public.careconsole_sessions;
