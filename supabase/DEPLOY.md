# Deploying the Arbiter sync and the calendar feed

The site works without any of this: the sync tables and functions are optional, and the
app shows "Not set up yet" until they exist. Sync stays OFF until an admin turns it on.

## Before anything: check the live database

1. **Check the live `log_docs` first.** Migration `20261124000002_audit_actor_setting.sql`
   replaces `public.log_docs()`. Read the live definition and compare it with the baseline
   (`20261124000001_baseline_schema.sql`, `create function public.log_docs()`):

   ```sql
   select pg_get_functiondef('public.log_docs'::regproc);
   ```

   If live differs from the baseline, merge the live changes into `20261124000002` first.
2. Compare the live RLS policies on `public.docs` with the baseline (the Game Tracker
   policies were added there to match live on 2026-11-30):

   ```sql
   select polname, polcmd, polpermissive, pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)
   from pg_policy where polrelid = 'public.docs'::regclass order by polname;
   ```

3. Never run `20261124000001_baseline_schema.sql` on production. With the CLI, record it as
   applied first: `supabase migration repair --status applied 20261124000001`.

## Checklist

- [ ] Steps above done; take a database backup.
- [ ] Apply `20261124000002`, `20261124000003`, `20261124000004`, `20261125000001` (in order).
- [ ] Game film (separate from the sync): apply `20261216000001` after the step 2 policy check; it restates "team can read" in full.
- [ ] Vault secrets: the three Arbiter feed links (`arbiter_feed_v`, `arbiter_feed_jv`,
      `arbiter_feed_c`) and the worker token (see `scheduling/arbiter_sync_schedule.sql`).
- [ ] Deploy the `arbiter-sync` Edge Function.
- [ ] Dry run: run the planner against the real feeds and today's schedule (Node, no writes)
      and check the auto-linked count before turning sync on.
- [ ] Run `scheduling/arbiter_sync_schedule.sql` (cron), then turn sync on in the app
      (Staff & changes, Calendar sync) and watch the first runs.
- [ ] Redeploy the `cal` feed from `functions/cal/index.ts` (one file, no secrets; Verify JWT
      OFF). It must match the app's copy in `index.html`: `node --test functions/cal/parity.test.mjs`.

## Tests

- Node: `node --test supabase/functions/arbiter-sync/lib/*.test.mjs supabase/functions/cal/parity.test.mjs`
- Database: `supabase/tests/arbiter_sync.test.sql` and `supabase/tests/film.test.sql` on a local Postgres 16 (rolled back).
- Browser: `supabase/tests/browser/README.md`.
