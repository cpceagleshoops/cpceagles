-- Local-only, fully rolled back. Needs migration 20261216000001_film_coach_only.sql applied.
-- Run against the local stack:
--   docker exec -i supabase_db_cpceagles psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/film.test.sql
--
-- Covers who can READ coll = 'film', that coaches and admins can write it, and that the
-- rest of the "team can read" policy is unchanged.
-- Not covered: blocking player WRITES to film. The insert, update and delete policies in
-- the baseline do not block them (docs_settings_admin_* are permissive, so they are OR-ed
-- with the coach policies), so there is nothing true to assert here yet.

begin;

create function pg_temp.check(p_ok boolean, p_label text) returns void
language plpgsql as $fn$
begin
  if not coalesce(p_ok, false) then raise exception 'FAILED: %', p_label; end if;
  raise notice 'ok: %', p_label;
end $fn$;

-- Every row this test reads has an id starting 'ft-', so other rows in the table do not matter.
create function pg_temp.sees(p_coll text, p_id text) returns boolean
language sql as $fn$ select exists(select 1 from public.docs where coll = p_coll and id = p_id) $fn$;

insert into public.staff (email, name, role) values
  ('ft.coach@example.test', 'Film Test Coach', 'coach'),
  ('ft.admin@example.test', 'Film Test Admin', 'admin');

insert into public.docs (coll, id, data) values
  ('film', 'ft-1', '{"title":"Press break","t":754}'),
  ('games', 'ft-g', '{"date":"2026-12-18","time":"7:00 PM","opp":"x"}'),
  ('notes', 'ft-n-team', '{"text":"Bus leaves at 4","vis":"team"}'),
  ('notes', 'ft-n-coach', '{"text":"Lineup thoughts","vis":"coach"}'),
  ('plays', 'ft-p-live', '{"name":"Horns"}'),
  ('plays', 'ft-p-draft', '{"name":"Horns 2","draft":"true"}'),
  ('events', 'ft-e-all', '{"kind":"practice","who":"all","date":"2026-12-17"}'),
  ('events', 'ft-e-coaches', '{"kind":"meeting","who":"coaches","date":"2026-12-17"}'),
  ('gscout_e', 'ft-gs', '{"by":"ft.coach@example.test"}');

set local role authenticated;

-- The shared player login.
select set_config('request.jwt.claims', '{"email":"cpcteam@cpceagles.app","role":"authenticated"}', true);
select pg_temp.check(public.is_member() and not public.is_coach(), 'the team login is a member, not a coach');
select pg_temp.check(not pg_temp.sees('film', 'ft-1'), 'player cannot read a film row');
select pg_temp.check((select count(*) from public.docs where coll = 'film') = 0, 'player reads no film rows at all');
select pg_temp.check(pg_temp.sees('games', 'ft-g'), 'player still reads games');
select pg_temp.check(pg_temp.sees('notes', 'ft-n-team'), 'player still reads team notes');
select pg_temp.check(not pg_temp.sees('notes', 'ft-n-coach'), 'player still cannot read coach-only notes');
select pg_temp.check(pg_temp.sees('plays', 'ft-p-live'), 'player still reads published plays');
select pg_temp.check(not pg_temp.sees('plays', 'ft-p-draft'), 'player still cannot read draft plays');
select pg_temp.check(pg_temp.sees('events', 'ft-e-all'), 'player still reads team events');
select pg_temp.check(not pg_temp.sees('events', 'ft-e-coaches'), 'player still cannot read coaches-only events');
select pg_temp.check(not pg_temp.sees('gscout_e', 'ft-gs'), 'player still cannot read Game Tracker rows');

-- Signed in but neither staff nor the team login.
select set_config('request.jwt.claims', '{"email":"nobody@example.test","role":"authenticated"}', true);
select pg_temp.check((select count(*) from public.docs where id like 'ft-%') = 0, 'a non-member reads nothing');

-- A coach reads everything and writes film.
select set_config('request.jwt.claims', '{"email":"ft.coach@example.test","role":"authenticated"}', true);
select pg_temp.check(public.is_coach() and not public.is_admin(), 'the test coach is a coach, not an admin');
select pg_temp.check(pg_temp.sees('film', 'ft-1'), 'coach reads a film row');
select pg_temp.check((select count(*) from public.docs where id like 'ft-%') = 9, 'coach still reads every sample row');
insert into public.docs (coll, id, data) values ('film', 'ft-coach', '{"title":"Zone offense","t":120}');
select pg_temp.check(pg_temp.sees('film', 'ft-coach'), 'coach inserts a film row');
update public.docs set data = jsonb_set(data, '{t}', '125') where coll = 'film' and id = 'ft-coach';
select pg_temp.check((select data->>'t' from public.docs where coll = 'film' and id = 'ft-coach') = '125', 'coach updates a film row');
delete from public.docs where coll = 'film' and id = 'ft-coach';
select pg_temp.check(not pg_temp.sees('film', 'ft-coach'), 'coach deletes a film row');

-- An admin does the same.
select set_config('request.jwt.claims', '{"email":"ft.admin@example.test","role":"authenticated"}', true);
select pg_temp.check(public.is_admin(), 'the test admin is an admin');
select pg_temp.check(pg_temp.sees('film', 'ft-1'), 'admin reads a film row');
select pg_temp.check((select count(*) from public.docs where id like 'ft-%') = 9, 'admin still reads every sample row');
insert into public.docs (coll, id, data) values ('film', 'ft-admin', '{"title":"Inbounds","t":30}');
select pg_temp.check(pg_temp.sees('film', 'ft-admin'), 'admin inserts a film row');
update public.docs set data = jsonb_set(data, '{t}', '35') where coll = 'film' and id = 'ft-admin';
select pg_temp.check((select data->>'t' from public.docs where coll = 'film' and id = 'ft-admin') = '35', 'admin updates a film row');
delete from public.docs where coll = 'film' and id = 'ft-admin';
select pg_temp.check(not pg_temp.sees('film', 'ft-admin'), 'admin deletes a film row');

reset role;
select pg_temp.check(pg_temp.sees('film', 'ft-1'), 'the seeded film row is untouched');

select 'film database tests passed (rolling back)' as result;
rollback;
