-- Schedule for the league-sync Edge Function. Uses the same worker token as arbiter-sync
-- (Vault: arbiter_worker_token; function secret: ARBITER_SYNC_TOKEN).
-- Runs once a night at 11:30 PM Pacific (07:30 UTC).
select cron.schedule(
  'league-sync',
  '30 7 * * *',
  $job$
  select net.http_post(
    url := 'https://bxozzgbpgunuyxkqwmvs.supabase.co/functions/v1/league-sync',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets
                                     where name = 'arbiter_worker_token')),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $job$
);
-- Stop: select cron.unschedule('league-sync');
