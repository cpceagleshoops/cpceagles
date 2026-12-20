-- League + opponent tracker (Edge Function league-sync).
-- One writer function, callable only by the service role. Each doc is written only if it
-- still has the updated_at the worker read, so a coach's edit in between is never overwritten.
create or replace function public.league_sync_write(p_docs jsonb)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  d jsonb;
  n integer := 0;
  k integer;
begin
  perform set_config('app.actor', 'league-sync', true);
  for d in select * from jsonb_array_elements(coalesce(p_docs, '[]'::jsonb)) loop
    if d->>'coll' not in ('opps', 'stand', 'meta') then
      raise exception 'league_sync_write: collection % not allowed', d->>'coll';
    end if;
    if d->>'expected' is null then
      insert into public.docs (coll, id, data, updated_at)
      values (d->>'coll', d->>'id', d->'data', now())
      on conflict (coll, id) do nothing;
    else
      update public.docs set data = d->'data', updated_at = now()
      where coll = d->>'coll' and id = d->>'id' and updated_at = (d->>'expected')::timestamptz;
    end if;
    get diagnostics k = row_count;
    n := n + k;
  end loop;
  return n;
end $$;

revoke all on function public.league_sync_write(jsonb) from public, anon, authenticated;
grant execute on function public.league_sync_write(jsonb) to service_role;
