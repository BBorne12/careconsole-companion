-- CareConsole companion: patient records for the end-of-check-in summary. Safe to run more than once.
-- Run in the SQL editor AFTER careconsole_reminders.sql (the patient key comes from the keys made there).
-- Touches only the careconsole_records table.
--
-- One row per patient: every reading the companion has seen and every finished check-in (questions,
-- answers, education shown, readings, and the summary written), so each new summary can compare with the
-- past. `data` is sealed (AES-256-GCM) with the function's CARECONSOLE_RECORD_KEY secret, so this table
-- alone can't be read. For test patients only.
create table if not exists public.careconsole_records (
  patient     text primary key,          -- keyed hash of the CareConsole username (never the name itself)
  data        text not null,             -- the sealed record (base64)
  updated_at  timestamptz not null default now()
);

-- Only the function (service role) may touch it.
alter table public.careconsole_records enable row level security;
revoke all on table public.careconsole_records from anon, authenticated;
grant select, insert, update, delete on table public.careconsole_records to service_role;

-- To clear every record:   truncate public.careconsole_records;
-- To remove it later:      drop table public.careconsole_records;
