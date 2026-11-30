const LA = 'America/Los_Angeles';
const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: LA, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

// A feed that cannot be trusted as a whole throws FeedError and fails its level.
// One event that cannot be read throws EventError: it is set aside and the rest
// of the feed is still used.
class FeedError extends Error {}
class EventError extends Error {}
const OTHER_SPORT = 'another Sport';

function fail(message) {
  throw new FeedError(`Invalid Arbiter feed: ${message}`);
}

function failEvent(message) {
  throw new EventError(message);
}

function partsAt(milliseconds) {
  const parts = Object.fromEntries(formatter.formatToParts(new Date(milliseconds))
    .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  return [parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second];
}

function utcMillis(parts) {
  const date = new Date(0);
  date.setUTCFullYear(parts[0], parts[1] - 1, parts[2]);
  date.setUTCHours(parts[3], parts[4], parts[5], 0);
  return date.getTime();
}

function parseDate(property) {
  const { value, params } = property;
  if (params.VALUE && params.VALUE.toUpperCase() !== 'DATE-TIME') failEvent('expected a date-time');
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!match) failEvent('unsupported date-time');
  const parts = match.slice(1, 7).map(Number);
  const [year, month, day, hour, minute, second] = parts;
  const nominal = utcMillis(parts);
  const date = new Date(nominal);
  if (year < 1 || month < 1 || month > 12 || day < 1 ||
      date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second !== 0) {
    failEvent('invalid or sub-minute date-time');
  }
  const zone = params.TZID;
  if (match[7]) {
    if (zone) failEvent('UTC date-time must not specify TZID');
    return nominal;
  }
  if (zone === 'UTC' || zone === 'Etc/UTC') return nominal;
  if (zone !== LA) failEvent('date-time requires a supported time zone');

  // Sample offsets around the local date, then verify every possible instant.
  const offsets = new Set([-2, -1, 0, 1, 2].map(days => {
    const instant = nominal + days * 86400000;
    return utcMillis(partsAt(instant)) - instant;
  }));
  const candidates = [...offsets].map(offset => nominal - offset)
    .filter(instant => partsAt(instant).every((part, i) => part === parts[i]));
  if (candidates.length !== 1) failEvent('ambiguous or nonexistent Los Angeles time');
  return candidates[0];
}

function localDateTime(milliseconds) {
  const [year, month, day, hour, minute] = partsAt(milliseconds);
  const pad = number => String(number).padStart(2, '0');
  return { date: `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}`, time: `${pad(hour)}:${pad(minute)}` };
}

function text(value) {
  return value.replace(/\\(.|$)/g, (_, character) => {
    if (character === 'n' || character === 'N') return '\n';
    if (character === '\\' || character === ',' || character === ';') return character;
    failEvent(character ? 'unsupported text escape' : 'incomplete text escape');
  });
}

function contentLine(line) {
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    if (line[i] === ':' && !quoted) { colon = i; break; }
  }
  if (colon < 0 || quoted) fail('malformed content line');
  const head = line.slice(0, colon);
  const segments = head.match(/(?:[^;"]|"[^"]*")+/g);
  if (!segments || segments.join(';') !== head || !/^[A-Za-z0-9-]+$/.test(segments[0])) {
    fail('malformed property name or parameters');
  }
  const params = {};
  for (const segment of segments.slice(1)) {
    const match = /^([A-Za-z0-9-]+)=("[^"]*"|[^",:;]+)$/.exec(segment);
    if (!match) fail('unsupported property parameter');
    const name = match[1].toUpperCase();
    if (Object.hasOwn(params, name)) fail('duplicate property parameter');
    params[name] = match[2].replace(/^"|"$/g, '');
  }
  return { name: segments[0].toUpperCase(), params, value: line.slice(colon + 1) };
}

function parseEvent(properties, level, uid) {
  const required = name => {
    if (!properties[name] || !properties[name].value.trim()) failEvent(`missing ${name}`);
    return properties[name];
  };
  const title = text(required('SUMMARY').value).trim();
  const status = properties.STATUS ? properties.STATUS.value.toUpperCase() : 'CONFIRMED';
  if (status !== 'CONFIRMED' && status !== 'CANCELLED') failEvent('unsupported event STATUS');
  const matches = [...title.matchAll(/\s+(vs\.?|@|at)\s+/gi)];
  if (matches.length > 1) failEvent('ambiguous summary');
  // Arbiter lists a game before its opponent is set: the summary is the team
  // alone. The event is kept with no opponent, so it goes to review, not the
  // whole level to failure.
  const match = matches[0] ?? { index: title.length, 0: '', 1: 'vs' };
  const opponent = title.slice(match.index + match[0].length).trim();
  if (!title.slice(0, match.index).trim() || (matches.length === 1 && !opponent)) {
    failEvent('missing summary team or opponent');
  }
  let site = /^(?:@|at)$/i.test(match[1]) ? 'away' : 'home';
  const description = properties.DESCRIPTION ? text(properties.DESCRIPTION.value) : '';
  const fields = {};
  for (const line of description.split('\n')) {
    const field = /^\s*(Sport|Level|Team|Site|Subsite)\s*:\s*(.*?)\s*$/i.exec(line);
    if (!field) continue;
    const name = field[1].toLowerCase();
    if (Object.hasOwn(fields, name)) failEvent('duplicate description field');
    fields[name] = field[2];
  }
  // Another sport in the feed (a girls' game, say) is not ours: it is left out, like
  // an event that is not in the feed. Anything else that does not add up is unreadable.
  const sport = (fields.sport || '').replace(/\s+/g, ' ');
  const summaryTeam = title.slice(0, match.index);
  const girls = /\bgirls\b/i.test(sport) || /\bgirls\b/i.test(summaryTeam);
  const ours = /^Boys Basketball\s*-\s*HS$/i.test(sport) ||
    (/^Basketball$/i.test(sport) && /\bboys\b/i.test(summaryTeam) && /\bbasketball\b/i.test(summaryTeam));
  if (ours && girls) failEvent('conflicting summary sport');
  if (!ours) failEvent(girls || (sport && !/basketball/i.test(sport)) ? OTHER_SPORT : 'missing or unsupported Sport');
  const team = (fields.team || '').replace(/\s+/g, ' ');
  if (!/^Cedar Park Christian School$/i.test(team) &&
      !/^Cedar Park Christian School\s*-\s*C\s*-?\s*Team$/i.test(team)) {
    failEvent('missing or unsupported Team');
  }
  if (/^neutral(?:\s+site)?$/i.test(fields.site || '')) {
    if (site === 'away') failEvent('conflicting site indicators');
    site = 'neutral';
  }
  const location = properties.LOCATION ? text(properties.LOCATION.value).trim() : '';
  const venueParts = [fields.site, fields.subsite].filter(Boolean);
  if (venueParts.length === 2 && venueParts[0].toLowerCase() === venueParts[1].toLowerCase()) venueParts.pop();
  const start = parseDate(required('DTSTART'));
  const end = parseDate(required('DTEND'));
  if (end < start) failEvent('end must not precede start');
  const startLocal = localDateTime(start);
  const endLocal = localDateTime(end);
  return {
    uid, level, date: startLocal.date, time: startLocal.time,
    endDate: endLocal.date, endTime: endLocal.time,
    opponent, site, location, venue: venueParts.join(' — '), title,
    cancelled: status === 'CANCELLED',
  };
}

// What can still be shown of an unreadable event: its title, and its day and time
// when the start is usable.
function glimpse(properties) {
  const seen = {};
  try { seen.title = text(properties.SUMMARY.value).trim().slice(0, 120); } catch { seen.title = ''; }
  try { const start = localDateTime(parseDate(properties.DTSTART)); seen.date = start.date; seen.time = start.time; } catch { /* no usable start */ }
  return seen;
}

/**
 * Parse an Arbiter iCalendar feed. Dates and 24-hour times are in Los Angeles;
 * location is the calendar LOCATION and venue joins DESCRIPTION's Site/Subsite.
 * The externally selected level is V, JV, or C. Only Cedar Park Christian boys'
 * basketball events are supported. Confirmed and cancelled events (cancelled is
 * flagged, not dropped) are returned in `events`.
 *
 * One event that cannot be read does not fail the feed. It is returned in
 * `unreadable` ({ uid, level, title, date?, time?, reason }) so a coach can look at
 * it, and it must never be treated as missing from the feed. Events of another
 * sport are counted in `skipped` and otherwise ignored. A feed that cannot be
 * trusted as a whole (broken structure, an event with no UID or a repeated UID)
 * still throws.
 */
export function parseArbiterFeed(input, level) {
  if (typeof input !== 'string') throw new TypeError('Expected iCalendar text');
  if (!['V', 'JV', 'C'].includes(level)) throw new TypeError('Level must be V, JV, or C');
  const unfolded = input.replace(/^\uFEFF/, '').replace(/\r?\n[ \t]/g, '');
  if (/\r(?!\n)/.test(unfolded) || unfolded.includes('\uFFFD') || !unfolded.isWellFormed()) {
    fail('invalid text encoding or line endings');
  }
  const lines = unfolded.split(/\r?\n/);
  while (lines.at(-1) === '') lines.pop();
  const stack = [];
  const events = [], unreadable = [], skipped = [];
  const uids = new Set();
  let current = null;
  let calendars = 0;
  const singleton = new Set(['UID', 'SUMMARY', 'DTSTART', 'DTEND', 'LOCATION', 'DESCRIPTION', 'STATUS']);
  const unsupported = new Set(['RRULE', 'RDATE', 'EXDATE', 'RECURRENCE-ID', 'DURATION']);
  let methodSeen = false;
  for (const line of lines) {
    if (!line) fail('empty content line');
    const property = contentLine(line);
    if (property.name === 'BEGIN') {
      if (Object.keys(property.params).length) fail('invalid BEGIN');
      const component = property.value.toUpperCase();
      if (!/^[A-Z0-9-]+$/.test(component)) fail('invalid component');
      if (!stack.length) {
        if (component !== 'VCALENDAR' || ++calendars !== 1) fail('expected one VCALENDAR');
      } else if (component === 'VCALENDAR' || (component === 'VEVENT' && stack.join('/') !== 'VCALENDAR')) {
        fail('invalid component nesting');
      }
      stack.push(component);
      if (component === 'VEVENT') current = {};
      continue;
    }
    if (property.name === 'END') {
      if (Object.keys(property.params).length || stack.at(-1) !== property.value.toUpperCase()) fail('mismatched END');
      if (stack.at(-1) === 'VEVENT') {
        const { problem, ...properties } = current;
        current = null;
        if (!properties.UID || !properties.UID.value.trim()) fail('missing UID');
        let uid;
        try { uid = text(properties.UID.value).trim(); } catch { fail('unreadable UID'); }
        if (uids.has(uid)) fail('duplicate UID');
        uids.add(uid);
        try {
          if (problem) failEvent(problem);
          events.push(parseEvent(properties, level, uid));
        } catch (err) {
          if (!(err instanceof EventError)) throw err;
          (err.message === OTHER_SPORT ? skipped : unreadable).push({ uid, level, ...glimpse(properties), reason: err.message });
        }
      }
      stack.pop();
      continue;
    }
    if (!stack.length) fail('property outside VCALENDAR');
    if (stack.length === 1 && property.name === 'METHOD') {
      if (methodSeen) fail('duplicate METHOD');
      methodSeen = true;
      if (property.value.toUpperCase() !== 'PUBLISH') fail('unsupported calendar METHOD');
    }
    if (stack.at(-1) === 'VEVENT') {
      if (unsupported.has(property.name)) current.problem ??= `unsupported ${property.name}`;
      if (singleton.has(property.name)) {
        if (Object.hasOwn(current, property.name)) {
          if (property.name === 'UID') fail('duplicate UID property');
          current.problem ??= `duplicate ${property.name}`;
        } else current[property.name] = property;
      }
    }
  }
  if (stack.length || calendars !== 1) fail('incomplete VCALENDAR');
  return { events, unreadable, skipped };
}
