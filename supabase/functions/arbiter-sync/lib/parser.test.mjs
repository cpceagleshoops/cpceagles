import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseArbiterFeed } from './parser.mjs';

// Most tests want a feed in which every event is usable: anything set aside is an error.
const strict = (input, level) => {
  const { events, unreadable, skipped } = parseArbiterFeed(input, level);
  const [first] = [...unreadable, ...skipped];
  if (first) throw new Error(first.reason);
  return events;
};

const identity = 'Sport: Boys Basketball - HS\\nTeam: Cedar Park Christian School';
const event = (overrides = {}) => {
  const props = {
    'SUMMARY;LANGUAGE=en-us': 'Varsity Boys Basketball - HS vs Mountain High',
    DTSTART: '20261124T030000Z',
    DTEND: '20261124T043000Z',
    UID: 'G-example',
    LOCATION: '123 Main St\\, Town',
    DESCRIPTION: `${identity}\\nLevel: Varsity\\nSite: Eagles School\\nSubsite: Main Gym`,
    ...overrides,
  };
  return ['BEGIN:VEVENT', ...Object.entries(props).map(([key, value]) => `${key}:${value}`), 'END:VEVENT'].join('\r\n');
};
const calendar = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR', ''].join('\r\n');

test('parses a synthetic Arbiter event with externally selected level', () => {
  assert.deepEqual(strict(calendar(event()), 'JV'), [{
    uid: 'G-example', level: 'JV', date: '2026-11-23', time: '19:00',
    endDate: '2026-11-23', endTime: '20:30', opponent: 'Mountain High',
    site: 'home', location: '123 Main St, Town', venue: 'Eagles School — Main Gym',
    title: 'Varsity Boys Basketball - HS vs Mountain High', cancelled: false,
  }]);
});

test('unfolds UTF-8 text and decodes RFC text escapes', () => {
  const e = event({
    'SUMMARY;LANGUAGE=en-us': 'C Team @ École\\, North\\; A\\\\B',
    LOCATION: 'Gym\\\\',
    DESCRIPTION: `${identity}\\nSite: Éco\r\n le\\nSubsite: Salle\\; 1`,
  });
  const result = strict(calendar(e), 'C')[0];
  assert.equal(result.title, 'C Team @ École, North; A\\B');
  assert.equal(result.opponent, 'École, North; A\\B');
  assert.equal(result.site, 'away');
  assert.equal(result.location, 'Gym\\');
  assert.equal(result.venue, 'École — Salle; 1');
  const surrogate = event({ 'SUMMARY;LANGUAGE=en-us': 'Team vs Lions \ud83c\r\n \udfc0' });
  assert.equal(strict(calendar(surrogate), 'V')[0].opponent, 'Lions 🏀');
});

test('converts UTC across both Los Angeles daylight saving transitions and dates', () => {
  const spring = event({ DTSTART: '20260308T093000Z', DTEND: '20260308T103000Z' });
  const fall = event({ UID: 'G-fall', DTSTART: '20261101T083000Z', DTEND: '20261101T093000Z' });
  const [a, b] = strict(calendar(spring, fall), 'V');
  assert.deepEqual([a.date, a.time, a.endDate, a.endTime], ['2026-03-08', '01:30', '2026-03-08', '03:30']);
  assert.deepEqual([b.date, b.time, b.endDate, b.endTime], ['2026-11-01', '01:30', '2026-11-01', '01:30']);
  const next = event({ DTSTART: '20260601T063000Z', DTEND: '20260601T073000Z' });
  const c = strict(calendar(next), 'V')[0];
  assert.deepEqual([c.date, c.time, c.endDate, c.endTime], ['2026-05-31', '23:30', '2026-06-01', '00:30']);
});

test('handles unambiguous TZID local times and rejects DST gaps and overlaps', () => {
  const local = (start, end) => event({ DTSTART: undefined, DTEND: undefined,
    'DTSTART;TZID=America/Los_Angeles': start, 'DTEND;TZID=America/Los_Angeles': end })
    .replace('DTSTART:undefined\r\n', '').replace('DTEND:undefined\r\n', '');
  const result = strict(calendar(local('20260701T180000', '20260701T193000')), 'V')[0];
  assert.equal(result.time, '18:00');
  assert.throws(() => strict(calendar(local('20260308T023000', '20260308T040000')), 'V'), /nonexistent/);
  assert.throws(() => strict(calendar(local('20261101T013000', '20261101T030000')), 'V'), /ambiguous/);
});

test('recognizes explicit neutral sites and identical site/subsite', () => {
  const neutral = event({ DESCRIPTION: `${identity}\\nSite: Neutral Site\\nSubsite: Arena` });
  assert.equal(strict(calendar(neutral), 'V')[0].site, 'neutral');
  const same = event({ DESCRIPTION: `${identity}\\nSite: Arena\\nSubsite: Arena` });
  assert.equal(strict(calendar(same), 'V')[0].venue, 'Arena');
  assert.throws(() => strict(calendar(event({
    'SUMMARY;LANGUAGE=en-us': 'Team @ Opponent', DESCRIPTION: `${identity}\\nSite: Neutral`,
  })), 'V'), /conflicting/);
});

test('accepts zero-duration feed entries and an empty calendar', () => {
  const e = event({ DTEND: '20261124T030000Z' });
  assert.equal(strict(calendar(e), 'V').length, 1);
  assert.deepEqual(strict(calendar(), 'V'), []);
});

test('keeps an event whose opponent is not set yet, with an empty opponent', () => {
  const [e] = strict(calendar(event({ 'SUMMARY;LANGUAGE=en-us': 'Junior Varsity Boys Basketball - HS' })), 'C');
  assert.equal(e.opponent, '');
  assert.equal(e.title, 'Junior Varsity Boys Basketball - HS');
  assert.equal(e.date, '2026-11-23');
});

test('rejects invalid, ambiguous, or unsupported events', () => {
  const foreignZone = event({ DTSTART: undefined, 'DTSTART;TZID=Europe/Paris': '20261124T030000' })
    .replace('DTSTART:undefined\r\n', '');
  const invalid = [
    event({ UID: '' }),
    event({ 'SUMMARY;LANGUAGE=en-us': 'Team vs One @ Two' }),
    event({ DTSTART: '20260230T030000Z' }),
    event({ DTSTART: '20261124T030001Z' }),
    event({ DTSTART: '20261124T030000' }),
    event({ DTSTART: '20261124T030000Z', DTEND: '20261124T020000Z' }),
    foreignZone,
    event({ RRULE: 'FREQ=WEEKLY' }),
    event({ LOCATION: 'Bad\\q' }),
    event({ DESCRIPTION: `${identity}\\nSite: One\\nSite: Two` }),
  ];
  for (const e of invalid) assert.throws(() => strict(calendar(e), 'V'));
  assert.throws(() => strict(calendar(event(), event()), 'V'), /duplicate UID/);
  assert.throws(() => strict(calendar(event()).replace('END:VEVENT', 'END:VTODO'), 'V'), /mismatched/);
  assert.throws(() => strict(calendar(event()).replace('END:VCALENDAR', ''), 'V'), /incomplete/);
  assert.throws(() => strict(calendar(event()), 'varsity'), /Level/);
  assert.throws(() => strict(null, 'V'), /text/);
});

test('ignores well-formed nested alarm properties without confusing event fields', () => {
  const e = event().replace('END:VEVENT', 'BEGIN:VALARM\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT');
  assert.equal(strict(calendar(e), 'V')[0].venue, 'Eagles School — Main Gym');
});

test('requires the expected sport and school and supports the C-team metadata variant', () => {
  const cTeam = event({
    'SUMMARY;LANGUAGE=en-us': 'Boys C-Team Basketball @ Mountain High',
    DESCRIPTION: 'Sport: Basketball\\nTeam: Cedar Park Christian School - C Team',
  });
  assert.equal(strict(calendar(cTeam), 'C')[0].site, 'away');
  for (const description of [
    'Sport: Girls Basketball - HS\\nTeam: Cedar Park Christian School',
    'Sport: Boys Soccer - HS\\nTeam: Cedar Park Christian School',
    'Sport: Boys Basketball - HS\\nTeam: Other School',
    'Sport: Boys Basketball - HS\\nTeam: Cedar Park Christian School Academy',
    'Sport: Boys Basketball - HS',
    'Team: Cedar Park Christian School',
    '',
    `${identity}\\nSport: Boys Basketball - HS`,
  ]) {
    assert.throws(() => strict(calendar(event({ DESCRIPTION: description })), 'V'));
  }
  assert.throws(() => strict(calendar(event({
    DESCRIPTION: 'Sport: Basketball\\nTeam: Cedar Park Christian School',
    'SUMMARY;LANGUAGE=en-us': 'Girls Basketball vs Mountain High',
  })), 'V'), /Sport/);
  assert.throws(() => strict(calendar(event({
    'SUMMARY;LANGUAGE=en-us': 'Girls Basketball vs Mountain High',
  })), 'V'), /conflicting/);
});

test('accepts confirmed and status-less events and rejects other event statuses', () => {
  assert.equal(strict(calendar(event({ STATUS: 'CONFIRMED' })), 'V')[0].cancelled, false);
  assert.equal(strict(calendar(event()), 'V')[0].cancelled, false);
  assert.equal(strict(calendar(event()).replace('VERSION:2.0', 'VERSION:2.0\r\nMETHOD:PUBLISH'), 'V').length, 1);
  for (const status of ['TENTATIVE', '', 'unknown']) {
    assert.throws(() => strict(calendar(event({ STATUS: status })), 'V'), /STATUS/);
  }
  for (const method of ['CANCEL', 'REQUEST', '']) {
    assert.throws(() => strict(calendar(event()).replace('VERSION:2.0', `VERSION:2.0\r\nMETHOD:${method}`), 'V'), /METHOD/);
  }
  assert.throws(() => strict(calendar(event({ STATUS: 'CONFIRMED' }))
    .replace('STATUS:CONFIRMED', 'STATUS:CONFIRMED\r\nSTATUS:CANCELLED'), 'V'), /duplicate STATUS/);
  assert.throws(() => strict(calendar(event()).replace('VERSION:2.0',
    'VERSION:2.0\r\nMETHOD:PUBLISH\r\nMETHOD:CANCEL'), 'V'), /METHOD/);
});

test('flags cancelled events in a feed without rejecting confirmed events', () => {
  const cancelled = event({ UID: 'G-cancelled', STATUS: 'CANCELLED' });
  const [confirmed, flagged] = strict(calendar(event({ STATUS: 'CONFIRMED' }), cancelled), 'V');
  assert.equal(confirmed.cancelled, false);
  assert.equal(flagged.uid, 'G-cancelled');
  assert.equal(flagged.cancelled, true);
  assert.equal(strict(calendar(event({ STATUS: 'cancelled' })), 'V')[0].cancelled, true);
});

test('still validates cancelled events and rejects duplicate cancelled statuses', () => {
  assert.throws(() => strict(calendar(event({ STATUS: 'CANCELLED', DTSTART: '20261124T030001Z' })), 'V'),
    /sub-minute/);
  assert.throws(() => strict(calendar(event({
    STATUS: 'CANCELLED', DESCRIPTION: 'Sport: Boys Soccer - HS\\nTeam: Cedar Park Christian School',
  })), 'V'), /Sport/);
  assert.throws(() => strict(calendar(event({ STATUS: 'CANCELLED' }))
    .replace('STATUS:CANCELLED', 'STATUS:CANCELLED\r\nSTATUS:CANCELLED'), 'V'), /duplicate STATUS/);
});

// The three feeds exactly as Arbiter served them (see fixtures/README.md).
const live = level => readFileSync(new URL(`./fixtures/arbiter-2026-11-30-${level.toLowerCase()}.ics`, import.meta.url), 'utf8');

test('parses the real Arbiter feeds', () => {
  const feeds = Object.fromEntries(['V', 'JV', 'C'].map(level => [level, strict(live(level), level)]));
  assert.deepEqual(Object.fromEntries(Object.entries(feeds).map(([level, events]) => [level, events.length])), { V: 21, JV: 20, C: 17 });
  const all = Object.values(feeds).flat();
  assert.equal(new Set(all.map(e => e.uid)).size, all.length, 'no game appears in two feeds');
  for (const e of all) {
    assert.match(e.uid, /^G-\d+$/);
    assert.match(e.date, /^202[67]-(11|12|01|02)-\d\d$/);
    assert.match(e.time, /^([01]\d|2[0-3]):[0-5]\d$/);
    assert.equal(e.endDate, e.date, 'games end the day they start, in Los Angeles time');
    assert.ok(e.endTime >= e.time);
    assert.ok(e.opponent.length > 1, `opponent read from "${e.title}"`);
    assert.ok(e.site === 'home' || e.site === 'away');
    assert.ok(e.location.length > 5 && e.venue.length > 1);
    assert.equal(e.cancelled, false);
  }
  // Arbiter sends one varsity game with no length (end equals start); it is kept as it is.
  assert.deepEqual(feeds.V.filter(e => e.endTime === e.time).map(e => e.uid), ['G-101886110']);
  assert.deepEqual([feeds.V.filter(e => e.site === 'home').length, feeds.V.filter(e => e.site === 'away').length], [11, 10]);
});

test('real feeds: the level comes from the feed, not from Arbiter\'s label', () => {
  const label = e => e.title.split(' Boys Basketball')[0];
  const count = events => events.reduce((n, e) => ({ ...n, [label(e)]: (n[label(e)] ?? 0) + 1 }), {});
  // Arbiter files a Freshman game in the JV feed and Junior Varsity games in the C-Team feed.
  assert.deepEqual(count(strict(live('JV'), 'JV')), { 'Junior Varsity': 19, Freshman: 1 });
  assert.deepEqual(count(strict(live('C'), 'C')), { Freshman: 12, 'Junior Varsity': 4, 'C - Team': 1 });
  assert.ok(strict(live('C'), 'C').every(e => e.level === 'C'));
});

test('one unreadable event is set aside and the rest of the feed is used', () => {
  const good = event({ UID: 'G-good' });
  const cases = {
    tentative: event({ UID: 'G-bad', STATUS: 'TENTATIVE' }),
    team: event({ UID: 'G-bad', DESCRIPTION: 'Sport: Boys Basketball - HS\\nTeam: Cedar Park Christian School - JV Gold' }),
    summary: event({ UID: 'G-bad', 'SUMMARY;LANGUAGE=en-us': 'Team vs One @ Two' }),
    date: event({ UID: 'G-bad', DTSTART: '20260230T030000Z' }),
    recurring: event({ UID: 'G-bad', RRULE: 'FREQ=WEEKLY' }),
    twoStatuses: event({ UID: 'G-bad', STATUS: 'CONFIRMED' }).replace('STATUS:CONFIRMED', 'STATUS:CONFIRMED\r\nSTATUS:CANCELLED'),
  };
  for (const [name, bad] of Object.entries(cases)) {
    const { events, unreadable, skipped } = parseArbiterFeed(calendar(bad, good), 'V');
    assert.deepEqual([events.map(e => e.uid), unreadable.map(e => e.uid), skipped], [['G-good'], ['G-bad'], []], name);
    assert.equal(unreadable[0].level, 'V');
    assert.ok(unreadable[0].reason.length > 3);
  }
  const seen = parseArbiterFeed(calendar(cases.tentative), 'V').unreadable[0];
  assert.deepEqual([seen.title, seen.date, seen.time], ['Varsity Boys Basketball - HS vs Mountain High', '2026-11-23', '19:00']);
  assert.equal(parseArbiterFeed(calendar(cases.date), 'V').unreadable[0].date, undefined);
});

test('an event of another sport is left out, not reviewed', () => {
  const good = event({ UID: 'G-good' });
  for (const other of [
    event({ UID: 'G-other', 'SUMMARY;LANGUAGE=en-us': 'Varsity Girls Basketball - HS vs Mountain High', DESCRIPTION: 'Sport: Girls Basketball - HS\\nTeam: Cedar Park Christian School' }),
    event({ UID: 'G-other', DESCRIPTION: 'Sport: Boys Soccer - HS\\nTeam: Cedar Park Christian School' }),
    event({ UID: 'G-other', 'SUMMARY;LANGUAGE=en-us': 'Girls Basketball vs Mountain High', DESCRIPTION: 'Sport: Basketball\\nTeam: Cedar Park Christian School' }),
  ]) {
    const { events, unreadable, skipped } = parseArbiterFeed(calendar(good, other), 'V');
    assert.deepEqual([events.map(e => e.uid), unreadable, skipped.map(e => e.uid)], [['G-good'], [], ['G-other']]);
  }
  // A boys' basketball sport line with a girls' summary contradicts itself: that one is for a coach to look at.
  const mixed = parseArbiterFeed(calendar(event({ 'SUMMARY;LANGUAGE=en-us': 'Girls Basketball vs Mountain High' })), 'V');
  assert.deepEqual([mixed.unreadable.length, mixed.skipped.length], [1, 0]);
});

test('a feed that cannot be trusted as a whole still fails', () => {
  assert.throws(() => parseArbiterFeed(calendar(event({ UID: '' }), event({ UID: 'G-good' })), 'V'), /missing UID/);
  assert.throws(() => parseArbiterFeed(calendar(event(), event()), 'V'), /duplicate UID/);
  assert.throws(() => parseArbiterFeed(calendar(event()).replace('UID:G-example', 'UID:G-example\r\nUID:G-two'), 'V'), /duplicate UID property/);
  assert.throws(() => parseArbiterFeed(calendar(event()).replace('END:VCALENDAR', ''), 'V'), /incomplete/);
  assert.throws(() => parseArbiterFeed(calendar(event()).replace('DTEND:', 'DTEND'), 'V'), /malformed/);
});

test('real feeds: one odd game is set aside and every other game still syncs', () => {
  const tentative = parseArbiterFeed(live('V').replace('CLASS:PUBLIC', 'CLASS:PUBLIC\r\nSTATUS:TENTATIVE'), 'V');
  assert.deepEqual([tentative.events.length, tentative.unreadable.length, tentative.skipped.length], [20, 1, 0]);
  assert.equal(tentative.unreadable[0].reason, 'unsupported event STATUS');
  const girls = parseArbiterFeed(live('V').replace('Varsity Boys Basketball - HS', 'Varsity Girls Basketball - HS'), 'V');
  assert.deepEqual([girls.events.length, girls.unreadable.length, girls.skipped.length], [20, 1, 0]);
  const girlsSport = parseArbiterFeed(live('V').replace('Varsity Boys Basketball - HS', 'Varsity Girls Basketball - HS')
    .replace('Sport: Boys Basketball - HS', 'Sport: Girls Basketball - HS'), 'V');
  assert.deepEqual([girlsSport.events.length, girlsSport.unreadable.length, girlsSport.skipped.length], [20, 0, 1]);
});
