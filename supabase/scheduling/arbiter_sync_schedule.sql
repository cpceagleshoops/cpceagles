-- Production scheduling for the Arbiter sync worker. Run by hand in the Supabase
-- SQL editor after migrations 20261124000002, 20261124000003, 20261124000004 and
-- 20261125000001 are applied, and after the arbiter-sync Edge Function is deployed.
-- Never run 20261124000001_baseline_schema.sql on production.
--
-- Sync stays off until settings.enabled is set true by an admin. While off, each
-- scheduled call returns "disabled" and writes nothing.

create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net with schema extensions;

-- Secrets, inserted once by hand. Never commit these values.
--   select vault.create_secret('<arbiter feed V url>',   'arbiter_feed_v',  'Arbiter varsity feed');
--   select vault.create_secret('<arbiter feed JV url>',  'arbiter_feed_jv', 'Arbiter JV feed');
--   select vault.create_secret('<arbiter feed C url>',   'arbiter_feed_c',  'Arbiter C-Team feed');
--   select vault.create_secret('<service role key>',     'arbiter_worker_token', 'Bearer for arbiter-sync');

-- Replace YOUR-PROJECT-REF with the production project ref before running.
select cron.schedule(
  'arbiter-sync',
  '7,37 * * * *',
  $job$
  select net.http_post(
    url := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/arbiter-sync',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets
                                     where name = 'arbiter_worker_token')),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $job$
);

-- To stop scheduled sync entirely:
--   select cron.unschedule('arbiter-sync');
