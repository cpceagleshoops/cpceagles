#!/bin/sh
# One-time setup for the browser tests, against a LOCAL Supabase stack only.
# It creates test accounts, points the feed secrets at fixture feeds, builds a
# local copy of index.html, and starts the feed server, page server and worker.
# Requires: docker, the Supabase CLI (`supabase start` already run in the repo
# root, which applies the migrations), deno, python3, openssl, node.
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
W="$HERE/.work"; mkdir -p "$W/site" "$W/feeds"
SUPABASE=${SUPABASE_CLI:-supabase}; DOCKER=${DOCKER:-docker}; DENO=${DENO:-deno}
DB_CONTAINER=${DB_CONTAINER:-supabase_db_cpceagles}
PASS=local-test-pass-123; TEAM_PASS=local-team-pass-123
PAGE_PORT=${PAGE_PORT:-8090}

(cd "$ROOT" && "$SUPABASE" status -o env) > "$W/status.env"
. "$W/status.env"
case "$API_URL" in http://127.0.0.1:*|http://localhost:*) ;; *) echo "Refusing to run: $API_URL is not a local stack"; exit 1;; esac
cat > "$W/env.sh" <<ENV
export SUPABASE_URL="$API_URL"
export SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY"
export ARBITER_SYNC_TOKEN="local-browser-tests-worker-token-0000"
export PUBLISHABLE_KEY="${PUBLISHABLE_KEY:-$ANON_KEY}"
export DOCKER="$DOCKER"
export DB_CONTAINER="$DB_CONTAINER"
export PAGE_PORT="$PAGE_PORT"
ENV
. "$W/env.sh"

# Test accounts: a coach, an admin and the shared team login.
for u in coach.test@example.test:$PASS admin.test@example.test:$PASS cpcteam@cpceagles.app:$TEAM_PASS; do
  curl -s -o /dev/null -X POST "$API_URL/auth/v1/admin/users" -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
    -H "Content-Type: application/json" -d "{\"email\":\"${u%%:*}\",\"password\":\"${u##*:}\",\"email_confirm\":true}"
done
"$DOCKER" exec -i "$DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q <<'SQL'
insert into public.staff (email, name, role) values
  ('coach.test@example.test', 'Test Coach', 'coach'), ('admin.test@example.test', 'Test Admin', 'admin')
  on conflict (email) do update set role = excluded.role, active = true;
-- Feed secrets point at the fixture feed server.
do $$ declare l text; v_id uuid; begin
  foreach l in array array['v','jv','c'] loop
    select id into v_id from vault.secrets where name = 'arbiter_feed_' || l;
    if v_id is null then perform vault.create_secret('https://127.0.0.1:8443/' || l || '.ics', 'arbiter_feed_' || l, 'local browser tests');
    else perform vault.update_secret(v_id, 'https://127.0.0.1:8443/' || l || '.ics'); end if;
  end loop; end $$;
SQL

# Game film bookmarks are coach-only. A stack started before that migration existed lacks the rule,
# so it is applied here; the file sets the whole read policy and is safe to run again.
"$DOCKER" exec -i "$DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q < "$ROOT/supabase/migrations/20261216000001_film_coach_only.sql"

# A local certificate authority and server certificate for the fixture feed server.
if [ ! -f "$W/cert.pem" ] || ! openssl x509 -checkend 86400 -noout -in "$W/cert.pem" >/dev/null 2>&1; then
  printf 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' > "$W/ext.cnf"
  openssl genrsa -out "$W/ca.key" 2048 2>/dev/null
  openssl req -x509 -new -key "$W/ca.key" -days 60 -subj "/CN=arbiter browser tests local CA" -out "$W/ca.pem" 2>/dev/null
  openssl genrsa -out "$W/key.pem" 2048 2>/dev/null
  openssl req -new -key "$W/key.pem" -subj "/CN=127.0.0.1" -out "$W/leaf.csr" 2>/dev/null
  openssl x509 -req -in "$W/leaf.csr" -CA "$W/ca.pem" -CAkey "$W/ca.key" -CAcreateserial -CAserial "$W/ca.srl" -out "$W/cert.pem" -days 60 -extfile "$W/ext.cnf" 2>/dev/null
fi

# A copy of the page pointed at the local stack. The repo file is never edited.
sed -E -e "s#https://[a-z0-9]+\.supabase\.co#$API_URL#g" -e "s#sb_publishable_[A-Za-z0-9_-]+#$PUBLISHABLE_KEY#g" "$ROOT/index.html" > "$W/site/index.html"

sh "$HERE/gen-feeds.sh" 3
pkill -f "$HERE/feed-server.py" 2>/dev/null || true
pkill -f "http.server $PAGE_PORT --bind 127.0.0.1 --directory $W/site" 2>/dev/null || true
pkill -f "arbiter-sync/index.ts" 2>/dev/null || true
sleep 1
for port in 8443 $PAGE_PORT 8000; do
  if lsof -nP -iTCP:$port -sTCP:LISTEN >/dev/null 2>&1; then echo "Port $port is in use by another process; stop it and run setup.sh again"; exit 1; fi
done
nohup python3 "$HERE/feed-server.py" > "$W/feed-server.log" 2>&1 < /dev/null &
nohup python3 -m http.server $PAGE_PORT --bind 127.0.0.1 --directory "$W/site" > "$W/site.log" 2>&1 < /dev/null &
cd "$ROOT"
DENO_NO_UPDATE_CHECK=1 DENO_CERT="$W/ca.pem" nohup "$DENO" run --allow-net --allow-env --allow-read=supabase/functions/arbiter-sync supabase/functions/arbiter-sync/index.ts > "$W/worker.log" 2>&1 < /dev/null &
cd "$HERE"
sleep 6
echo "feed server: $(curl -s -m 5 --cacert "$W/ca.pem" -o /dev/null -w '%{http_code}' https://127.0.0.1:8443/v.ics)  page: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PAGE_PORT/index.html)  worker: $(sh "$HERE/sync.sh" | cut -c1-60)"
