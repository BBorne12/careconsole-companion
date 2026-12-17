# Hosting: GitHub Pages + a Supabase function

```
tester's browser ── page (GitHub Pages) ──> Supabase function "careconsole" ──> CareConsole
                                              │
                                              └─ table public.careconsole_sessions (sealed sessions, 12 min)
```

- **The page** (`careconsole-companion/public`) is published by `.github/workflows/pages.yml` on every push to
  `main`, to `https://ccweb.benborne.net/` (custom domain; the old `bborne12.github.io/careconsole-companion/`
  address redirects there). The workflow writes `config.js` with the
  function's address.
- **The function** (`functions/careconsole/index.ts`) is the companion's shared API (`careconsole-companion/src/api.js`)
  plus a session store in one table. Each tester's CareConsole session is kept there between steps, encrypted
  with a key derived from a token that only their browser tab holds; the table stores a hash of the token, never
  the token. Rows expire 12 minutes after the last step.
- It runs in **ClassClaim's Supabase project**, next to ClassClaim. It shares nothing with it: its own function
  name, its own table (RLS on, no policies, no grants to app users), and it never uses Supabase sign-in (so
  ClassClaim's new-user trigger never runs). This folder has **no migrations on purpose**: never run
  `supabase db push`, `db pull` or `db reset` from here, or the CLI will try to reconcile ClassClaim's migrations.

## One-time setup

1. **Table:** run [`careconsole_sessions.sql`](careconsole_sessions.sql) once in the Supabase dashboard
   (SQL Editor → New query → paste → Run). It only creates that table.
2. **GitHub Pages:** repo Settings → Pages → Source: **GitHub Actions**.
3. **Function settings** (optional; the defaults are the real CareConsole, and both page addresses as allowed sites):
   ```powershell
   npx supabase secrets set --project-ref wfyjuogsigboldoeuwem "CARECONSOLE_ALLOWED_ORIGINS=https://ccweb.benborne.net,https://bborne12.github.io"
   ```

## Deploy the function

```powershell
npx supabase login                     # once, opens the browser
cd careconsole-companion; npm run build:function; cd ..
npx supabase functions deploy careconsole --project-ref wfyjuogsigboldoeuwem --no-verify-jwt
```

`build:function` copies the shared code into `functions/careconsole/lib/` (generated, git-ignored), since the
deploy only bundles files under `supabase/`.

## Check it / remove it

- `https://wfyjuogsigboldoeuwem.supabase.co/functions/v1/careconsole/healthz` → `{"ok":true}`
- Logs: dashboard → Edge Functions → careconsole → Logs (step kinds only, no patient data).
- Remove: `npx supabase functions delete careconsole --project-ref wfyjuogsigboldoeuwem`, then
  `drop table public.careconsole_sessions;` in the SQL Editor, and turn off Pages in the repo settings.
