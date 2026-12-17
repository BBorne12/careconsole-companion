-- CareConsole companion: daily check-in reminders (Web Push). Safe to run more than once.
-- Run in the SQL editor AFTER deploying the `careconsole` function. Touches only careconsole_* names:
-- two tables, one helper function, and one scheduled job. pg_cron and pg_net are already on in this
-- project (ClassClaim uses them); "if not exists" leaves them as they are.

-- One row per device that turned reminders on.
create table if not exists public.careconsole_push_subscriptions (
  endpoint      text primary key,      -- the device's push address (given by its browser)
  p256dh        text not null,         -- the device's public key, for encrypting messages
  auth          text not null,
  device        text,                  -- e.g. "iPhone"
  patient       text,                  -- keyed hash of the CareConsole username (never the name itself)
  remind_at     text,                  -- "HH:MM", the patient's own time
  tz            text,                  -- the device's time zone, e.g. "America/Chicago"
  last_sent_on  date,                  -- local date of the last reminder (one a day)
  done_at       timestamptz,           -- last time this patient finished a check-in through the companion
  created_at    timestamptz not null default now()
);
create index if not exists careconsole_push_subscriptions_patient on public.careconsole_push_subscriptions (patient);

-- The signing keys, made by the function the first time it's needed.
create table if not exists public.careconsole_push_keys (
  id          int primary key default 1 check (id = 1),
  public_key  text not null,
  private_jwk jsonb not null,
  created_at  timestamptz not null default now()
);

-- Only the function (service role) may touch them.
alter table public.careconsole_push_subscriptions enable row level security;
alter table public.careconsole_push_keys enable row level security;
revoke all on table public.careconsole_push_subscriptions, public.careconsole_push_keys from anon, authenticated;
grant select, insert, update, delete on table public.careconsole_push_subscriptions, public.careconsole_push_keys to service_role;

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Every 5 minutes: send reminders that are due. Most runs find nothing and finish in milliseconds.
-- Calling it extra times is harmless: each device gets at most one reminder a day.
create or replace function public.careconsole_send_reminders() returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform net.http_post(
    url := 'https://wfyjuogsigboldoeuwem.supabase.co/functions/v1/careconsole/push/run',
    headers := jsonb_build_object('content-type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
end $$;
revoke execute on function public.careconsole_send_reminders() from public, anon, authenticated;

select cron.schedule('careconsole-reminders', '*/5 * * * *', $$select public.careconsole_send_reminders()$$);

-- To remove everything later:
--   select cron.unschedule('careconsole-reminders');
--   drop function public.careconsole_send_reminders();
--   drop table public.careconsole_push_subscriptions, public.careconsole_push_keys;
