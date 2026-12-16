#!/bin/sh
# Runs every browser suite. Each suite but film-sync resets the local database to the fixture baseline first.
HERE=$(cd "$(dirname "$0")" && pwd); cd "$HERE"
for t in flows dialog merge nodb review film film-sync; do echo "== $t"; node $t.mjs | grep -E "^(FAIL|[0-9]+/[0-9]+ passed)"; done
