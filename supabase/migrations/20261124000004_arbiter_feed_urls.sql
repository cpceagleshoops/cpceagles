-- Feed URLs live only in Vault. Only the worker's service role can read them, and
-- only through this function. Local only: not approved for production.
-- Secret names: arbiter_feed_v, arbiter_feed_jv, arbiter_feed_c (created via SQL by the owner).

create function public.arbiter_feed_url(p_level text)
returns text
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_url text;
begin
  if p_level not in ('V', 'JV', 'C') then
    raise exception 'Invalid Arbiter level';
  end if;
  select decrypted_secret into v_url from vault.decrypted_secrets
    where name = 'arbiter_feed_' || lower(p_level);
  return v_url;
end
$$;

revoke all on function public.arbiter_feed_url(text) from public, anon, authenticated;
grant execute on function public.arbiter_feed_url(text) to service_role;
