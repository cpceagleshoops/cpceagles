#!/bin/sh
# Writes the three fixture calendar feeds. usage: gen-feeds.sh <stage>
#   1 = first run, 3 = new games added, 5 = C-2 and G-1 removed
set -e
STAGE=$1
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$HERE/.work/feeds"; cd "$HERE/.work/feeds"; rm -f *.ics
ev(){ printf 'BEGIN:VEVENT\nUID:%s\nSUMMARY:%s\nDTSTART:%s\nDTEND:%s\nDESCRIPTION:Sport: Boys Basketball - HS\\nTeam: %s\\nLevel: %s\nEND:VEVENT\n' "$1" "$2" "$3" "$4" "$5" "$6"; }
VT='Cedar Park Christian School'; CT='Cedar Park Christian School - C Team'
{ echo BEGIN:VCALENDAR; echo VERSION:2.0; echo METHOD:PUBLISH
  [ "$STAGE" -lt 5 ] && ev G-1 'Varsity Boys Basketball - HS vs Blaine' 20261204T030000Z 20261204T050000Z "$VT" Varsity
  ev G-2 'Varsity Boys Basketball - HS vs Eastlake' 20261211T020000Z 20261211T040000Z "$VT" Varsity
  [ "$STAGE" -ge 3 ] && ev G-3 'Varsity Boys Basketball - HS vs Meridian' 20261216T030000Z 20261216T050000Z "$VT" Varsity
  echo END:VCALENDAR; } > v.ics
{ echo BEGIN:VCALENDAR; echo VERSION:2.0; echo METHOD:PUBLISH
  ev E-1 'JV Boys Basketball - HS vs Lions' 20261206T023000Z 20261206T040000Z "$VT" JV
  ev E-2 'JV Boys Basketball - HS vs Tigers' 20261213T023000Z 20261213T040000Z "$VT" JV
  [ "$STAGE" -ge 3 ] && ev E-3 'JV Boys Basketball - HS vs Bears' 20261217T023000Z 20261217T040000Z "$VT" JV
  echo END:VCALENDAR; } > jv.ics
{ echo BEGIN:VCALENDAR; echo VERSION:2.0; echo METHOD:PUBLISH
  ev C-1 'C Team Boys Basketball - HS vs Lions' 20261206T000000Z 20261206T013000Z "$CT" C
  [ "$STAGE" -ge 3 ] && [ "$STAGE" -lt 5 ] && ev C-2 'C Team Boys Basketball - HS vs Hawks' 20261218T000000Z 20261218T013000Z "$CT" C
  echo END:VCALENDAR; } > c.ics
true
