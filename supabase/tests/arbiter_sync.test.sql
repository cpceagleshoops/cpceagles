-- Local-only, fully rolled back. Run against the local stack:
--   docker exec -i supabase_db_cpceagles psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/arbiter_sync.test.sql

begin;

create function pg_temp.check(p_ok boolean, p_label text) returns void
language plpgsql as $fn$
begin
  if not coalesce(p_ok, false) then raise exception 'FAILED: %', p_label; end if;
  raise notice 'ok: %', p_label;
end $fn$;

create function pg_temp.expect_error(p_sql text, p_pattern text) returns void
language plpgsql as $fn$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlerrm like p_pattern then
      raise notice 'ok: error matches % for %', p_pattern, left(p_sql, 60);
      return;
    end if;
    raise exception 'FAILED: unexpected error "%" for %', sqlerrm, p_sql;
  end;
  raise exception 'FAILED: no error matching "%" for %', p_pattern, p_sql;
end $fn$;

update public.arbiter_sync_settings set enabled = true;

insert into public.docs (coll, id, data) values
  ('games', 'g1', '{"date":"2026-12-03","time":"7:00 PM","opp":"mh"}'),
  ('games', 'g2', '{"date":"2026-12-10","time":"19:00","opp":"x","deleted":true}'),
  ('events', 'e1', '{"kind":"game","who":"all","date":"2026-12-03","start":"19:00","end":"21:00"}'),
  ('events', 'e2', '{"kind":"game","who":"all","date":"2026-12-04","start":"19:00","end":"21:00"}');

-- Time parsing matches the app's comparison rules.
select pg_temp.check(public.arbiter_parse_time('7:00 PM') = '19:00', 'parse 7:00 PM');
select pg_temp.check(public.arbiter_parse_time('19:00') = '19:00', 'parse 24-hour time');
select pg_temp.check(public.arbiter_parse_time('12:00 AM') = '00:00', 'parse 12:00 AM as midnight');
select pg_temp.check(public.arbiter_parse_time('12:30 PM') = '12:30', 'parse 12:30 PM as noon');
select pg_temp.check(public.arbiter_parse_time('7 pm') = '19:00', 'parse bare hour with pm');
select pg_temp.check(public.arbiter_parse_time(U&'\00a07:00\00a0PM') = '19:00', 'parse no-break spaces');
select pg_temp.check(public.arbiter_parse_time('TBA') = 'TBA', 'parse TBA');
select pg_temp.check(public.arbiter_parse_time('') = '', 'parse empty time');
select pg_temp.check(public.arbiter_parse_time('7:60 PM') is null, 'reject minute 60');
select pg_temp.check(public.arbiter_parse_time('13:00 PM') is null, 'reject 13 PM');
select pg_temp.check(public.arbiter_parse_time('24:00') is null, 'reject 24:00');
select pg_temp.check(public.arbiter_parse_time('noon') is null, 'reject words');

-- Snapshot shape: only the managed fields, typed.
select pg_temp.check(public.arbiter_valid_snapshot('games', '{"date":"2026-12-03","time":"19:00","cancelled":false}'), 'valid game snapshot');
select pg_temp.check(not public.arbiter_valid_snapshot('games', '{}'), 'empty snapshot rejected');
select pg_temp.check(not public.arbiter_valid_snapshot('games', '{"date":"2026-12-03","start":"19:00"}'), 'start is not a game field');
select pg_temp.check(not public.arbiter_valid_snapshot('events', '{"date":"2026-12-03","start":"19:00","end":"","cancelled":"false"}'), 'cancelled must be boolean');
select pg_temp.check(not public.arbiter_valid_snapshot('games', '{"date":"12/03/2026","time":"19:00","cancelled":false}'), 'date must be ISO');
select pg_temp.check(not public.arbiter_valid_snapshot('events', '{"date":"2026-12-03","start":"TBA","end":"","cancelled":false}'), 'feed times must be HH:MM');

-- Link creation: guarded by settings, document checks and the same snapshot rules.
select pg_temp.expect_error($$select public.arbiter_create_link('V','u-g1','games','g1','{"date":"2026-12-03","time":"19:00","cancelled":false}','{"time":"19:00"}')$$, '%Invalid Arbiter link changes%');
select pg_temp.expect_error($$select public.arbiter_create_link('JV','u-e2','events','e2','{"date":"2026-12-04","start":"20:00","end":"21:00","cancelled":false}','{}')$$, '%Document does not match%');
select pg_temp.expect_error($$select public.arbiter_create_link('V','u-g2','games','g2','{"date":"2026-12-10","time":"19:00","cancelled":false}','{}')$$, '%Linked document missing or invalid%');

-- A link may fill what the schedule left blank (TBA/blank tip-off, blank end), never overwrite a value.
insert into public.docs (coll, id, data) values
  ('games', 'gf-tba', '{"date":"2026-12-12","time":"TBA","opp":"mh"}'),
  ('events', 'ef-end', '{"kind":"game","who":"all","teams":["JV"],"date":"2026-12-12","start":"17:30","end":""}'),
  ('events', 'ef-set', '{"kind":"game","who":"all","teams":["JV"],"date":"2026-12-13","start":"17:30","end":"19:00"}');
select pg_temp.expect_error($$select public.arbiter_create_link('JV','u-ef-set','events','ef-set','{"date":"2026-12-13","start":"17:30","end":"19:30","cancelled":false}','{"end":"19:30"}')$$, '%Invalid Arbiter link changes%');
select pg_temp.expect_error($$select public.arbiter_create_link('V','u-gf-x','games','gf-tba','{"date":"2026-12-12","time":"19:00","cancelled":false}','{"end":"20:00"}')$$, '%Invalid Arbiter link changes%');
do $do$
declare r jsonb;
begin
  r := public.arbiter_create_link('V','u-gf-tba','games','gf-tba','{"date":"2026-12-12","time":"19:00","cancelled":false}','{"time":"19:00"}');
  perform pg_temp.check(r->>'changed' = 'true' and (select data->>'time' from public.docs where id = 'gf-tba') = '19:00', 'link fills a TBA tip-off');
  r := public.arbiter_create_link('JV','u-ef-end','events','ef-end','{"date":"2026-12-12","start":"17:30","end":"19:00","cancelled":false}','{"end":"19:00"}');
  perform pg_temp.check((select data->>'end' from public.docs where id = 'ef-end') = '19:00', 'link fills a blank end time');
end $do$;

-- Aliases: Arbiter's spelling is remembered on the opponent, once, never its own name.
insert into public.docs (coll, id, data) values ('opps', 'al-1', '{"name":"Eastside Prep"}');
select public.arbiter_learn_alias('al-1', 'Eastside Preparatory School');
select public.arbiter_learn_alias('al-1', 'eastside preparatory school');
select public.arbiter_learn_alias('al-1', 'Eastside Prep');
select public.arbiter_learn_alias('nope', 'X');
select pg_temp.check((select data->'arbiterNames' from public.docs where id = 'al-1') = '["Eastside Preparatory School"]'::jsonb, 'alias saved once, case-insensitive, not the own name');
select pg_temp.check(not has_function_privilege('authenticated', 'public.arbiter_learn_alias(text,text)', 'EXECUTE'), 'alias RPC is internal');

-- g1 has no cancelled key: a missing flag means not cancelled, so nothing changes.
do $do$
declare r jsonb;
begin
  r := public.arbiter_create_link('V','u-g1','games','g1','{"date":"2026-12-03","time":"19:00","cancelled":false}','{}');
  perform pg_temp.check(r->>'changed' = 'false' and r->>'revision' = '0', 'create_link leaves a matching document unchanged');
  r := public.arbiter_create_link('JV','u-e1','events','e1','{"date":"2026-12-03","start":"19:00","end":"21:00","cancelled":false}','{}');
  perform pg_temp.check(r->>'changed' = 'false', 'create_link links a matching event');
  perform pg_temp.expect_error($$select public.arbiter_create_link('C','u-dup','events','e1','{"date":"2026-12-03","start":"19:00","end":"21:00","cancelled":false}','{}')$$, '%duplicate key%');
  r := public.arbiter_create_link('C','u-e2','events','e2','{"date":"2026-12-04","start":"19:00","end":"21:00","cancelled":true}','{"cancelled":true}');
  perform pg_temp.check(r->>'changed' = 'true', 'create_link writes a cancelled flag');
  perform pg_temp.check(exists(select 1 from public.audit where actor = 'arbiter-sync' and coll = 'events' and doc_id = 'e2' and action = 'update'),
    'link creation audits as arbiter-sync');
  perform pg_temp.check((select data->>'cancelled' from public.docs where coll = 'events' and id = 'e2') = 'true', 'cancelled flag is visible on the event');
end $do$;

-- Applying a feed to a game with a box score keyed by its date: the date move is
-- held for a coach; a cancellation applies.
insert into public.docs (coll, id, data) values ('statgames', '2026-12-03', '{"lines":[]}');
select pg_temp.expect_error($$select public.arbiter_apply_source('V','u-g1',9,'{"date":"2026-12-05","time":"19:00","cancelled":true}')$$, '%Stale Arbiter association revision%');
select pg_temp.expect_error($$select public.arbiter_apply_source('V','nope',0,'{"date":"2026-12-05","time":"19:00","cancelled":true}')$$, '%association not found%');
select pg_temp.expect_error($$select public.arbiter_apply_source('V','u-g1',0,'{"date":"2026-12-05","time":"19:00"}')$$, '%Invalid Arbiter projection%');

do $do$
declare r jsonb; d jsonb;
begin
  r := public.arbiter_apply_source('V','u-g1',0,'{"date":"2026-12-05","time":"19:00","cancelled":true}');
  select data into d from public.docs where coll = 'games' and id = 'g1';
  perform pg_temp.check(r->>'revision' = '1' and r->>'changed' = 'true', 'apply advances revision and reports change');
  perform pg_temp.check((r->'conflicts') ? 'date' and not ((r->'conflicts') ? 'cancelled'), 'game date move is held when a box score is keyed by the date');
  perform pg_temp.check(d->>'date' = '2026-12-03', 'game date stays on the coach value');
  perform pg_temp.check((d->>'cancelled')::boolean and d->>'time' = '7:00 PM', 'cancellation applied; unchanged time kept as written');
  perform pg_temp.check(exists(select 1 from public.audit where actor = 'arbiter-sync' and coll = 'games' and doc_id = 'g1' and action = 'update'),
    'sync update audits as arbiter-sync');
end $do$;

select pg_temp.expect_error($$select public.arbiter_apply_source('V','u-g1',0,'{"date":"2026-12-05","time":"19:00","cancelled":true}')$$, '%Stale Arbiter association revision%');

do $do$
declare r jsonb; d jsonb;
begin
  r := public.arbiter_apply_source('V','u-g1',1,'{"date":"2026-12-05","time":"19:00","cancelled":false}');
  select data into d from public.docs where coll = 'games' and id = 'g1';
  perform pg_temp.check(r->>'revision' = '2' and (d->>'cancelled')::boolean = false, 'feed restoring a game clears the cancellation');
end $do$;

do $do$
declare r jsonb;
begin
  r := public.arbiter_apply_source('V','u-g1',2,'{"date":"2026-12-05","time":"19:00","cancelled":false}');
  perform pg_temp.check(r->>'revision' = '2' and r->>'changed' = 'false', 'identical snapshot leaves revision and document unchanged');
end $do$;

-- Event edits: feed changes apply when the coach has not edited; coach edits are kept.
do $do$
declare r jsonb; d jsonb;
begin
  r := public.arbiter_apply_source('JV','u-e1',0,'{"date":"2026-12-03","start":"19:00","end":"21:30","cancelled":false}');
  select data into d from public.docs where coll = 'events' and id = 'e1';
  perform pg_temp.check(d->>'end' = '21:30' and r->'conflicts' = '{}'::jsonb, 'unedited event field syncs');

  update public.docs set data = jsonb_set(data, '{start}', '"20:00"') where coll = 'events' and id = 'e1';
  r := public.arbiter_apply_source('JV','u-e1',1,'{"date":"2026-12-03","start":"19:30","end":"21:30","cancelled":false}');
  select data into d from public.docs where coll = 'events' and id = 'e1';
  perform pg_temp.check(d->>'start' = '20:00' and (r->'conflicts'->'start'->>'local') = '20:00'
    and (r->'conflicts'->'start'->>'source') = '19:30', 'coach edit is kept and recorded as a conflict');

  update public.docs set data = jsonb_set(data, '{start}', '"19:30"') where coll = 'events' and id = 'e1';
  r := public.arbiter_apply_source('JV','u-e1',2,'{"date":"2026-12-03","start":"19:30","end":"21:30","cancelled":false}');
  perform pg_temp.check(r->'conflicts' = '{}'::jsonb and r->>'revision' = '2', 'matching the feed again reports no conflict and leaves the link unchanged');

  update public.docs set data = jsonb_set(data, '{start}', '"21:00"') where coll = 'events' and id = 'e1';
end $do$;

do $do$
declare r jsonb; d jsonb;
begin
  r := public.arbiter_apply_source('JV','u-e1',2,'{"date":"2026-12-03","start":"19:30","end":"19:00","cancelled":false}');
  select data into d from public.docs where coll = 'events' and id = 'e1';
  perform pg_temp.check(r->>'changed' = 'false' and d->>'end' = '21:30' and (r->'conflicts'->'end'->>'source') = '19:00',
    'merged time that would be invalid is held as a conflict and not written');
end $do$;

-- Disabled sync refuses every write path.
update public.arbiter_sync_settings set enabled = false;
select pg_temp.expect_error($$select public.arbiter_apply_source('V','u-g1',2,'{"date":"2026-12-05","time":"19:00","cancelled":false}')$$, '%Arbiter sync is disabled%');
select pg_temp.expect_error($$select public.arbiter_create_link('V','u-new','games','g1','{"date":"2026-12-03","time":"19:00","cancelled":false}','{}')$$, '%Arbiter sync is disabled%');
update public.arbiter_sync_settings set enabled = true;

-- Privileges: only the worker role can run the write RPCs.
select pg_temp.check(has_function_privilege('service_role', 'public.arbiter_apply_source(text,text,bigint,jsonb)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.arbiter_apply_source(text,text,bigint,jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.arbiter_apply_source(text,text,bigint,jsonb)', 'EXECUTE'),
  'apply RPC is callable only by service_role');
select pg_temp.check(has_function_privilege('service_role', 'public.arbiter_create_link(text,text,text,text,jsonb,jsonb)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.arbiter_create_link(text,text,text,text,jsonb,jsonb)', 'EXECUTE'),
  'create_link RPC is callable only by service_role');
select pg_temp.check(not has_function_privilege('authenticated', 'public.arbiter_valid_snapshot(text,jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.arbiter_parse_time(text)', 'EXECUTE'),
  'helper functions are not callable by app roles');
select pg_temp.check(not has_any_column_privilege('authenticated', 'public.arbiter_sync_links', 'SELECT')
  and not has_any_column_privilege('anon', 'public.arbiter_sync_links', 'SELECT'),
  'app roles cannot read the link table; coaches use arbiter_sync_status');
select pg_temp.check(has_column_privilege('authenticated', 'public.arbiter_sync_settings', 'enabled', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.arbiter_sync_settings', 'singleton', 'UPDATE'),
  'only the enabled flag is writable by app roles');
select pg_temp.check(not has_table_privilege('service_role', 'public.arbiter_sync_links', 'INSERT'),
  'worker cannot write links directly');

-- A staff coach cannot read the link table directly.
insert into public.staff (email, name, role, active) values ('coach@example.test', 'Coach', 'coach', true);
set local role authenticated;
select set_config('request.jwt.claims', '{"email":"coach@example.test","role":"authenticated"}', true);
select pg_temp.expect_error($$select source_snapshot from public.arbiter_sync_links$$, '%permission denied%');
reset role;

-- A link whose document was deleted is a tombstone: a surviving copy of the game can take it over.
insert into public.docs (coll, id, data) values
  ('games', 'g-dead', '{"date":"2026-12-20","time":"19:00","opp":"mh"}'),
  ('games', 'g-copy', '{"date":"2026-12-20","time":"19:00","opp":"mh"}');
select public.arbiter_create_link('V','u-dead','games','g-dead','{"date":"2026-12-20","time":"19:00","cancelled":false}','{}');
select pg_temp.expect_error($$select public.arbiter_create_link('V','u-dead','games','g-copy','{"date":"2026-12-20","time":"19:00","cancelled":false}','{}')$$, '%duplicate key%');
delete from public.docs where coll = 'games' and id = 'g-dead';
select pg_temp.check((select count(*) from public.arbiter_sync_links where source_uid = 'u-dead' and doc_id = 'g-dead') = 1,
  'deleting a linked game leaves its link as a tombstone');
select public.arbiter_create_link('V','u-dead','games','g-copy','{"date":"2026-12-20","time":"19:00","cancelled":false}','{}');
select pg_temp.check((select doc_id from public.arbiter_sync_links where source_level = 'V' and source_uid = 'u-dead') = 'g-copy',
  'a surviving copy takes over the link of a deleted game');
delete from public.docs where coll = 'games' and id = 'g-copy';

-- Feed URLs come only from Vault, through a worker-only function.
select vault.create_secret('https://feeds.example.test/v.ics', 'arbiter_feed_v', 'test feed');
select pg_temp.check(public.arbiter_feed_url('V') = 'https://feeds.example.test/v.ics', 'feed url read from vault');
select pg_temp.check(public.arbiter_feed_url('C') is null, 'missing feed url is null');
select pg_temp.expect_error($$select public.arbiter_feed_url('X')$$, '%Invalid Arbiter level%');
select pg_temp.check(has_function_privilege('service_role', 'public.arbiter_feed_url(text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.arbiter_feed_url(text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.arbiter_feed_url(text)', 'EXECUTE'),
  'feed url RPC is callable only by service_role');

select pg_temp.check(not has_function_privilege('authenticated', 'public.arbiter_add_source(text,text,text,text,text,jsonb,boolean,text,boolean)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.arbiter_add_source(text,text,text,text,text,jsonb,boolean,text,boolean)', 'EXECUTE'),
  'add RPC is callable only by service_role');

-- Adding feed events: never cancelled, never onto an occupied day, never a bad name or time.
select pg_temp.expect_error($$select public.arbiter_add_source('X','u-add-x0','X: CPC @ Lions','Lions','home','{"date":"2026-12-06","start":"18:00","end":"19:30","cancelled":false}')$$, '%Invalid Arbiter level for add%');
select pg_temp.expect_error($$select public.arbiter_add_source('JV','u-add-x','JV: CPC @ Lions','Lions','home','{"date":"2026-12-06","start":"18:00","end":"19:30","cancelled":true}')$$, '%Invalid Arbiter projection%');
select pg_temp.expect_error($$select public.arbiter_add_source('JV','u-add-y','JV: CPC @ Lions','Lions','home','{"date":"2026-12-03","start":"18:00","end":"19:30","cancelled":false}')$$, '%Local schedule item already occupies this date%');
select pg_temp.expect_error(format($$select public.arbiter_add_source('JV','u-add-long',%L,'Lions','home','{"date":"2026-12-06","start":"18:00","end":"19:30","cancelled":false}')$$, 'vs ' || repeat('x', 78)), '%Invalid Arbiter title%');
select pg_temp.expect_error($$select public.arbiter_add_source('C','u-add-z','C: CPC @ Lions','Lions','home','{"date":"2026-12-04","start":"18:00","end":"19:30","cancelled":false}')$$, '%Local schedule item already occupies this date%');

do $do$
declare r jsonb; d jsonb;
begin
  r := public.arbiter_add_source('JV','u-add-1','JV: CPC @ Lions','Lions','home','{"date":"2026-12-06","start":"18:00","end":"19:30","cancelled":false}');
  select data into d from public.docs where coll = 'events' and id = r->>'id';
  perform pg_temp.check(r->>'changed' = 'true' and r->>'revision' = '0' and (r->>'id') like 'arb-jv-%',
    'add creates a JV event with a deterministic id');
  perform pg_temp.check(d->>'title' = 'JV: CPC @ Lions' and d->>'start' = '18:00' and d->>'end' = '19:30'
    and d->'teams' = '["JV"]'::jsonb and d->>'kind' = 'game' and d->>'who' = 'all' and d->>'author' = 'arbiter-sync',
    'added event has the app event shape');
  perform pg_temp.check(exists(select 1 from public.arbiter_sync_links where source_level = 'JV' and source_uid = 'u-add-1' and doc_id = r->>'id'),
    'add writes the link for the new document');
  perform pg_temp.check(exists(select 1 from public.audit where actor = 'arbiter-sync' and coll = 'events' and doc_id = r->>'id' and action = 'insert'),
    'added event audits as arbiter-sync');
  perform pg_temp.expect_error($$select public.arbiter_add_source('JV','u-add-2','JV: CPC @ Lions','Lions','home','{"date":"2026-12-06","start":"18:00","end":"19:30","cancelled":false}')$$, '%already occupies%');
end $do$;

-- Varsity adds a game: refused on an occupied day, creates the opponent once, and reuses it by exact name.
select pg_temp.expect_error($$select public.arbiter_add_source('V','u-add-vx','','Hawks','home','{"date":"2026-12-03","time":"18:00","cancelled":false}')$$, '%Local schedule item already occupies this date%');
select pg_temp.expect_error($$select public.arbiter_add_source('V','u-add-vb','','Hawks','home','{"date":"2026-12-07","start":"18:00","end":"19:30","cancelled":false}')$$, '%Invalid Arbiter projection%');
select pg_temp.expect_error($$select public.arbiter_add_source('V','u-add-vc','','   ','home','{"date":"2026-12-07","time":"18:00","cancelled":false}')$$, '%Invalid Arbiter opponent%');
select pg_temp.expect_error($$select public.arbiter_add_source('V','u-add-vd','','Hawks','courtside','{"date":"2026-12-07","time":"18:00","cancelled":false}')$$, '%Invalid Arbiter projection%');

do $do$
declare r jsonb; d jsonb; o jsonb; r2 jsonb; d2 jsonb;
begin
  r := public.arbiter_add_source('V','u-add-v1','CPC @ Hawks','Hawks','away','{"date":"2026-12-07","time":"18:00","cancelled":false}');
  select data into d from public.docs where coll = 'games' and id = r->>'id';
  select data into o from public.docs where coll = 'opps' and data->>'name' = 'Hawks';
  perform pg_temp.check(r->>'changed' = 'true' and (r->>'id') like 'arb-v-%', 'varsity add creates a game with a deterministic id');
  perform pg_temp.check(d->>'date' = '2026-12-07' and d->>'time' = '18:00' and d->>'site' = 'away'
    and (d->>'home')::boolean = false and (d->>'lg')::boolean = false and d->>'opp' = (select id from public.docs where coll = 'opps' and data->>'name' = 'Hawks'),
    'varsity game has the app game shape with the new opponent');
  perform pg_temp.check(o->>'status' = 'none' and (o->>'league')::boolean = false and o->'keys' = '[]'::jsonb,
    'new varsity opponent has the app opponent shape');
  perform pg_temp.check(exists(select 1 from public.arbiter_sync_links where source_level = 'V' and source_uid = 'u-add-v1' and doc_coll = 'games' and doc_id = r->>'id'),
    'varsity add writes a games link');

  r2 := public.arbiter_add_source('V','u-add-v2','hawks  ','hawks  ','home','{"date":"2026-12-08","time":"19:00","cancelled":false}');
  select data into d2 from public.docs where coll = 'games' and id = r2->>'id';
  perform pg_temp.check(d2->>'opp' = d->>'opp' and (select count(*) from public.docs where coll = 'opps' and lower(data->>'name') = 'hawks') = 1,
    'second varsity add reuses the opponent by exact name, case and spacing');
end $do$;

-- Two existing opponents that differ only in case: the add reuses the first by id, without error.
insert into public.docs (coll, id, data) values
  ('opps', 'o-rival-b', '{"name":"Rival Five","city":"","status":"none","league":false,"coach":{},"keys":[],"players":[],"last":[]}'),
  ('opps', 'o-rival-a', '{"name":"rival five","city":"","status":"none","league":false,"coach":{},"keys":[],"players":[],"last":[]}');

do $do$
declare r jsonb; d jsonb;
begin
  r := public.arbiter_add_source('V','u-add-v3','','RIVAL five','home','{"date":"2026-12-09","time":"18:00","cancelled":false}');
  select data into d from public.docs where coll = 'games' and id = r->>'id';
  perform pg_temp.check(d->>'opp' = 'o-rival-a', 'varsity add reuses the first of several case-variant opponents');
end $do$;

-- Varsity dates follow the same merge as every other field: an unedited date
-- moves with Arbiter, a coach-edited date is held, and the coach can take
-- Arbiter's date. Only a box score keyed by the date blocks the move.
insert into public.docs (coll, id, data) values ('games', 'g-mv', '{"date":"2026-12-21","time":"19:00","opp":"mh"}');
select public.arbiter_create_link('V','u-mv','games','g-mv','{"date":"2026-12-21","time":"19:00","cancelled":false}','{}');
do $do$
declare r jsonb;
begin
  r := public.arbiter_apply_source('V','u-mv',0,'{"date":"2026-12-22","time":"19:00","cancelled":false}');
  perform pg_temp.check(r->>'changed' = 'true' and r->'conflicts' = '{}'::jsonb
    and (select data->>'date' from public.docs where coll = 'games' and id = 'g-mv') = '2026-12-22',
    'unedited varsity game date moves with Arbiter');
  update public.docs set data = data || '{"date":"2026-12-23"}' where coll = 'games' and id = 'g-mv';
  r := public.arbiter_apply_source('V','u-mv',1,'{"date":"2026-12-24","time":"19:00","cancelled":false}');
  perform pg_temp.check(r->>'changed' = 'false' and (r->'conflicts') ? 'date'
    and (select data->>'date' from public.docs where coll = 'games' and id = 'g-mv') = '2026-12-23',
    'coach-edited varsity game date is held as a conflict');
  insert into public.docs (coll, id, data) values ('statgames', '2026-12-24', '{"lines":[]}');
end $do$;

-- Coach side: status, fix-or-fail, audit attribution, and persisted flags.
create function pg_temp.field_state(p_coll text, p_id text, p_field text) returns text
language sql as $fn$
  select f ->> 'state' from jsonb_array_elements((public.arbiter_sync_status()) -> 'links') as l,
    jsonb_array_elements(l -> 'fields') as f
  where l ->> 'coll' = p_coll and l ->> 'id' = p_id and f ->> 'field' = p_field
$fn$;

select set_config('app.actor', '', true);

select set_config('request.jwt.claims', '{"email":"nobody@example.test","role":"authenticated"}', true);
select pg_temp.expect_error($$select public.arbiter_sync_status()$$, '%Staff only%');
select pg_temp.expect_error($$select public.arbiter_resolve_conflict('events','e1','start','keep_mine')$$, '%Staff only%');

select set_config('request.jwt.claims', '{"email":"coach@example.test","role":"authenticated"}', true);
select pg_temp.check((public.arbiter_sync_status() ->> 'enabled')::boolean, 'status reports the enabled flag to staff');
select pg_temp.check(not (public.arbiter_sync_status()::text like '%acknowledged%') and not (public.arbiter_sync_status()::text like '%source_snapshot%'),
  'status exposes no acknowledgement or source snapshot column');
select pg_temp.check(pg_temp.field_state('games', 'g1', 'date') = 'out' and pg_temp.field_state('games', 'g1', 'time') = 'ok',
  'a held game date is out of sync and a matching time is ok');
select pg_temp.check(pg_temp.field_state('events', 'e1', 'start') = 'out' and pg_temp.field_state('events', 'e1', 'end') = 'out',
  'event fields differing from the feed are out of sync');

select pg_temp.check(public.arbiter_resolve_conflict('events', 'e1', 'start', 'keep_mine') ->> 'action' = 'keep_mine',
  'keep_mine is accepted for a held event field');
select pg_temp.check(pg_temp.field_state('events', 'e1', 'start') = 'kept'
  and (select data ->> 'start' from public.docs where coll = 'events' and id = 'e1') = '21:00',
  'keep_mine marks the field kept and leaves the coach value');
select pg_temp.expect_error($$select public.arbiter_resolve_conflict('games','g1','time','use_arbiter')$$, '%Already matches Arbiter%');
select pg_temp.expect_error($$select public.arbiter_resolve_conflict('games','g1','date','use_arbiter')$$, '%applied by hand%');
select pg_temp.expect_error($$select public.arbiter_resolve_conflict('games','g-mv','date','use_arbiter')$$, '%applied by hand%');
delete from public.docs where coll = 'statgames' and id = '2026-12-24';
select public.arbiter_resolve_conflict('games', 'g-mv', 'date', 'use_arbiter');
select pg_temp.check((select data ->> 'date' from public.docs where coll = 'games' and id = 'g-mv') = '2026-12-24',
  'use_arbiter moves a varsity game date when no box score is keyed by either date');
select pg_temp.expect_error($$select public.arbiter_resolve_conflict('events','e1','start','delete')$$, '%Invalid action%');
select pg_temp.expect_error($$select public.arbiter_resolve_conflict('games','g1','opp','keep_mine')$$, '%Not an Arbiter field%');
select pg_temp.expect_error($$select public.arbiter_resolve_conflict('games','nope','date','keep_mine')$$, '%Not linked to Arbiter%');
select pg_temp.expect_error($$select public.arbiter_resolve_conflict('events','e1','end','use_arbiter')$$, '%invalid event time%');

select public.arbiter_resolve_conflict('games', 'g1', 'date', 'keep_mine');
select pg_temp.check(pg_temp.field_state('games', 'g1', 'date') = 'kept', 'a game date can be kept, not moved');

-- A coach edit that differs from the acknowledged value reopens the hold.
update public.docs set data = jsonb_set(data, '{start}', '"20:00"') where coll = 'events' and id = 'e1';
select pg_temp.check(pg_temp.field_state('events', 'e1', 'start') = 'out', 'a new coach value reopens a kept hold');
select pg_temp.expect_error($$select public.arbiter_resolve_conflict('events','e1','end','use_arbiter')$$, '%invalid event time%');

select public.arbiter_resolve_conflict('events', 'e1', 'start', 'use_arbiter');
select pg_temp.check((select data ->> 'start' from public.docs where coll = 'events' and id = 'e1') = '19:30'
  and pg_temp.field_state('events', 'e1', 'start') = 'ok'
  and not ((select acknowledged from public.arbiter_sync_links where doc_coll = 'events' and doc_id = 'e1') ? 'start'),
  'use_arbiter writes the Arbiter value, clears the hold and the acknowledgement');
select pg_temp.check((select actor from public.audit where coll = 'events' and doc_id = 'e1' order by id desc limit 1) = 'coach@example.test',
  'a coach fix audits under the coach email, not arbiter-sync');

select set_config('request.jwt.claims', '{"email":"nobody@example.test","role":"authenticated"}', true);
select pg_temp.expect_error($$select public.arbiter_resolve_conflict('games','g1','date','keep_mine')$$, '%Staff only%');
select set_config('request.jwt.claims', '{"email":"coach@example.test","role":"authenticated"}', true);

-- A coach settles review items: add, ignore, keep, accept, reject.
do $do$
declare v_run bigint; r jsonb; d jsonb;
begin
  insert into public.arbiter_sync_runs (outcome) values ('running') returning id into v_run;
  insert into public.docs (coll, id, data) values
    ('events', 'rv-busy', '{"kind":"practice","who":"all","teams":["JV"],"date":"2027-01-11","start":"15:00","end":"16:00","title":"Practice"}'),
    ('games', 'rv-gone', '{"date":"2027-01-14","time":"19:00","opp":"mh"}');
  perform public.arbiter_create_link('V','u-rv-gone','games','rv-gone','{"date":"2027-01-14","time":"19:00","cancelled":false}','{}');
  perform set_config('app.actor', '', true);  -- each RPC is its own transaction in real use
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'JV', 'u-rv-add', 'no-exact-match', '{"date":"2027-01-11","time":"18:00","endTime":"19:30","title":"JV vs Rv Add","opponent":"Rv Add","site":"away","cancelled":false}'),
    (v_run, 'review', 'V', 'u-rv-addv', 'no-exact-match', '{"date":"2027-01-12","time":"19:00","endTime":"21:00","title":"V vs Rv New","opponent":"Rv New","site":"home","cancelled":false}'),
    (v_run, 'review', 'C', 'u-rv-ign', 'no-exact-match', '{"date":"2027-01-13","time":"16:00","endTime":"17:30","title":"C Team","opponent":null,"site":"home","cancelled":false}'),
    (v_run, 'review', 'V', 'u-rv-gone', 'missing-from-feed', '{"date":"2027-01-14","time":"19:00","title":"vs Mountain High","coll":"games","id":"rv-gone"}');

  perform pg_temp.expect_error($$select public.arbiter_resolve_review('JV','u-nope','add')$$, '%Nothing to review%');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('JV','u-rv-add','keep')$$, '%Invalid action%');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('V','u-rv-gone','add')$$, '%Invalid action%');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('C','u-rv-ign','add')$$, '%no opponent%');

  r := public.arbiter_resolve_review('JV','u-rv-add','add');
  select data into d from public.docs where coll = 'events' and id = r->>'id';
  perform pg_temp.check(d->>'title' = '@ Rv Add' and d->>'date' = '2027-01-11' and d->>'start' = '18:00' and d->'teams' = '["JV"]'::jsonb
    and exists(select 1 from public.arbiter_sync_links where source_uid = 'u-rv-add' and doc_id = r->>'id')
    and not exists(select 1 from public.arbiter_sync_flags where source_uid = 'u-rv-add'),
    'coach add puts the game on an occupied day, links it and clears the flag');
  perform pg_temp.check((select actor from public.audit where coll = 'events' and doc_id = r->>'id' order by id desc limit 1) = 'coach@example.test',
    'coach add audits under the coach email');

  r := public.arbiter_resolve_review('V','u-rv-addv','add');
  select data into d from public.docs where coll = 'games' and id = r->>'id';
  perform pg_temp.check(d->>'date' = '2027-01-12' and d->>'site' = 'home'
    and (select data->>'name' from public.docs where coll = 'opps' and id = d->>'opp') = 'Rv New',
    'coach add creates the varsity game and its opponent');

  perform public.arbiter_resolve_review('C','u-rv-ign','ignore');
  perform pg_temp.check(exists(select 1 from public.arbiter_sync_links as l where l.source_uid = 'u-rv-ign'
      and not exists(select 1 from public.docs as x where x.coll = l.doc_coll and x.id = l.doc_id))
    and not exists(select 1 from public.arbiter_sync_flags where source_uid = 'u-rv-ign')
    and not (public.arbiter_sync_status()::text like '%ignored-%'),
    'ignore leaves a link with no document, clears the flag and stays out of the status');

  perform public.arbiter_resolve_review('V','u-rv-gone','keep');
  perform pg_temp.check(not exists(select 1 from public.arbiter_sync_links where source_uid = 'u-rv-gone')
    and exists(select 1 from public.docs where coll = 'games' and id = 'rv-gone')
    and not exists(select 1 from public.arbiter_sync_flags where source_uid = 'u-rv-gone'),
    'keep unlinks a game Arbiter dropped and leaves it on the schedule');

  -- Accept or reject an Arbiter update against a game already on the schedule.
  insert into public.docs (coll, id, data) values
    ('events', 'rv-acc', '{"kind":"game","who":"all","teams":["JV"],"date":"2027-01-15","start":"17:00","end":"18:30","title":"vs Rv Acc"}'),
    ('events', 'rv-rej', '{"kind":"game","who":"all","teams":["C"],"date":"2027-01-16","start":"15:00","end":"16:30","title":"vs Rv Rej"}'),
    ('games', 'rv-same', '{"date":"2027-01-17","time":"7:00 PM","opp":"mh"}');
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'JV', 'u-rv-acc', 'no-exact-match', '{"date":"2027-01-15","time":"19:00","endTime":"20:30","title":"JV vs Rv Accept","opponent":"Rv Accept","site":"home","cancelled":false}'),
    (v_run, 'review', 'C', 'u-rv-rej', 'field-differs', '{"date":"2027-01-16","time":"15:00","endTime":"17:00","title":"C vs Rv Rej","opponent":"Rv Rej","site":"home","cancelled":false}'),
    (v_run, 'review', 'V', 'u-rv-same', 'no-exact-match', '{"date":"2027-01-17","time":"19:00","endTime":"21:00","title":"V vs Mtn High","opponent":"Mtn High","site":"home","cancelled":false}');

  perform pg_temp.expect_error($$select public.arbiter_resolve_review('JV','u-rv-acc','accept')$$, '%Invalid action%');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('JV','u-rv-acc','accept','rv-busy')$$, '%Only a game of this level%');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('JV','u-rv-acc','accept','rv-rej')$$, '%Only a game of this level%');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('JV','u-rv-acc','accept','nope')$$, '%Only a game of this level%');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('V','u-rv-same','reject','rv-gone-x')$$, '%Only a game of this level%');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('V','u-rv-gone','accept','rv-gone')$$, '%Nothing to review%');

  -- Start and end both move later; neither is valid alone against the old pair.
  perform public.arbiter_resolve_review('JV','u-rv-acc','accept','rv-acc');
  select data into d from public.docs where coll = 'events' and id = 'rv-acc';
  perform pg_temp.check(d->>'start' = '19:00' and d->>'end' = '20:30' and d->>'title' = 'vs Rv Acc'
    and exists(select 1 from public.arbiter_sync_links where source_uid = 'u-rv-acc' and doc_id = 'rv-acc'
               and source_snapshot = '{"date":"2027-01-15","start":"19:00","end":"20:30","cancelled":false}'::jsonb)
    and not exists(select 1 from public.arbiter_sync_flags where source_uid = 'u-rv-acc'),
    'accept links the schedule game, writes both Arbiter times and keeps its title');
  perform pg_temp.check((select actor from public.audit where coll = 'events' and doc_id = 'rv-acc' order by id desc limit 1) = 'coach@example.test',
    'accept audits under the coach email');
  perform pg_temp.check(pg_temp.field_state('events', 'rv-acc', 'start') = 'ok' and pg_temp.field_state('events', 'rv-acc', 'end') = 'ok',
    'an accepted game is in sync');

  perform public.arbiter_resolve_review('C','u-rv-rej','reject','rv-rej');
  select data into d from public.docs where coll = 'events' and id = 'rv-rej';
  perform pg_temp.check(d->>'end' = '16:30'
    and exists(select 1 from public.arbiter_sync_links where source_uid = 'u-rv-rej' and doc_id = 'rv-rej')
    and not exists(select 1 from public.arbiter_sync_flags where source_uid = 'u-rv-rej')
    and pg_temp.field_state('events', 'rv-rej', 'end') = 'kept' and pg_temp.field_state('events', 'rv-rej', 'start') = 'ok',
    'reject links the schedule game, leaves it unchanged and shows the difference as kept');
  -- Arbiter changes the game again: the kept difference is back for review.
  r := public.arbiter_apply_source('C','u-rv-rej',0,'{"date":"2027-01-16","start":"15:00","end":"17:30","cancelled":false}');
  perform set_config('app.actor', '', true);
  perform pg_temp.check(r->'conflicts' ? 'end' and pg_temp.field_state('events', 'rv-rej', 'end') = 'out'
    and (select data->>'end' from public.docs where coll = 'events' and id = 'rv-rej') = '16:30',
    'a later Arbiter change to a rejected game comes back for review');

  -- Same time under a different opponent name: nothing to write, just the link.
  perform public.arbiter_resolve_review('V','u-rv-same','accept','rv-same');
  perform pg_temp.check((select data->>'time' from public.docs where coll = 'games' and id = 'rv-same') = '7:00 PM'
    and exists(select 1 from public.arbiter_sync_links where source_uid = 'u-rv-same' and doc_id = 'rv-same')
    and pg_temp.field_state('games', 'rv-same', 'time') = 'ok',
    'accept with no differences links the game and changes nothing');
  -- Linking under Arbiter's spelling teaches the opponent that spelling.
  insert into public.docs (coll, id, data) values ('opps', 'al-mh', '{"name":"Mountain High"}'),
    ('games', 'rv-al', '{"date":"2027-01-18","time":"19:00","opp":"al-mh"}');
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'V', 'u-rv-al', 'no-exact-match', '{"date":"2027-01-18","time":"19:00","endTime":"21:00","title":"V vs MHS","opponent":"Mountain High Sch.","feedOpponent":"Mountain High Sch.","site":"home","cancelled":false}');
  perform public.arbiter_resolve_review('V','u-rv-al','accept','rv-al');
  perform pg_temp.check((select data->'arbiterNames' from public.docs where id = 'al-mh') = '["Mountain High Sch."]'::jsonb,
    'accepting a match saves Arbiter''s name as an alias on the opponent');
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'V', 'u-rv-two', 'no-exact-match', '{"date":"2027-01-17","time":"20:00","endTime":"22:00","title":"V vs Two","opponent":"Two","site":"home","cancelled":false}');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('V','u-rv-two','accept','rv-same')$$, '%already follows another%');
  delete from public.arbiter_sync_flags where source_uid = 'u-rv-two';

  -- Arbiter moved the game to another date: accept moves the schedule game.
  insert into public.docs (coll, id, data) values
    ('events', 'rv-mv', '{"kind":"game","who":"all","teams":["JV"],"date":"2027-01-18","start":"17:00","end":"18:30","title":"vs Rv Move"}');
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'JV', 'u-rv-mv', 'no-exact-match', '{"date":"2027-01-19","time":"17:00","endTime":"18:30","title":"JV vs Rv Move","opponent":"Rv Move","site":"home","cancelled":false}');
  perform public.arbiter_resolve_review('JV','u-rv-mv','accept','rv-mv');
  perform pg_temp.check((select data->>'date' from public.docs where coll = 'events' and id = 'rv-mv') = '2027-01-19'
    and pg_temp.field_state('events', 'rv-mv', 'date') = 'ok',
    'accept moves a schedule game to the Arbiter date');

  -- A dropped game that Arbiter changed is back in review and can then be added.
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'JV', 'u-rv-drop', 'no-exact-match', '{"date":"2027-01-20","time":"17:00","endTime":"18:30","title":"JV vs Rv Drop","opponent":"Rv Drop","site":"home","cancelled":false}');
  perform public.arbiter_resolve_review('JV','u-rv-drop','ignore');
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'JV', 'u-rv-drop', 'no-exact-match', '{"date":"2027-01-20","time":"18:00","endTime":"19:30","title":"JV vs Rv Drop","opponent":"Rv Drop","site":"home","cancelled":false}');
  r := public.arbiter_resolve_review('JV','u-rv-drop','add');
  perform pg_temp.check((select doc_id from public.arbiter_sync_links where source_uid = 'u-rv-drop') = r->>'id'
    and (select data->>'start' from public.docs where coll = 'events' and id = r->>'id') = '18:00',
    'a dropped game that returns to review can be added');

  -- A flag republished for a game that is already settled clears without a second write.
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'JV', 'u-rv-mv', 'no-exact-match', '{"date":"2027-01-19","time":"17:00","endTime":"18:30","title":"JV vs Rv Move","opponent":"Rv Move","site":"home","cancelled":false}');
  r := public.arbiter_resolve_review('JV','u-rv-mv','add');
  perform pg_temp.check(r->>'action' = 'settled' and not exists(select 1 from public.arbiter_sync_flags where source_uid = 'u-rv-mv')
    and (select count(*) from public.docs where coll = 'events' and data->>'date' = '2027-01-19') = 1,
    'a flag for an already settled game clears without adding a copy');

  -- A sync-made opponent a coach renamed is reused, not inserted twice.
  update public.docs set data = data || '{"name":"Rv New HS"}' where coll = 'opps' and id = 'arb-o-' || substr(md5('rv new'), 1, 16);
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'V', 'u-rv-ren', 'no-exact-match', '{"date":"2027-01-21","time":"19:00","endTime":"21:00","title":"V vs Rv New","opponent":"Rv New","site":"home","cancelled":false}');
  r := public.arbiter_resolve_review('V','u-rv-ren','add');
  perform pg_temp.check((select data->>'opp' from public.docs where coll = 'games' and id = r->>'id') = 'arb-o-' || substr(md5('rv new'), 1, 16)
    and (select data->>'name' from public.docs where coll = 'opps' and id = 'arb-o-' || substr(md5('rv new'), 1, 16)) = 'Rv New HS',
    'an add reuses a renamed sync-made opponent');

  -- A coach adding from review picks the existing opponent and marks an exhibition: no second opponent is made.
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'V', 'u-rv-pick', 'no-exact-match', '{"date":"2027-01-23","time":"19:00","endTime":"21:00","title":"V vs Mountain High School","opponent":"Mountain Regional","site":"away","cancelled":false,"newOpponent":true}'),
    (v_run, 'review', 'V', 'u-rv-bad', 'no-exact-match', '{"date":"2027-01-24","time":"19:00","endTime":"21:00","title":"V vs Nobody","opponent":"Nobody Prep","site":"home","cancelled":false,"newOpponent":true}'),
    (v_run, 'review', 'V', 'u-rv-odd', 'unreadable', '{"title":"Varsity Boys Basketball - HS vs One @ Two","date":"2027-01-25","time":"19:00"}');
  insert into public.docs (coll, id, data) values ('opps', 'rv-mr', '{"name":"Mtn Regional"}');
  r := public.arbiter_resolve_review('V','u-rv-pick','add', null, 'rv-mr', true);
  select data into d from public.docs where coll = 'games' and id = r->>'id';
  perform pg_temp.check(d->>'opp' = 'rv-mr' and d->>'type' = 'exh' and d->>'site' = 'away' and d->'lg' = 'false'::jsonb
    and not exists(select 1 from public.docs where coll = 'opps' and data->>'name' = 'Mountain Regional'),
    'coach add against a picked opponent uses it, marks the exhibition and creates no opponent');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('V','u-rv-bad','add', null, 'no-such-opp', false)$$, '%no longer on the schedule%');
  perform pg_temp.check(exists(select 1 from public.arbiter_sync_flags where source_uid = 'u-rv-bad')
    and not exists(select 1 from public.docs where coll = 'opps' and data->>'name' = 'Nobody Prep'),
    'a refused add leaves the review item and adds nothing');
  r := public.arbiter_resolve_review('V','u-rv-bad','add');
  perform pg_temp.check((select data->>'type' from public.docs where coll = 'games' and id = r->>'id') is null
    and exists(select 1 from public.docs where coll = 'opps' and data->>'name' = 'Nobody Prep'),
    'coach add with no pick creates the new opponent, not an exhibition');
  perform pg_temp.expect_error($$select public.arbiter_add_source('V','u-rv-svc','','Mountain High','home','{"date":"2027-01-26","time":"19:00","cancelled":false}', false, 'rv-mr', false)$$, '%no longer on the schedule%');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('V','u-rv-odd','add')$$, '%Invalid action%');
  perform pg_temp.expect_error($$select public.arbiter_resolve_review('V','u-rv-odd','ignore')$$, '%Invalid action%');
  delete from public.arbiter_sync_flags where source_uid = 'u-rv-odd';

  -- A kept game whose Arbiter entry returns under the same UID gets a fresh id; a coach add works with sync off.
  delete from public.arbiter_sync_links where source_uid = 'u-rv-add';
  update public.arbiter_sync_settings set enabled = false where true;
  insert into public.arbiter_sync_flags (run_id, kind, source_level, source_uid, reason, detail) values
    (v_run, 'review', 'JV', 'u-rv-add', 'no-exact-match', '{"date":"2027-01-22","time":"18:00","endTime":"19:30","title":"JV vs Rv Add","opponent":"Rv Add","site":"away","cancelled":false}');
  r := public.arbiter_resolve_review('JV','u-rv-add','add');
  update public.arbiter_sync_settings set enabled = true where true;
  perform pg_temp.check(r->>'id' like 'arb-jv-%-%' and (select count(*) from public.docs where coll = 'events' and data->>'title' = '@ Rv Add') = 2,
    'a relisted game adds under a fresh id, and a coach add works while sync is off');
  perform pg_temp.expect_error($$select public.arbiter_resolve_conflict('events','rv-acc',null,null)$$, '%Invalid action%');
  update public.arbiter_sync_runs set outcome = 'ok', finished_at = clock_timestamp() where id = v_run;
end $do$;

select set_config('request.jwt.claims', '{"email":"nobody@example.test","role":"authenticated"}', true);
select pg_temp.expect_error($$select public.arbiter_resolve_review('V','u-rv-gone','keep')$$, '%Staff only%');
select set_config('request.jwt.claims', '{"email":"coach@example.test","role":"authenticated"}', true);

-- Flags: the worker replaces the whole set for a running run only.
do $do$
declare v_run bigint; v_done bigint; n integer;
begin
  insert into public.arbiter_sync_runs (outcome) values ('running') returning id into v_run;
  n := public.arbiter_publish_flags(v_run,
    '[{"level":"V","uid":"u-x","reason":"no-exact-match","detail":{"date":"2026-12-12","time":"19:00"}}]'::jsonb,
    '[{"collection":"games","id":"g1","reason":"duplicate-local","level":"V"}]'::jsonb);
  perform pg_temp.check(n = 2 and (select count(*) from public.arbiter_sync_flags where run_id = v_run) = 2,
    'publish stores the review and duplicate flags for the run');
  n := public.arbiter_publish_flags(v_run, '[]'::jsonb, '[]'::jsonb);
  perform pg_temp.check((select count(*) from public.arbiter_sync_flags) = 0, 'a later publish replaces the flag set');

  n := public.arbiter_publish_flags(v_run,
    '[{"level":"V","uid":"u-y","reason":"field-differs"}]'::jsonb, '[]'::jsonb);
  insert into public.arbiter_sync_runs (outcome) values ('ok') returning id into v_done;
  perform pg_temp.check((select count(*) from public.arbiter_sync_flags) = 1, 'review flag persists for the coach to read');
  perform pg_temp.expect_error(format($$select public.arbiter_publish_flags(%s, '[]'::jsonb, '[]'::jsonb)$$, v_done), '%Run is not active%');
  perform pg_temp.expect_error(format($$select public.arbiter_publish_flags(%s, '[{"level":"V","uid":"u-z","reason":"Bad Reason"}]'::jsonb, '[]'::jsonb)$$, v_run), '%check constraint%');
  -- Only one run may be recorded as running; finish this one before the next block starts its own.
  update public.arbiter_sync_runs set outcome = 'failed', error_code = 'abandoned', finished_at = clock_timestamp() where id = v_run;
end $do$;

-- Publishing prunes runs older than 30 days and accepts a game missing from the feed.
do $do$
declare v_old bigint; v_run bigint;
begin
  insert into public.arbiter_sync_runs (outcome, started_at) values ('ok', clock_timestamp() - interval '31 days') returning id into v_old;
  insert into public.arbiter_sync_runs (outcome) values ('running') returning id into v_run;
  perform public.arbiter_publish_flags(v_run,
    '[{"level":"V","uid":"u-y","reason":"missing-from-feed","detail":{"date":"2026-12-12","time":"7:00 PM","title":"vs Hawks"}}]'::jsonb, '[]'::jsonb);
  perform pg_temp.check(not exists(select 1 from public.arbiter_sync_runs where id = v_old)
    and exists(select 1 from public.arbiter_sync_runs where id = v_run), 'publish prunes runs older than 30 days and keeps the current one');
  perform pg_temp.check((select reason from public.arbiter_sync_flags) = 'missing-from-feed', 'a game missing from the feed is stored as a review flag');
end $do$;
select pg_temp.check(has_table_privilege('service_role', 'public.arbiter_sync_flags', 'SELECT')
  and not has_table_privilege('service_role', 'public.arbiter_sync_flags', 'INSERT'),
  'worker reads flags and writes them only through the publish RPC');
select pg_temp.expect_error($$insert into public.arbiter_sync_runs (outcome) values ('running'), ('running')$$,
  '%arbiter_sync_runs_one_running%');

set local role authenticated;
select set_config('request.jwt.claims', '{"email":"coach@example.test","role":"authenticated"}', true);
select pg_temp.check((select count(*) from public.arbiter_sync_flags) = 1, 'staff coach reads the persisted flags');
select pg_temp.check((public.arbiter_sync_status() ->> 'enabled')::boolean, 'a coach calls status as the authenticated role');
select pg_temp.expect_error($$select public.arbiter_publish_flags(1, '[]'::jsonb, '[]'::jsonb)$$, '%permission denied%');
select pg_temp.expect_error($$select public.arbiter_apply_source('V','u-g1',2,'{"date":"2026-12-05","time":"19:00","cancelled":false}')$$, '%permission denied%');
select pg_temp.expect_error($$update public.arbiter_sync_runs set outcome = 'ok'$$, '%permission denied%');
select set_config('request.jwt.claims', '{"email":"nobody@example.test","role":"authenticated"}', true);
select pg_temp.check((select count(*) from public.arbiter_sync_flags) = 0, 'non-staff reads no flags');
select pg_temp.expect_error($$select public.arbiter_sync_status()$$, '%Staff only%');
select pg_temp.check(has_function_privilege('authenticated', 'public.arbiter_sync_status()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.arbiter_resolve_conflict(text,text,text,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.arbiter_publish_flags(bigint,jsonb,jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.arbiter_sync_status()', 'EXECUTE'),
  'staff RPCs are callable by app roles; the publish RPC is not');
reset role;

select 'arbiter sync database tests passed (rolling back)' as result;
rollback;
