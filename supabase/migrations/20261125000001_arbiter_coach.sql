-- Coach side of Arbiter sync: out-of-sync status, fix-or-fail, and persisted
-- review and duplicate flags.
-- Requires 20261124000003.

alter table public.arbiter_sync_links
  add column acknowledged jsonb not null default '{}'::jsonb
    check (jsonb_typeof(acknowledged) = 'object');

create function public.arbiter_link_fields(p_link public.arbiter_sync_links, p_data jsonb)
returns jsonb
language plpgsql
stable
set search_path = pg_catalog
as $$
declare
  v_field text;
  v_source jsonb;
  v_local jsonb;
  v_local_norm text;
  v_source_norm text;
  v_ack jsonb;
  v_state text;
  v_out jsonb := '[]'::jsonb;
begin
  for v_field in select jsonb_object_keys(p_link.source_snapshot) loop
    v_source := p_link.source_snapshot -> v_field;
    v_local := coalesce(p_data -> v_field,
      case when v_field = 'cancelled' then 'false'::jsonb else '""'::jsonb end);
    v_local_norm := public.arbiter_comparable(v_field, v_local);
    v_source_norm := public.arbiter_comparable(v_field, v_source);
    v_ack := p_link.acknowledged -> v_field;
    if v_local_norm is not distinct from v_source_norm then
      v_state := 'ok';
    elsif v_ack is not null
          and v_ack ->> 'local' is not distinct from v_local_norm
          and v_ack ->> 'source' is not distinct from v_source_norm then
      v_state := 'kept';
    else
      v_state := 'out';
    end if;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'field', v_field, 'local', v_local, 'source', v_source, 'state', v_state));
  end loop;
  return v_out;
end
$$;

create function public.arbiter_sync_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog
as $$
begin
  if coalesce(public.my_role(), '') not in ('admin', 'coach') then
    raise exception 'Staff only';
  end if;
  return jsonb_build_object(
    'enabled', coalesce((select enabled from public.arbiter_sync_settings where singleton), false),
    'lastOkAt', (select max(finished_at) from public.arbiter_sync_runs where outcome = 'ok'),
    'links', coalesce((
      select jsonb_agg(jsonb_build_object(
        'coll', l.doc_coll, 'id', l.doc_id, 'level', l.source_level,
        'fields', public.arbiter_link_fields(l, d.data))
        order by l.doc_coll, l.doc_id)
      from public.arbiter_sync_links as l
      join public.docs as d on d.coll = l.doc_coll and d.id = l.doc_id
      where d.data -> 'deleted' is null or d.data -> 'deleted' in ('false'::jsonb, 'null'::jsonb)
    ), '[]'::jsonb));
end
$$;

-- Fix (use_arbiter) writes the Arbiter value and clears the hold. Fail (keep_mine)
-- keeps the coach's value and records it against the current Arbiter value, so the
-- hold stays visible as "kept" until either side changes again. A game date is
-- not moved from here while a box score (statgames) is keyed by either date.
-- p_field null settles every field that differs in one write, so a start and end
-- that only make sense together are applied together.
create function public.arbiter_resolve_conflict(p_coll text, p_id text, p_field text, p_action text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_link public.arbiter_sync_links%rowtype;
  v_data jsonb;
  v_field text;
  v_source jsonb;
  v_local jsonb;
  v_local_norm text;
  v_source_norm text;
  v_next jsonb;
  v_kept jsonb := '{}'::jsonb;
  v_fixed text[] := '{}';
  v_start text;
  v_end text;
begin
  if coalesce(public.my_role(), '') not in ('admin', 'coach') then
    raise exception 'Staff only';
  end if;
  if p_action is null or p_action not in ('use_arbiter', 'keep_mine') then
    raise exception 'Invalid action';
  end if;

  select * into v_link from public.arbiter_sync_links
    where doc_coll = p_coll and doc_id = p_id for update;
  if not found then
    raise exception 'Not linked to Arbiter';
  end if;
  if p_field is not null and not (v_link.source_snapshot ? p_field) then
    raise exception 'Not an Arbiter field';
  end if;

  select data into v_data from public.docs
    where coll = p_coll and id = p_id for update;
  if not found or jsonb_typeof(v_data) is distinct from 'object'
     or (v_data ? 'deleted' and v_data -> 'deleted' not in ('false'::jsonb, 'null'::jsonb)) then
    raise exception 'Linked document missing';
  end if;

  v_next := v_data;
  for v_field in select k from jsonb_object_keys(v_link.source_snapshot) as t(k)
                 where p_field is null or k = p_field loop
    v_source := v_link.source_snapshot -> v_field;
    v_local := coalesce(v_data -> v_field,
      case when v_field = 'cancelled' then 'false'::jsonb else '""'::jsonb end);
    v_local_norm := public.arbiter_comparable(v_field, v_local);
    v_source_norm := public.arbiter_comparable(v_field, v_source);
    if v_local_norm is not distinct from v_source_norm then
      if p_field is not null then
        raise exception 'Already matches Arbiter';
      end if;
    elsif p_action = 'keep_mine' then
      v_kept := v_kept || jsonb_build_object(v_field, jsonb_build_object(
        'local', v_local_norm, 'source', v_source_norm));
    else
      if p_coll = 'games' and v_field = 'date' and exists (
           select 1 from public.docs where coll = 'statgames'
             and id in (v_data ->> 'date', v_source #>> '{}')) then
        raise exception 'Date changes from Arbiter are applied by hand';
      end if;
      v_next := v_next || jsonb_build_object(v_field, v_source);
      v_fixed := v_fixed || v_field;
    end if;
  end loop;

  if p_coll = 'events' and (v_next -> 'start', v_next -> 'end')
                           is distinct from (v_data -> 'start', v_data -> 'end') then
    v_start := public.arbiter_parse_time(v_next ->> 'start');
    v_end := public.arbiter_parse_time(v_next ->> 'end');
    if v_start is null or v_end is null or v_start = 'TBA' or v_end = 'TBA'
       or (v_end <> '' and (v_start = '' or v_end <= v_start)) then
      raise exception 'Arbiter time would leave an invalid event time';
    end if;
  end if;

  if v_next is distinct from v_data then
    update public.docs set data = v_next, updated_at = clock_timestamp()
      where coll = p_coll and id = p_id;
  end if;
  update public.arbiter_sync_links set acknowledged = (acknowledged || v_kept) - v_fixed
    where doc_coll = p_coll and doc_id = p_id;
  return jsonb_build_object('action', p_action, 'field', p_field);
end
$$;

create table public.arbiter_sync_flags (
  id bigint generated always as identity primary key,
  run_id bigint not null references public.arbiter_sync_runs (id),
  kind text not null check (kind in ('review', 'duplicate')),
  source_level text check (source_level in ('V', 'JV', 'C')),
  source_uid text check (length(btrim(source_uid)) between 1 and 512),
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
  doc_coll text check (doc_coll in ('games', 'events')),
  doc_id text check (length(btrim(doc_id)) between 1 and 512),
  reason text not null check (reason ~ '^[a-z-]{1,64}$'),
  check ((kind = 'review' and source_level is not null and source_uid is not null
          and doc_coll is null and doc_id is null) or
         (kind = 'duplicate' and doc_coll is not null and doc_id is not null
          and source_level is null and source_uid is null))
);

-- Replaces the whole flag set in one transaction. Called only by the worker, only
-- for the run that is still running, and only when every level succeeded. Runs
-- older than 30 days are pruned here, where no flag can still refer to them.
create function public.arbiter_publish_flags(p_run_id bigint, p_review jsonb, p_duplicates jsonb)
returns integer
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if not exists (select 1 from public.arbiter_sync_runs where id = p_run_id and outcome = 'running') then
    raise exception 'Run is not active';
  end if;
  if jsonb_typeof(p_review) is distinct from 'array' or jsonb_typeof(p_duplicates) is distinct from 'array' then
    raise exception 'Invalid flags';
  end if;

  -- "where true": the API roles load safeupdate, which refuses a bare DELETE.
  delete from public.arbiter_sync_flags where true;
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, detail, reason)
    select p_run_id, 'review', r ->> 'level', r ->> 'uid', coalesce(r -> 'detail', '{}'::jsonb), r ->> 'reason'
    from jsonb_array_elements(p_review) as r;
  insert into public.arbiter_sync_flags (run_id, kind, doc_coll, doc_id, reason)
    select p_run_id, 'duplicate', d ->> 'collection', d ->> 'id', d ->> 'reason'
    from jsonb_array_elements(p_duplicates) as d;
  delete from public.arbiter_sync_runs
    where id <> p_run_id and started_at < clock_timestamp() - interval '30 days';
  return jsonb_array_length(p_review) + jsonb_array_length(p_duplicates);
end
$$;

-- A coach settles one "needs review" item. The flag's detail is what the worker
-- published for it (date, times, opponent, site, and the linked document when
-- there is one).
--   accept  the Arbiter game is the schedule game p_doc_id: link them and write
--           Arbiter's date and times to it
--   reject  the same link, but the schedule game stays as it is; its differences
--           show as kept until Arbiter changes again
--   add     put the Arbiter game on the schedule as a new game, linked, even on
--           an occupied day
--   ignore  drop this Arbiter game from review: a link with no document, like
--           the tombstone a deleted synced game leaves. It is not added or shown
--           again unless Arbiter changes it; adding a matching game by hand
--           later links it.
--   keep    for a game Arbiter no longer lists: keep it and stop following
--           Arbiter for it (the link is removed)
-- Remembers Arbiter's spelling of an opponent (data.arbiterNames on the opps doc)
-- once a coach has linked or added a game under it, so the next run matches it.
-- Case-insensitive; the opponent's own name and repeats are skipped.
create function public.arbiter_learn_alias(p_opp_id text, p_name text)
returns void
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_data jsonb;
  v_name text := regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g');
  v_names jsonb;
begin
  if p_opp_id is null or v_name = '' or length(v_name) > 80 then
    return;
  end if;
  select data into v_data from public.docs where coll = 'opps' and id = p_opp_id for update;
  if not found or jsonb_typeof(v_data) is distinct from 'object' or lower(v_data ->> 'name') = lower(v_name) then
    return;
  end if;
  v_names := case when jsonb_typeof(v_data -> 'arbiterNames') = 'array' then v_data -> 'arbiterNames' else '[]'::jsonb end;
  if exists (select 1 from jsonb_array_elements_text(v_names) as t(n) where lower(n) = lower(v_name)) then
    return;
  end if;
  update public.docs set data = jsonb_set(v_data, '{arbiterNames}', v_names || to_jsonb(v_name)),
                         updated_at = clock_timestamp()
    where coll = 'opps' and id = p_opp_id;
end
$$;

create function public.arbiter_resolve_review(p_level text, p_uid text, p_action text,
                                              p_doc_id text default null,
                                              p_opp_id text default null,
                                              p_exhibition boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_flag public.arbiter_sync_flags%rowtype;
  v_detail jsonb;
  v_coll text;
  v_snapshot jsonb;
  v_site text;
  v_opponent text;
  v_data jsonb;
  v_result jsonb := '{}'::jsonb;
begin
  if coalesce(public.my_role(), '') not in ('admin', 'coach') then
    raise exception 'Staff only';
  end if;
  select * into v_flag from public.arbiter_sync_flags
    where kind = 'review' and source_level = p_level and source_uid = p_uid
    order by id limit 1 for update;
  if not found then
    raise exception 'Nothing to review for this game';
  end if;
  v_detail := v_flag.detail;
  v_coll := case when p_level = 'V' then 'games' else 'events' end;

  if p_action = 'keep' then
    if v_flag.reason <> 'missing-from-feed' then
      raise exception 'Invalid action';
    end if;
    delete from public.arbiter_sync_links where source_level = p_level and source_uid = p_uid;
  elsif p_action in ('accept', 'reject', 'add', 'ignore') then
    if v_flag.reason not in ('no-exact-match', 'shared-local-match', 'field-differs')
       or (p_action = 'add' and v_flag.reason <> 'no-exact-match')
       or (p_action in ('accept', 'reject') and p_doc_id is null) then
      raise exception 'Invalid action';
    end if;
    -- Settled since the flags were published (a run was in flight): nothing to do.
    if exists (select 1 from public.arbiter_sync_links as l
               join public.docs as d on d.coll = l.doc_coll and d.id = l.doc_id
               where l.source_level = p_level and l.source_uid = p_uid) then
      delete from public.arbiter_sync_flags
        where kind = 'review' and source_level = p_level and source_uid = p_uid;
      return jsonb_build_object('action', 'settled');
    end if;
    v_snapshot := case when p_level = 'V'
      then jsonb_build_object('date', v_detail -> 'date', 'time', v_detail -> 'time',
                              'cancelled', coalesce(v_detail -> 'cancelled', 'false'::jsonb))
      else jsonb_build_object('date', v_detail -> 'date', 'start', v_detail -> 'time',
                              'end', v_detail -> 'endTime',
                              'cancelled', coalesce(v_detail -> 'cancelled', 'false'::jsonb)) end;
    if public.arbiter_valid_snapshot(v_coll, v_snapshot) is distinct from true then
      raise exception 'This game cannot be settled here. Add or edit it by hand';
    end if;
    -- A link with no document (a dropped or deleted game) gives way to the new choice.
    delete from public.arbiter_sync_links as l
      where l.source_level = p_level and l.source_uid = p_uid
        and not exists (select 1 from public.docs as d where d.coll = l.doc_coll and d.id = l.doc_id);
    if p_action = 'add' then
      v_opponent := btrim(coalesce(v_detail ->> 'opponent', ''));
      v_site := coalesce(v_detail ->> 'site', 'home');
      if v_opponent = '' then
        raise exception 'Arbiter has no opponent for this game yet. Add it by hand';
      end if;
      if p_level = 'V' and p_opp_id is not null then
        perform public.arbiter_learn_alias(p_opp_id, coalesce(v_detail ->> 'feedOpponent', v_opponent));
      end if;
      v_result := public.arbiter_add_source(p_level, p_uid,
        case when v_site = 'away' then '@ ' else 'vs ' end || v_opponent,
        v_opponent, v_site, v_snapshot, true,
        case when p_level = 'V' then p_opp_id end, p_level = 'V' and coalesce(p_exhibition, false));
    else
      if p_action <> 'ignore' then
        select data into v_data from public.docs
          where coll = v_coll and id = p_doc_id for update;
        if not found or jsonb_typeof(v_data) is distinct from 'object'
           or (v_data ? 'deleted' and v_data -> 'deleted' not in ('false'::jsonb, 'null'::jsonb))
           or (v_coll = 'events' and (v_data ->> 'kind' is distinct from 'game'
                                      or jsonb_typeof(v_data -> 'teams') is distinct from 'array'
                                      or not v_data -> 'teams' ? p_level)) then
          raise exception 'Only a game of this level can take an Arbiter update';
        end if;
        if exists (select 1 from public.arbiter_sync_links
                   where doc_coll = v_coll and doc_id = p_doc_id) then
          raise exception 'That game already follows another Arbiter game';
        end if;
      end if;
      insert into public.arbiter_sync_links (source_level, source_uid, doc_coll, doc_id, source_snapshot)
        values (p_level, p_uid, v_coll,
                case when p_action = 'ignore'
                  then 'ignored-' || substr(md5(p_level || ':' || p_uid), 1, 16) else p_doc_id end,
                v_snapshot);
      if p_action <> 'ignore' then
        perform public.arbiter_resolve_conflict(v_coll, p_doc_id, null,
          case when p_action = 'accept' then 'use_arbiter' else 'keep_mine' end);
        -- The coach said this Arbiter game is our game: learn Arbiter's name for the opponent.
        if p_level = 'V' then
          perform public.arbiter_learn_alias(v_data ->> 'opp', v_detail ->> 'feedOpponent');
        end if;
        v_result := jsonb_build_object('id', p_doc_id);
      end if;
    end if;
  else
    raise exception 'Invalid action';
  end if;

  delete from public.arbiter_sync_flags
    where kind = 'review' and source_level = p_level and source_uid = p_uid;
  return v_result || jsonb_build_object('action', p_action);
end
$$;

revoke all on function public.arbiter_resolve_review(text, text, text, text, text, boolean) from public, anon;
grant execute on function public.arbiter_resolve_review(text, text, text, text, text, boolean) to authenticated;
revoke all on function public.arbiter_link_fields(public.arbiter_sync_links, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.arbiter_learn_alias(text, text) from public, anon, authenticated;
revoke all on function public.arbiter_sync_status() from public, anon;
grant execute on function public.arbiter_sync_status() to authenticated;
revoke all on function public.arbiter_resolve_conflict(text, text, text, text) from public, anon;
grant execute on function public.arbiter_resolve_conflict(text, text, text, text) to authenticated;
revoke all on function public.arbiter_publish_flags(bigint, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.arbiter_publish_flags(bigint, jsonb, jsonb) to service_role;

alter table public.arbiter_sync_flags enable row level security;
revoke all on public.arbiter_sync_flags from public, anon, authenticated, service_role;
grant select on public.arbiter_sync_flags to authenticated;
grant select on public.arbiter_sync_flags to service_role;
create policy arbiter_flags_staff_read on public.arbiter_sync_flags
  for select to authenticated using (public.my_role() in ('admin', 'coach'));
