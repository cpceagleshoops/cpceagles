#!/bin/sh
# Restores the fixture baseline: seeded schedule, first run done, stage-3 feed synced.
# DELETES every row in docs and the sync tables of the local database.
set -e
command -v node >/dev/null || { echo "node is not on the PATH"; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/.work/env.sh"
node "$HERE/dates.mjs" <<'SQL' | "$DOCKER" exec -i "$DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q
delete from arbiter_sync_flags where true; delete from arbiter_sync_links where true; delete from arbiter_sync_runs where true;
delete from docs where true;
insert into public.docs (coll, id, data) values
  ('opps','bl','{"name":"Blaine"}'),
  ('opps','li','{"name":"Lions"}'),
  ('opps','me','{"name":"Meridian"}'),
  ('games','g1','{"date":"@2026-12-03@","time":"7:00 PM","opp":"bl","site":"home","home":true,"lg":false}'),
  ('games','g9','{"opp":"li","date":"@2026-12-20@","time":"6:00 PM","site":"home","home":true,"lg":false}'),
  ('events','e1','{"kind":"game","who":"all","teams":["JV"],"title":"JV: CPC @ Lions","date":"@2026-12-05@","start":"18:30","end":"20:00"}'),
  ('events','e2','{"kind":"game","who":"all","teams":["C"],"title":"C-Team: vs Lions","date":"@2026-12-05@","start":"16:00","end":"17:30"}'),
  ('events','n1','{"kind":"practice","who":"all","teams":["V"],"title":"Practice","date":"@2026-12-08@","start":"15:30","end":"17:00","note":"Bring water","author":"coach","ts":1}');
update public.arbiter_sync_settings set enabled = true where true;
SQL
sh "$HERE/gen-feeds.sh" 1; sh "$HERE/sync.sh"; sh "$HERE/gen-feeds.sh" 3; sh "$HERE/sync.sh"
