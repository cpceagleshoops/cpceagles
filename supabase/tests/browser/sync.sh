#!/bin/sh
# Runs the sync worker once and prints its JSON answer.
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/.work/env.sh"
curl -s -m 90 -X POST -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" http://127.0.0.1:8000/; echo
