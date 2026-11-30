-- Production scheduling for the Arbiter sync worker. Run by hand in the Supabase
-- SQL editor after migrations 20261124000002, 20261124000003, 20261124000004 and
-- 20261125000001 are applied, and after the arbiter-sync Edge Function is deployed.
-- Never run 20261124000001_baseline_schema.sql on production.
--
-- The worker accepts one credential: its own shared secret. Make a long random
-- value (for example `openssl rand -hex 32`) and store the same value twice:
--   1. as the function secret:  supabase secrets set ARBITER_SYNC_TOKEN=<value>
--   2. in Vault as arbiter_worker_token (below), where this cron job reads it.
-- The secret is not a Supabase JWT, so deploy the function with the gateway's JWT
-- check off; the function does its own check and answers 401 to anything else:
--   supabase functions deploy arbiter-sync --no-verify-jwt
-- The service role key is not used as a caller credential and is not stored here.
--
-- Sync stays off until settings.enabled is set true by an admin. While off, each
-- scheduled call returns "disabled" and writes nothing.

create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net with schema extensions;

-- Secrets, inserted once by hand. Never commit these values.
--   select vault.create_secret('<arbiter feed V url>',   'arbiter_feed_v',  'Arbiter varsity feed');
--   select vault.create_secret('<arbiter feed JV url>',  'arbiter_feed_jv', 'Arbiter JV feed');
--   select vault.create_secret('<arbiter feed C url>',   'arbiter_feed_c',  'Arbiter C-Team feed');
--   select vault.create_secret('<the shared secret>',    'arbiter_worker_token', 'Bearer for arbiter-sync');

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
