-- CareConsole companion: check-in streaks. Safe to run more than once.
-- Run in the SQL editor AFTER careconsole_reminders.sql: the patient key below comes from the reminder
-- signing keys made there. Touches only the careconsole_streaks table.
--
-- One row per patient. No names, readings, answers or times: only the current streak's first and last
-- day, the forgiven ("grace") days inside it, and the longest streak so far. Every day from start_on to
-- last_on that isn't in graces was a check-in.
create table if not exists public.careconsole_streaks (
  patient     text primary key,          -- keyed hash of the CareConsole username (never the name itself)
  start_on    date,                      -- first day of the current streak (null: no streak right now)
  last_on     date,                      -- last check-in day of the current streak
  graces      jsonb not null default '[]'::jsonb,  -- forgiven days inside the streak, ["YYYY-MM-DD", ...]
  best        int not null default 0,    -- longest streak so far, in days
  updated_at  timestamptz not null default now()
);

-- Only the function (service role) may touch it.
alter table public.careconsole_streaks enable row level security;
revoke all on table public.careconsole_streaks from anon, authenticated;
grant select, insert, update, delete on table public.careconsole_streaks to service_role;

-- To remove it later:
--   drop table public.careconsole_streaks;
