// Fixture dates. The suites were written on 29 November 2026 and depend on what is past and what is still to come, so every
// fixture date is written as it was then and moved by the days gone by since: '2026-12-03' is always four days from now.
// As a filter (node dates.mjs < in > out) it does the same for the shell scripts: @2026-12-03@ becomes the moved date and
// @2026-12-03T19:00@, a Los Angeles time, becomes the UTC stamp a calendar feed holds.
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const LA = { timeZone: 'America/Los_Angeles' }, DAY = 864e5;
const today = new Intl.DateTimeFormat('en-CA', LA).format(new Date());
const shift = Date.parse(today) - Date.parse('2026-11-29');
export const day = ymd => new Date(Date.parse(ymd) + shift).toISOString().slice(0, 10);
export const utc = (ymd, time) => {
  const want = Date.parse(`${day(ymd)}T${time}Z`), f = new Intl.DateTimeFormat('sv-SE', { ...LA, dateStyle: 'short', timeStyle: 'short' });
  for (const h of [7, 8]) { const t = want + h * 36e5; if (Date.parse(f.format(t).replace(' ', 'T') + 'Z') === want) return new Date(t).toISOString().replace(/[-:]|\.\d+/g, ''); }
  throw new Error('no such time: ' + ymd + ' ' + time);
};
const text = opts => ymd => new Date(Date.parse(day(ymd)) + DAY / 2).toLocaleDateString('en-US', { ...opts, timeZone: 'UTC' });
export const longDay = text({ weekday: 'long', month: 'long', day: 'numeric' }); // "Thursday, December 3"
export const monthDay = text({ month: 'long', day: 'numeric' });                 // "December 3"
export const shortDay = text({ month: 'short', day: 'numeric' });                // "Dec 3"

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(readFileSync(0, 'utf8').replace(/@(\d{4}-\d\d-\d\d)(?:T(\d\d:\d\d))?@/g, (_, d, t) => t ? utc(d, t) : day(d)));
}
