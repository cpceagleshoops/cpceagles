# Browser tests

Browser tests of the Arbiter calendar sync (the review panel and dialog, edit warnings, badges, saving,
permissions and the admin switch) and of Game Film. They drive a headless Chromium against a **local** Supabase stack and
fixture calendar feeds. They never touch production and never use the real feed links.

The tests **delete every row** in `docs` and the sync tables of the local database, and point the local
feed secrets at the fixture feeds. Do not run them against a database you want to keep.

## Needs

Docker, the Supabase CLI, Deno, Node 20+, python3, openssl and curl.

## Run

```sh
supabase start                      # in the repo root; applies supabase/migrations
cd supabase/tests/browser
npm install && npx playwright install chromium
./setup.sh                          # test accounts, certificates, local page copy, feed server, worker
./run.sh                            # or one suite: node dialog.mjs
```

`setup.sh` builds a copy of `index.html` pointed at the local stack and serves it on port 8090; the repo
file is never edited. Run it again after changing `index.html`. It also starts the fixture feed server
(8443) and the sync worker (8000). Tool locations can be overridden with `SUPABASE_CLI`, `DOCKER`, `DENO`
and `DB_CONTAINER`, and the page's port with `PAGE_PORT` when 8090 is taken. It also applies the Game Film read
rule (`20261216000001_film_coach_only.sql`) to the local database, for a stack started before that migration existed.

## Dates

The suites depend on which games are past and which are still to come. Fixture dates are written as of late November 2026,
when the suites were made, and `dates.mjs` moves them all along with today, so the gaps between them never change.

## Suites

| File | Covers | Checks |
|---|---|---|
| `flows.mjs` | Edit warning, Kept and its reopening, varsity date moves and the box-score guard, permissions, saves and undo, cancelled games, player view, games Arbiter drops, admin switch | 40 |
| `dialog.mjs` | The review dialog: add on an open day, drop and return, a moved game and the two-week window, update or keep on the same day, linked games that differ, a different opponent name to confirm, a game Arbiter dropped | 26 |
| `merge.mjs` | Quick saves to one item, the varsity row with its badge, every menu page, the Home banner | 6 |
| `nodb.mjs` | The page when the sync tables and functions do not exist yet (simulated) | 9 |
| `review.mjs` | A sheet opened before someone else's change cannot overwrite it and reopens refreshed; cancelled games in Next game, the final-score check and the calendar export; one unreadable Arbiter event and a game of another sport; varsity games against an opponent the schedule does not have; the worker's own secret | 30 |
| `film.mjs` | Game Film: menu entries, the game list and its level filter, the review screen, film links, opening the film at a bookmark, a bookmark arriving from the add-on, validation, editing, tags, delete and Undo, the number on each row, ordering by keyboard and mouse, bookmarks in the same second, presentation and its tag filter, entry points, deletes that take bookmarks along, the change log; players get none of it on the page or from the database; scouting clips still reorder | 151 |
| `film-sync.mjs` | Game Film and the browser add-on, with a stand-in for the add-on: who is answered (coach and admin only), other senders, bad and oversized messages, tags, the film time of a stroke, exact film times, linking a film to a game, edits, deletes and Undo in both directions, failed and repeated saves, a reload that a save overtakes, two computers at once, sign out | 104 |

Each suite except `film-sync.mjs`, which adds and removes only its own `fsync-` rows, resets the database to the fixture baseline (`reset.sh`) before it starts and exits non-zero
on a failure. Everything the scripts generate goes in `.work/`, which is not committed.

The database suites (`../arbiter_sync.test.sql`, `../film.test.sql`) and the Node tests
(`../../functions/arbiter-sync/lib/*.test.mjs`) are separate and need none of this.
