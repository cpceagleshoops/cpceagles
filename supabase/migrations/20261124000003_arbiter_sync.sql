-- Arbiter one-way sync database layer.
-- Requires 20261124000002 (app.actor audit attribution). The worker writes only
-- through the service-role RPCs below, never directly to the link table.

create function public.arbiter_parse_time(p_value text)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_text text;
  v_match text[];
  v_hour integer;
  v_minute integer;
begin
  v_text := btrim(translate(coalesce(p_value, ''),
    E'\011\012\013\014\015' || U&'\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF',
    repeat(' ', 32)));
  if v_text = '' then return ''; end if;
  if lower(v_text) in ('tba', 'tbd') then return 'TBA'; end if;
  v_match := regexp_match(v_text,
    '^([0-9]{1,2})(?:[:.]([0-9]{2}))? *([ap])\.? *m?\.?$', 'i');
  if v_match is null then
    v_match := regexp_match(v_text, '^([0-9]{1,2})[:.]([0-9]{2})$');
  end if;
  if v_match is null then return null; end if;
  v_hour := v_match[1]::integer;
  v_minute := coalesce(v_match[2], '0')::integer;
  if v_minute > 59 then return null; end if;
  if v_match[3] is not null then
    if v_hour < 1 or v_hour > 12 then return null; end if;
    v_hour := v_hour % 12 + case when lower(v_match[3]) = 'p' then 12 else 0 end;
  elsif v_hour > 23 then
    return null;
  end if;
  return lpad(v_hour::text, 2, '0') || ':' || lpad(v_minute::text, 2, '0');
end
$$;

create function public.arbiter_valid_snapshot(p_coll text, p_snapshot jsonb)
returns boolean
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_entry record;
  v_allowed text[];
  v_text text;
begin
  if jsonb_typeof(p_snapshot) is distinct from 'object' or p_snapshot = '{}'::jsonb then
    return false;
  end if;
  v_allowed := case p_coll
    when 'games' then array['date', 'time', 'cancelled']
    when 'events' then array['date', 'start', 'end', 'cancelled']
    else array[]::text[]
  end;
  for v_entry in select key, value from jsonb_each(p_snapshot) loop
    if not (v_entry.key = any (v_allowed)) then return false; end if;
    if v_entry.key = 'cancelled' then
      if jsonb_typeof(v_entry.value) <> 'boolean' then return false; end if;
    else
      if jsonb_typeof(v_entry.value) <> 'string' then return false; end if;
      v_text := v_entry.value #>> '{}';
      if length(v_text) > 2048 then return false; end if;
      if v_entry.key = 'date' and v_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then return false; end if;
      if v_entry.key <> 'date' and v_text <> '' and v_text !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
        return false;
      end if;
    end if;
  end loop;
  return true;
end
$$;

-- A missing cancelled flag means not cancelled; any other missing or
-- non-string managed field is an error, never a silent default.
create function public.arbiter_managed_value(p_data jsonb, p_field text)
returns jsonb
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_value jsonb := p_data -> p_field;
begin
  if p_field = 'cancelled' then
    if v_value is null then return 'false'::jsonb; end if;
    if jsonb_typeof(v_value) <> 'boolean' then
      raise exception 'Linked document has invalid managed field %', p_field;
    end if;
    return v_value;
  end if;
  if v_value is null then
    raise exception 'Linked document lacks managed field %', p_field;
  end if;
  if jsonb_typeof(v_value) <> 'string' then
    raise exception 'Linked document has invalid managed field %', p_field;
  end if;
  return v_value;
end
$$;

create function public.arbiter_comparable(p_field text, p_value jsonb)
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select case
    when p_field in ('time', 'start', 'end') then public.arbiter_parse_time(p_value #>> '{}')
    else p_value #>> '{}'
  end
$$;

create table public.arbiter_sync_settings (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false
);
insert into public.arbiter_sync_settings (singleton, enabled) values (true, false);

create table public.arbiter_sync_links (
  source_level text not null check (source_level in ('V', 'JV', 'C')),
  source_uid text not null check (length(btrim(source_uid)) between 1 and 512),
  doc_coll text not null,
  doc_id text not null check (length(btrim(doc_id)) between 1 and 512),
  source_snapshot jsonb not null,
  revision bigint not null default 0 check (revision >= 0),
  primary key (source_level, source_uid),
  unique (doc_coll, doc_id),
  check ((source_level = 'V' and doc_coll = 'games') or
         (source_level in ('JV', 'C') and doc_coll = 'events')),
  check (public.arbiter_valid_snapshot(doc_coll, source_snapshot))
);

create table public.arbiter_sync_runs (
  id bigint generated always as identity primary key,
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  outcome text not null check (outcome in ('running', 'ok', 'failed')),
  error_code text check (error_code is null or error_code ~ '^[a-z_]{1,64}$'),
  summary jsonb not null default '{}'::jsonb check (jsonb_typeof(summary) = 'object')
);

-- At most one run at a time: two workers starting together cannot both record a
-- running row. The second insert fails and that worker answers "busy".
create unique index arbiter_sync_runs_one_running
  on public.arbiter_sync_runs (outcome) where outcome = 'running';

create function public.arbiter_apply_source(
  p_level text, p_uid text, p_revision bigint, p_snapshot jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_enabled boolean;
  v_link public.arbiter_sync_links%rowtype;
  v_data jsonb;
  v_new_data jsonb;
  v_conflicts jsonb := '{}'::jsonb;
  v_field text;
  v_local jsonb;
  v_next jsonb;
  v_start text;
  v_end text;
  v_link_changed boolean;
begin
  perform set_config('app.actor', 'arbiter-sync', true);
  select enabled into v_enabled from public.arbiter_sync_settings
    where singleton for share;
  if v_enabled is distinct from true then
    raise exception 'Arbiter sync is disabled';
  end if;

  select * into v_link from public.arbiter_sync_links
    where source_level = p_level and source_uid = p_uid for update;
  if not found then
    raise exception 'Arbiter association not found';
  end if;
  if p_revision is distinct from v_link.revision then
    raise exception 'Stale Arbiter association revision';
  end if;
  if public.arbiter_valid_snapshot(v_link.doc_coll, p_snapshot) is distinct from true
     or (select array_agg(k order by k) from jsonb_object_keys(p_snapshot) as t(k))
        is distinct from
        (select array_agg(k order by k) from jsonb_object_keys(v_link.source_snapshot) as t(k)) then
    raise exception 'Invalid Arbiter projection or managed fields changed';
  end if;

  select data into v_data from public.docs
    where coll = v_link.doc_coll and id = v_link.doc_id for update;
  if not found or jsonb_typeof(v_data) is distinct from 'object'
     or (v_data ? 'deleted' and v_data -> 'deleted' not in ('false'::jsonb, 'null'::jsonb)) then
    raise exception 'Linked document missing or invalid';
  end if;

  v_new_data := v_data;
  for v_field in select jsonb_object_keys(v_link.source_snapshot) loop
    v_local := public.arbiter_managed_value(v_data, v_field);
    v_next := p_snapshot -> v_field;
    if public.arbiter_comparable(v_field, v_local) = public.arbiter_comparable(v_field, v_next) then
      continue;
    elsif v_link.doc_coll = 'games' and v_field = 'date' and exists (
            select 1 from public.docs where coll = 'statgames'
              and id in (v_data ->> 'date', v_next #>> '{}')) then
      -- A box score keyed by the old or new date would be orphaned or taken over
      -- by the move, so the date is held for a coach to change by hand.
      v_conflicts := v_conflicts || jsonb_build_object(
        v_field, jsonb_build_object('local', v_local, 'source', v_next));
    elsif public.arbiter_comparable(v_field, v_local)
          = public.arbiter_comparable(v_field, v_link.source_snapshot -> v_field) then
      v_new_data := jsonb_set(v_new_data, array[v_field], v_next);
    else
      v_conflicts := v_conflicts || jsonb_build_object(
        v_field, jsonb_build_object('local', v_local, 'source', v_next));
    end if;
  end loop;

  if v_link.doc_coll = 'events' and v_new_data is distinct from v_data then
    v_start := public.arbiter_parse_time(v_new_data ->> 'start');
    v_end := public.arbiter_parse_time(v_new_data ->> 'end');
    if v_start is null or v_end is null or v_start = 'TBA' or v_end = 'TBA'
       or (v_end <> '' and (v_start = '' or v_end <= v_start)) then
      for v_field in select jsonb_object_keys(v_link.source_snapshot) loop
        if v_new_data -> v_field is distinct from v_data -> v_field then
          v_conflicts := v_conflicts || jsonb_build_object(v_field, jsonb_build_object(
            'local', public.arbiter_managed_value(v_data, v_field), 'source', p_snapshot -> v_field));
        end if;
      end loop;
      v_new_data := v_data;
    end if;
  end if;

  if v_new_data is distinct from v_data then
    update public.docs set data = v_new_data, updated_at = clock_timestamp()
      where coll = v_link.doc_coll and id = v_link.doc_id;
  end if;
  v_link_changed := p_snapshot is distinct from v_link.source_snapshot;
  if v_link_changed then
    update public.arbiter_sync_links
      set source_snapshot = p_snapshot, revision = revision + 1
      where source_level = p_level and source_uid = p_uid;
  end if;
  return jsonb_build_object('revision', v_link.revision + case when v_link_changed then 1 else 0 end,
                            'changed', v_new_data is distinct from v_data,
                            'conflicts', v_conflicts);
end
$$;

-- Auto-link. The worker calls this only for exact date, time and
-- normalized-opponent matches; the date/time check here is a second guard.
-- A link left behind by a deleted document is replaced, so a surviving copy of
-- that game can take it over.
create function public.arbiter_create_link(
  p_level text, p_uid text, p_doc_coll text, p_doc_id text,
  p_snapshot jsonb, p_changes jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_enabled boolean;
  v_data jsonb;
  v_new_data jsonb;
  v_field text;
  v_local text;
begin
  perform set_config('app.actor', 'arbiter-sync', true);
  select enabled into v_enabled from public.arbiter_sync_settings
    where singleton for share;
  if v_enabled is distinct from true then
    raise exception 'Arbiter sync is disabled';
  end if;
  if public.arbiter_valid_snapshot(p_doc_coll, p_snapshot) is distinct from true then
    raise exception 'Invalid Arbiter projection';
  end if;
  -- Besides cancelled, a link may only fill what the schedule left empty: an
  -- event's blank end, or a TBA/blank tip-off (games "time", events "start").
  if jsonb_typeof(p_changes) is distinct from 'object'
     or p_changes - 'cancelled' - 'end' - 'time' - 'start' <> '{}'::jsonb
     or (p_doc_coll = 'games' and (p_changes ? 'end' or p_changes ? 'start'))
     or (p_doc_coll = 'events' and p_changes ? 'time') then
    raise exception 'Invalid Arbiter link changes';
  end if;

  select data into v_data from public.docs
    where coll = p_doc_coll and id = p_doc_id for update;
  if not found or jsonb_typeof(v_data) is distinct from 'object'
     or (v_data ? 'deleted' and v_data -> 'deleted' not in ('false'::jsonb, 'null'::jsonb)) then
    raise exception 'Linked document missing or invalid';
  end if;

  for v_field in select k from jsonb_object_keys(p_changes - 'cancelled') as t(k) loop
    if jsonb_typeof(p_changes -> v_field) is distinct from 'string'
       or btrim(coalesce(v_data ->> v_field, '')) !~* '^(tba|tbd|)$' then
      raise exception 'Invalid Arbiter link changes';
    end if;
  end loop;
  v_new_data := v_data || p_changes;
  for v_field in select jsonb_object_keys(p_snapshot) loop
    v_local := public.arbiter_comparable(v_field, public.arbiter_managed_value(v_new_data, v_field));
    if v_local is null
       or v_local is distinct from public.arbiter_comparable(v_field, p_snapshot -> v_field) then
      raise exception 'Document does not match the Arbiter snapshot';
    end if;
  end loop;

  if v_new_data is distinct from v_data then
    update public.docs set data = v_new_data, updated_at = clock_timestamp()
      where coll = p_doc_coll and id = p_doc_id;
  end if;
  delete from public.arbiter_sync_links as l
    where l.source_level = p_level and l.source_uid = p_uid
      and not exists (
        select 1 from public.docs as d
        where d.coll = l.doc_coll and d.id = l.doc_id
          and (d.data -> 'deleted' is null or d.data -> 'deleted' in ('false'::jsonb, 'null'::jsonb)));
  insert into public.arbiter_sync_links (source_level, source_uid, doc_coll, doc_id, source_snapshot)
    values (p_level, p_uid, p_doc_coll, p_doc_id, p_snapshot);
  return jsonb_build_object('revision', 0, 'changed', v_new_data is distinct from v_data);
end
$$;

-- Adds a feed event that no local document can be. Refused if any local document
-- of that level, deleted or linked, already occupies the date. Varsity adds a
-- games document, creating the opponent when no opponent has that exact name.
-- p_title is used for JV and C events; p_opponent and p_site are used for varsity.
-- p_by_coach: a coach accepted this game from the review list. The add is then
-- audited under the coach, and the occupied-day check, which is what sent the
-- game to review, does not apply.
create function public.arbiter_add_source(
  p_level text, p_uid text, p_title text, p_opponent text, p_site text, p_snapshot jsonb,
  p_by_coach boolean default false,
  -- A coach adding from review may name the existing opponent the game is against
  -- (so another spelling does not become a second opponent) and mark an exhibition.
  p_opp_id text default null, p_exhibition boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_enabled boolean;
  v_date text := p_snapshot ->> 'date';
  v_opponent text;
  v_opp_id text;
  v_opp_matches integer;
  v_id text;
begin
  if not p_by_coach then
    perform set_config('app.actor', 'arbiter-sync', true);
  end if;
  select enabled into v_enabled from public.arbiter_sync_settings
    where singleton for share;
  if not p_by_coach and v_enabled is distinct from true then
    raise exception 'Arbiter sync is disabled';
  end if;
  if p_level not in ('V', 'JV', 'C') then
    raise exception 'Invalid Arbiter level for add';
  end if;
  if p_snapshot -> 'cancelled' is distinct from 'false'::jsonb then
    raise exception 'Invalid Arbiter projection';
  end if;
  if p_level = 'V' then
    if public.arbiter_valid_snapshot('games', p_snapshot) is distinct from true
       or (select array_agg(k order by k) from jsonb_object_keys(p_snapshot) as t(k))
          is distinct from array['cancelled', 'date', 'time']
       or p_site not in ('home', 'away', 'neutral') then
      raise exception 'Invalid Arbiter projection';
    end if;
    v_opponent := regexp_replace(btrim(coalesce(p_opponent, '')), '\s+', ' ', 'g');
    if v_opponent = '' or length(v_opponent) > 60 or v_opponent !~* '[a-z]' then
      raise exception 'Invalid Arbiter opponent';
    end if;
  else
    if public.arbiter_valid_snapshot('events', p_snapshot) is distinct from true
       or (select array_agg(k order by k) from jsonb_object_keys(p_snapshot) as t(k))
          is distinct from array['cancelled', 'date', 'end', 'start'] then
      raise exception 'Invalid Arbiter projection';
    end if;
    if p_title is null or btrim(p_title) = '' or length(p_title) > 80 then
      raise exception 'Invalid Arbiter title';
    end if;
  end if;
  if not p_by_coach and (exists (select 1 from public.docs
             where coll = 'games' and p_level = 'V' and data ->> 'date' = v_date)
     or exists (select 1 from public.docs
             where coll = 'events' and data ->> 'date' = v_date
               and (jsonb_typeof(data -> 'teams') is distinct from 'array'
                    or data -> 'teams' ? p_level))) then
    raise exception 'Local schedule item already occupies this date';
  end if;

  v_id := 'arb-' || lower(p_level) || '-' || substr(md5(p_level || ':' || p_uid), 1, 16);
  -- The id is taken when a coach kept an earlier copy of this game after Arbiter dropped it.
  if exists (select 1 from public.docs
             where coll = case when p_level = 'V' then 'games' else 'events' end and id = v_id) then
    v_id := v_id || '-' || substr(md5(clock_timestamp()::text), 1, 6);
  end if;
  if p_level = 'V' then
    if p_opp_id is not null then
      if not p_by_coach or not exists (select 1 from public.docs where coll = 'opps' and id = p_opp_id
           and not (data ? 'deleted' and data -> 'deleted' not in ('false'::jsonb, 'null'::jsonb))) then
        raise exception 'That opponent is no longer on the schedule. Pick another';
      end if;
      v_opp_matches := 1;
      v_opp_id := p_opp_id;
    else
      select count(*), min(id) into v_opp_matches, v_opp_id from public.docs
        where coll = 'opps'
          and lower(regexp_replace(btrim(data ->> 'name'), '\s+', ' ', 'g')) = lower(v_opponent);
    end if;
    if v_opp_matches = 0 then
      v_opp_id := 'arb-o-' || substr(md5(lower(v_opponent)), 1, 16);
      insert into public.docs (coll, id, data) values ('opps', v_opp_id, jsonb_build_object(
        'name', v_opponent, 'city', '', 'status', 'none', 'league', false,
        'coach', '{}'::jsonb, 'keys', '[]'::jsonb, 'players', '[]'::jsonb, 'last', '[]'::jsonb))
        -- An opponent this sync created and a coach later renamed keeps its id: reuse it.
        on conflict (coll, id) do nothing;
    end if;
    insert into public.docs (coll, id, data) values ('games', v_id, jsonb_build_object(
      'date', p_snapshot -> 'date', 'time', p_snapshot -> 'time', 'opp', v_opp_id,
      'site', p_site, 'home', (p_site = 'home'), 'lg', false)
      || case when p_exhibition then '{"type":"exh"}'::jsonb else '{}'::jsonb end);
    insert into public.arbiter_sync_links (source_level, source_uid, doc_coll, doc_id, source_snapshot)
      values (p_level, p_uid, 'games', v_id, p_snapshot);
  else
    insert into public.docs (coll, id, data) values ('events', v_id, jsonb_build_object(
      'date', p_snapshot -> 'date', 'start', p_snapshot -> 'start', 'end', p_snapshot -> 'end',
      'title', btrim(p_title), 'kind', 'game', 'who', 'all', 'teams', jsonb_build_array(p_level),
      'author', 'arbiter-sync', 'ts', floor(extract(epoch from clock_timestamp()) * 1000)::bigint));
    insert into public.arbiter_sync_links (source_level, source_uid, doc_coll, doc_id, source_snapshot)
      values (p_level, p_uid, 'events', v_id, p_snapshot);
  end if;
  return jsonb_build_object('revision', 0, 'changed', true, 'id', v_id);
end
$$;

revoke all on function public.arbiter_parse_time(text) from public, anon, authenticated, service_role;
revoke all on function public.arbiter_valid_snapshot(text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.arbiter_managed_value(jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.arbiter_comparable(text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.arbiter_apply_source(text, text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.arbiter_apply_source(text, text, bigint, jsonb) to service_role;
revoke all on function public.arbiter_create_link(text, text, text, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.arbiter_create_link(text, text, text, text, jsonb, jsonb) to service_role;
revoke all on function public.arbiter_add_source(text, text, text, text, text, jsonb, boolean, text, boolean) from public, anon, authenticated;
grant execute on function public.arbiter_add_source(text, text, text, text, text, jsonb, boolean, text, boolean) to service_role;

alter table public.arbiter_sync_settings enable row level security;
revoke all on public.arbiter_sync_settings from public, anon, authenticated, service_role;
grant select, update (enabled) on public.arbiter_sync_settings to authenticated;
grant select on public.arbiter_sync_settings to service_role;
create policy arbiter_settings_admin_read on public.arbiter_sync_settings
  for select to authenticated using (public.my_role() = 'admin');
create policy arbiter_settings_admin_toggle on public.arbiter_sync_settings
  for update to authenticated using (public.my_role() = 'admin')
  with check (public.my_role() = 'admin');

alter table public.arbiter_sync_links enable row level security;
revoke all on public.arbiter_sync_links from public, anon, authenticated, service_role;
grant select on public.arbiter_sync_links to service_role;

alter table public.arbiter_sync_runs enable row level security;
revoke all on public.arbiter_sync_runs from public, anon, authenticated, service_role;
grant select on public.arbiter_sync_runs to authenticated;
grant select, insert, update on public.arbiter_sync_runs to service_role;
grant usage on sequence public.arbiter_sync_runs_id_seq to service_role;
create policy arbiter_runs_admin_read on public.arbiter_sync_runs
  for select to authenticated using (public.my_role() = 'admin');
