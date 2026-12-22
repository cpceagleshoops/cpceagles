#!/bin/sh
# Writes the three fixture calendar feeds. usage: gen-feeds.sh <stage>
#   1 = first run, 3 = new games added, 5 = C-2 and G-1 removed
set -e
command -v node >/dev/null || { echo "node is not on the PATH"; exit 1; }
STAGE=$1
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$HERE/.work/feeds"; cd "$HERE/.work/feeds"; rm -f *.ics
# Times are Los Angeles times written as of late November 2026; dates.mjs moves them along with today and writes UTC.
dates(){ node "$HERE/dates.mjs"; }
ev(){ printf 'BEGIN:VEVENT\nUID:%s\nSUMMARY:%s\nDTSTART:%s\nDTEND:%s\nDESCRIPTION:Sport: Boys Basketball - HS\\nTeam: %s\\nLevel: %s\nEND:VEVENT\n' "$1" "$2" "$3" "$4" "$5" "$6"; }
VT='Cedar Park Christian School'; CT='Cedar Park Christian School - C Team'
{ echo BEGIN:VCALENDAR; echo VERSION:2.0; echo METHOD:PUBLISH
  [ "$STAGE" -lt 5 ] && ev G-1 'Varsity Boys Basketball - HS vs Blaine' @2026-12-03T19:00@ @2026-12-03T21:00@ "$VT" Varsity
  ev G-2 'Varsity Boys Basketball - HS vs Eastlake' @2026-12-10T18:00@ @2026-12-10T20:00@ "$VT" Varsity
  [ "$STAGE" -ge 3 ] && ev G-3 'Varsity Boys Basketball - HS vs Meridian' @2026-12-15T19:00@ @2026-12-15T21:00@ "$VT" Varsity
  echo END:VCALENDAR; } | dates > v.ics
{ echo BEGIN:VCALENDAR; echo VERSION:2.0; echo METHOD:PUBLISH
  ev E-1 'JV Boys Basketball - HS vs Lions' @2026-12-05T18:30@ @2026-12-05T20:00@ "$VT" JV
  ev E-2 'JV Boys Basketball - HS vs Tigers' @2026-12-12T18:30@ @2026-12-12T20:00@ "$VT" JV
  [ "$STAGE" -ge 3 ] && ev E-3 'JV Boys Basketball - HS vs Bears' @2026-12-16T18:30@ @2026-12-16T20:00@ "$VT" JV
  echo END:VCALENDAR; } | dates > jv.ics
{ echo BEGIN:VCALENDAR; echo VERSION:2.0; echo METHOD:PUBLISH
  ev C-1 'C Team Boys Basketball - HS vs Lions' @2026-12-05T16:00@ @2026-12-05T17:30@ "$CT" C
  [ "$STAGE" -ge 3 ] && [ "$STAGE" -lt 5 ] && ev C-2 'C Team Boys Basketball - HS vs Hawks' @2026-12-17T16:00@ @2026-12-17T17:30@ "$CT" C
  echo END:VCALENDAR; } | dates > c.ics
true
