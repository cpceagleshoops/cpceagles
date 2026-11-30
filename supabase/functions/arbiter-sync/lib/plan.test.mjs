import { test } from 'node:test';
import assert from 'node:assert/strict';
import { opponentFromTitle, eventLevel, localCandidate, managedFields } from './mapping.mjs';
import { planRun } from './plan.mjs';

const feed = (level, uid, overrides = {}) => ({
  uid, level, date: '2026-12-03', time: '19:00', endDate: '2026-12-03', endTime: '21:00',
  opponent: 'Blaine', site: 'home', location: '', venue: '', title: '', cancelled: false, ...overrides,
});

test('derives opponents from titles the way the schedule displays them', () => {
  assert.equal(opponentFromTitle('CPC @ Blaine'), 'Blaine');
  assert.equal(opponentFromTitle('Blaine @ Cedar Park'), 'Blaine');
  assert.equal(opponentFromTitle('JV: vs Eastlake'), 'Eastlake');
  assert.equal(opponentFromTitle('C-Team: CPC @ Lions'), 'Lions');
  assert.equal(opponentFromTitle('@ Blaine'), 'Blaine');
  assert.equal(opponentFromTitle('@Blaine'), 'Blaine');
  assert.equal(opponentFromTitle('at Blaine'), 'Blaine');
  assert.equal(opponentFromTitle('JV vs Eastlake'), 'Eastlake');
  assert.equal(opponentFromTitle('C-Team @ Lions'), 'Lions');
  assert.equal(opponentFromTitle('Cascade @ CPC'), 'Cascade');
  assert.equal(opponentFromTitle('Blaine @ Eastlake'), '');
  assert.equal(opponentFromTitle('Jamboree: CPC vs Blaine'), '');
});

test('accepts a single JV or C level only', () => {
  assert.equal(eventLevel(['JV']), 'JV');
  assert.equal(eventLevel(['C']), 'C');
  assert.equal(eventLevel(['JV', 'C']), null);
  assert.equal(eventLevel(['V']), null);
  assert.equal(eventLevel(undefined), null);
});

test('limits first-run candidates to visible, unambiguous game documents', () => {
  const game = { date: '2026-12-03', time: '7:00 PM', opps: 'mh' };
  assert.deepEqual(localCandidate('games', 'g1', game, 'Blaine'), {
    collection: 'games', id: 'g1', level: 'V', date: '2026-12-03', time: '7:00 PM',
    opponent: 'Blaine', cancelled: false,
  });
  assert.equal(localCandidate('games', 'g2', { ...game, deleted: true }, 'Blaine'), null);
  const event = { kind: 'game', who: 'all', date: '2026-12-03', start: '19:00', end: '21:00', teams: ['JV'] };
  assert.equal(localCandidate('events', 'e1', { ...event, who: 'coaches' }, 'Blaine'), null);
  assert.equal(localCandidate('events', 'e2', { ...event, kind: 'practice' }, 'Blaine'), null);
  assert.equal(localCandidate('events', 'e3', { ...event, teams: ['JV', 'C'] }, 'Blaine'), null);
  assert.equal(localCandidate('events', 'e4', { ...event, start: 'TBA' }, 'Blaine')?.time, 'TBA');
  assert.equal(localCandidate('events', 'e5', { ...event, cancelled: 'no' }, 'Blaine'), null);
});

test('managed fields treat a missing cancelled flag as not cancelled', () => {
  assert.deepEqual(managedFields('games', { date: '2026-12-03', time: '19:00' }),
    { date: '2026-12-03', time: '19:00', cancelled: false });
  assert.equal(managedFields('games', { date: '2026-12-03' }), null);
  assert.equal(managedFields('events', { date: '2026-12-03', start: '19:00', end: '21:00', deleted: true }), null);
});

test('sends a linked game or event to the database merge only when the feed changed', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-1', { cancelled: true }), feed('JV', 'E-1', { time: '19:30' })],
    links: [
      { level: 'V', uid: 'G-1', collection: 'games', id: 'g1', revision: 4,
        local: { date: '2026-12-03', time: '19:00', cancelled: false },
        sourceSnapshot: { date: '2026-12-03', time: '19:00', cancelled: false } },
      { level: 'JV', uid: 'E-1', collection: 'events', id: 'e1', revision: 0,
        local: { date: '2026-12-03', start: '20:00', end: '21:00', cancelled: false },
        sourceSnapshot: { date: '2026-12-03', start: '19:00', end: '21:00', cancelled: false } },
    ],
    localDocuments: [],
    opponents: [],
    occupied: [],
    completedLevels: ['V', 'JV'],
  });
  assert.deepEqual(plan.updates, [
    { level: 'V', uid: 'G-1', revision: 4, sourceSnapshot: { date: '2026-12-03', time: '19:00', cancelled: true } },
    { level: 'JV', uid: 'E-1', revision: 0, sourceSnapshot: { date: '2026-12-03', start: '19:30', end: '21:00', cancelled: false } },
  ]);
  assert.deepEqual(plan.creates, []);
  assert.deepEqual(plan.review, []);
});

test('skips a linked game whose feed entry is unchanged, even when the coach edited it', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-1')],
    links: [{ level: 'V', uid: 'G-1', collection: 'games', id: 'g1', revision: 4,
      local: { date: '2026-12-03', time: '8:00 PM', cancelled: false },
      sourceSnapshot: { date: '2026-12-03', time: '19:00', cancelled: false } }],
    localDocuments: [], opponents: [], occupied: [], completedLevels: ['V'],
  });
  assert.deepEqual(plan.updates, []);
  assert.deepEqual(plan.review, []);
});

test('reports a linked event whose feed entry disappeared without touching it', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-2')],
    links: [{ level: 'JV', uid: 'E-9', collection: 'events', id: 'e9', revision: 1,
      local: { date: '2026-12-03', start: '19:00', end: '21:00', cancelled: false },
      sourceSnapshot: { date: '2026-12-03', start: '19:00', end: '21:00', cancelled: false } }],
    localDocuments: [],
    opponents: [],
    occupied: [],
    completedLevels: ['V', 'JV'],
  });
  assert.deepEqual(plan.missing, [{ level: 'JV', uid: 'E-9', collection: 'events', id: 'e9', reason: 'missing-from-feed' }]);
  assert.deepEqual(plan.updates, []);
});

test('does not report a past game that is missing from the feed', () => {
  const link = date => ({ level: 'JV', uid: 'E-9', collection: 'events', id: 'e9', revision: 1,
    local: { date, start: '19:00', end: '21:00', cancelled: false },
    sourceSnapshot: { date, start: '19:00', end: '21:00', cancelled: false } });
  const plan = date => planRun({
    feedEvents: [], links: [link(date)], localDocuments: [], opponents: [], occupied: [],
    completedLevels: ['JV'], today: '2026-12-03',
  });
  assert.equal(plan('2026-12-02').missing.length, 0);
  assert.equal(plan('2026-12-03').missing.length, 1);
});

test('a deleted linked game is not brought back, reviewed or reported', () => {
  const plan = planRun({
    feedEvents: [feed('JV', 'E-2', { opponent: 'Lions' })],
    links: [{ level: 'JV', uid: 'E-2', collection: 'events', id: 'e2', revision: 0, gone: true,
      local: null, sourceSnapshot: { date: '2026-12-03', start: '19:00', end: '21:00', cancelled: false } }],
    localDocuments: [], opponents: [], occupied: [], completedLevels: ['JV'],
  });
  assert.deepEqual(plan, { updates: [], creates: [], adds: [], missing: [], review: [], duplicates: [] });
});

test('a surviving copy takes over the link of a deleted game', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-2')],
    links: [{ level: 'V', uid: 'G-2', collection: 'games', id: 'g2', revision: 0, gone: true,
      local: null, sourceSnapshot: { date: '2026-12-03', time: '19:00', cancelled: false } }],
    localDocuments: [{ collection: 'games', id: 'g3', level: 'V', date: '2026-12-03', time: '7:00 PM', opponent: 'Blaine', cancelled: false }],
    opponents: [], occupied: [{ level: 'V', date: '2026-12-03' }], completedLevels: ['V'],
  });
  assert.deepEqual(plan.creates.map(c => [c.uid, c.id]), [['G-2', 'g3']]);
  assert.deepEqual(plan.review, []);
});

test('the first run adds nothing: every unmatched feed event goes to review', () => {
  const plan = planRun({
    feedEvents: [feed('JV', 'E-8', { opponent: 'Lions' }), feed('V', 'G-8', { opponent: 'Lions' })],
    links: [], localDocuments: [], opponents: [], occupied: [], completedLevels: ['V', 'JV'], firstRun: true,
  });
  assert.deepEqual(plan.adds, []);
  assert.deepEqual(plan.review.map(item => [item.uid, item.reason]), [['E-8', 'no-exact-match'], ['G-8', 'no-exact-match']]);
});

test('an item already in review stays there; only an item new to the feed is added', () => {
  const plan = planRun({
    feedEvents: [feed('JV', 'E-8', { opponent: 'Lions' }), feed('JV', 'E-9', { opponent: 'Hawks', date: '2026-12-10' })],
    links: [], localDocuments: [], opponents: [], occupied: [], completedLevels: ['JV'],
    held: [{ level: 'JV', uid: 'E-8' }],
  });
  assert.deepEqual(plan.adds.map(add => add.uid), ['E-9']);
  assert.deepEqual(plan.review, [{ level: 'JV', uid: 'E-8', reason: 'no-exact-match' }]);
});

test('leaves links of a failed level alone instead of reporting them missing', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-3')],
    links: [{ level: 'C', uid: 'E-7', collection: 'events', id: 'e7', revision: 0,
      local: { date: '2026-12-03', start: '19:00', end: '21:00', cancelled: false },
      sourceSnapshot: { date: '2026-12-03', start: '19:00', end: '21:00', cancelled: false } }],
    localDocuments: [],
    opponents: [],
    occupied: [],
    completedLevels: ['V'],
  });
  assert.deepEqual(plan.missing, []);
  assert.deepEqual(plan.updates, []);
});

test('reviews links with invalid documents and never first-run matches their feed events', () => {
  const plan = planRun({
    feedEvents: [feed('JV', 'E-2', { opponent: 'Blaine' })],
    links: [{ level: 'JV', uid: 'E-2', collection: 'events', id: 'e2', revision: 0,
      local: null, sourceSnapshot: { date: '2026-12-03', start: '19:00', end: '21:00', cancelled: false } }],
    localDocuments: [{ collection: 'events', id: 'e3', level: 'JV', date: '2026-12-03', time: '19:00',
      opponent: 'Blaine', end: '21:00', cancelled: false }],
    opponents: [],
    occupied: [],
    completedLevels: ['JV'],
  });
  assert.deepEqual(plan.review, [{ level: 'JV', uid: 'E-2', reason: 'linked-document-invalid' }]);
  assert.deepEqual(plan.creates, []);
});

test('first-run links exact game and event matches, including a cancellation', () => {
  const plan = planRun({
    feedEvents: [
      feed('V', 'G-4', { cancelled: true }),
      feed('C', 'E-4', { opponent: 'Lions', time: '18:00', endTime: '19:30' }),
    ],
    links: [],
    localDocuments: [
      { collection: 'games', id: 'g4', level: 'V', date: '2026-12-03', time: '7:00 PM', opponent: 'Blaine', cancelled: false },
      { collection: 'events', id: 'e4', level: 'C', date: '2026-12-03', time: '6:00 PM', opponent: 'Lions', end: '19:30', cancelled: false },
    ],
    opponents: [],
    occupied: [],
    completedLevels: ['V', 'C'],
  });
  assert.deepEqual(plan.creates.map(c => [c.collection, c.id, c.changes, c.sourceSnapshot]), [
    ['games', 'g4', { cancelled: true }, { date: '2026-12-03', time: '19:00', cancelled: true }],
    ['events', 'e4', {}, { date: '2026-12-03', start: '18:00', end: '19:30', cancelled: false }],
  ]);
  assert.deepEqual(plan.review, []);
});

test('reviews a first-run match whose end time differs instead of linking it', () => {
  const plan = planRun({
    feedEvents: [feed('JV', 'E-5', { opponent: 'Lions', endTime: '21:30' })],
    links: [],
    localDocuments: [{ collection: 'events', id: 'e5', level: 'JV', date: '2026-12-03', time: '19:00',
      opponent: 'Lions', end: '21:00', cancelled: false }],
    opponents: [],
    occupied: [],
    completedLevels: ['JV'],
  });
  assert.deepEqual(plan.creates, []);
  assert.deepEqual(plan.review, [{ level: 'JV', uid: 'E-5', reason: 'field-differs' }]);
});

test('reviews feed events with no exact match and never offers already linked documents', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-6', { opponent: 'Eastlake' }), feed('V', 'G-7', { opponent: 'Blaine' })],
    links: [{ level: 'V', uid: 'G-7', collection: 'games', id: 'g7', revision: 0,
      local: { date: '2026-12-03', time: '19:00', cancelled: false },
      sourceSnapshot: { date: '2026-12-03', time: '19:00', cancelled: false } }],
    localDocuments: [
      { collection: 'games', id: 'g7', level: 'V', date: '2026-12-03', time: '7:00 PM', opponent: 'Blaine', cancelled: false },
    ],
    opponents: [],
    occupied: [{ level: 'V', date: '2026-12-03' }],
    completedLevels: ['V'],
  });
  assert.deepEqual(plan.creates, []);
  assert.deepEqual(plan.review, [{ level: 'V', uid: 'G-6', reason: 'no-exact-match' }]);
});

test('adds an unmatched JV or C feed event when no local document occupies its day', () => {
  const plan = planRun({
    feedEvents: [feed('JV', 'E-8', { opponent: 'Lions', title: 'JV: CPC @ Lions', time: '18:00', endTime: '19:30' })],
    links: [],
    localDocuments: [],
    opponents: [],
    occupied: [],
    completedLevels: ['JV'],
  });
  assert.deepEqual(plan.adds, [{
    level: 'JV', uid: 'E-8', title: 'vs Lions', opponent: 'Lions', site: 'home',
    sourceSnapshot: { date: '2026-12-03', start: '18:00', end: '19:30', cancelled: false },
  }]);
  assert.deepEqual(plan.review, []);
});

test('titles an added JV or C game the way the app writes them, and reviews an unusable name', () => {
  const plan = overrides => planRun({
    feedEvents: [feed('C', 'E-8', { title: 'Boys C-Team Basketball @ Mountain  High', ...overrides })],
    links: [], localDocuments: [], opponents: [], occupied: [], completedLevels: ['C'],
  });
  const away = plan({ opponent: 'Mountain  High', site: 'away' }).adds[0];
  assert.equal(away.title, '@ Mountain High');
  assert.equal(opponentFromTitle(away.title), 'Mountain High');
  assert.equal(plan({ opponent: 'Mountain High', site: 'neutral' }).adds[0].title, 'vs Mountain High');
  const long = plan({ opponent: 'x'.repeat(61) });
  assert.deepEqual(long.adds, []);
  assert.deepEqual(long.review, [{ level: 'C', uid: 'E-8', reason: 'no-exact-match' }]);
});

test('reviews an unmatched event when any document of its level occupies the day', () => {
  const plan = planRun({
    feedEvents: [feed('C', 'E-9', { opponent: 'Lions', title: 'C-Team: CPC @ Lions' })],
    links: [],
    localDocuments: [],
    opponents: [],
    occupied: [{ level: 'C', date: '2026-12-03' }],
    completedLevels: ['C'],
  });
  assert.deepEqual(plan.adds, []);
  assert.deepEqual(plan.review, [{ level: 'C', uid: 'E-9', reason: 'no-exact-match' }]);
});

test('an occupied day for another level does not block an add', () => {
  const plan = planRun({
    feedEvents: [feed('JV', 'E-10', { opponent: 'Lions', title: 'JV: CPC @ Lions' })],
    links: [],
    localDocuments: [],
    opponents: [],
    occupied: [{ level: 'C', date: '2026-12-03' }, { level: 'V', date: '2026-12-03' }],
    completedLevels: ['JV'],
  });
  assert.equal(plan.adds.length, 1);
});

test('never adds cancelled events, even with no local document', () => {
  const plan = planRun({
    feedEvents: [feed('JV', 'E-11', { opponent: 'Eastlake', title: 'JV: CPC @ Eastlake', cancelled: true })],
    links: [],
    localDocuments: [],
    opponents: [],
    occupied: [],
    completedLevels: ['JV'],
  });
  assert.deepEqual(plan.adds, []);
  assert.deepEqual(plan.review, [{ level: 'JV', uid: 'E-11', reason: 'no-exact-match' }]);
});

test('adds an unmatched varsity game with its site when no local document occupies its day', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-8', { opponent: 'Lions', title: 'CPC @ Lions', site: 'away' })],
    links: [],
    localDocuments: [],
    opponents: ['Lions'],
    occupied: [],
    completedLevels: ['V'],
  });
  assert.deepEqual(plan.adds, [{
    level: 'V', uid: 'G-8', title: '', opponent: 'Lions', site: 'away',
    sourceSnapshot: { date: '2026-12-03', time: '19:00', cancelled: false },
  }]);
  assert.deepEqual(plan.review, []);
});

test('reviews an unmatched varsity game when a local item of its level occupies the day', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-9', { opponent: 'Lions', title: 'CPC @ Lions' })],
    links: [],
    localDocuments: [],
    opponents: [],
    occupied: [{ level: 'V', date: '2026-12-03' }],
    completedLevels: ['V'],
  });
  assert.deepEqual(plan.adds, []);
  assert.deepEqual(plan.review, [{ level: 'V', uid: 'G-9', reason: 'no-exact-match' }]);
});

test('varsity reuses an existing opponent whose name differs only in case, spacing or punctuation', () => {
  const plan = (opponent, opponents) => planRun({
    feedEvents: [feed('V', 'G-10', { opponent, title: `CPC @ ${opponent}` })],
    links: [], localDocuments: [], opponents, occupied: [], completedLevels: ['V'],
  });
  assert.deepEqual(plan('Lions', ['lions ']).adds.map(add => add.opponent), ['lions ']);
  assert.deepEqual(plan('Lake Travis', ['Lake-Travis']).adds.map(add => add.opponent), ['Lake-Travis']);
  assert.deepEqual(plan('Lake Travis', ['Lake-Travis', 'Lake Travis']).adds.map(add => add.opponent), ['Lake Travis']);
  assert.deepEqual(plan('Lions', ['lions', 'Lions']).adds.map(add => add.opponent), ['lions']);
  assert.deepEqual(plan('Lake Travis', ['Lake-Travis', 'Lake_Travis']).adds.map(add => add.opponent), ['Lake-Travis']);
});

test('a varsity game against an opponent the schedule does not have goes to review, never an automatic add', () => {
  const plan = (level, opponent, opponents) => planRun({
    feedEvents: [feed(level, 'G-30', { opponent, title: `CPC @ ${opponent}` })],
    links: [], localDocuments: [], opponents, occupied: [], completedLevels: [level],
  });
  const unknown = plan('V', 'Issaquah High School', ['Blaine', 'Eastlake']);
  assert.deepEqual([unknown.adds, unknown.review], [[], [{ level: 'V', uid: 'G-30', reason: 'no-exact-match' }]]);
  assert.deepEqual(plan('V', 'Lions', []).adds, []);
  // "High School" at the end is the same team, added under the schedule's own name.
  assert.deepEqual(plan('V', 'Issaquah High School', ['Blaine', 'Issaquah']).adds.map(add => add.opponent), ['Issaquah']);
  assert.deepEqual(plan('V', 'Issaquah', ['Issaquah High School']).adds.map(add => add.opponent), ['Issaquah High School']);
  // JV and C games carry only a title, so there is no opponent list to check.
  assert.deepEqual(plan('JV', 'Issaquah High School', []).adds.map(add => add.title), ['vs Issaquah High School']);
});

test('first run matches a schedule game to Arbiter\'s "High School" name', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-31', { opponent: 'La Conner High School' })],
    links: [], opponents: ['La Conner'], occupied: [{ level: 'V', date: '2026-12-03' }], completedLevels: ['V'], firstRun: true,
    localDocuments: [{ collection: 'games', id: 'g31', level: 'V', date: '2026-12-03', time: '7:00 PM', opponent: 'La Conner', cancelled: false }],
  });
  assert.deepEqual([plan.creates.map(c => c.id), plan.review], [['g31'], []]);
});

test('an unreadable Arbiter event goes to review and its linked game is left alone', () => {
  const link = (uid, id, extra = {}) => ({ level: 'V', uid, collection: 'games', id, revision: 1, gone: false,
    sourceSnapshot: { date: '2026-12-03', time: '19:00', cancelled: false }, local: { date: '2026-12-03', time: '19:00', cancelled: false }, ...extra });
  const plan = planRun({
    feedEvents: [feed('V', 'G-40')],
    unreadable: [{ level: 'V', uid: 'G-41' }, { level: 'V', uid: 'G-42' }, { level: 'V', uid: 'G-43' }, { level: 'JV', uid: 'E-44' }],
    links: [link('G-40', 'g40'), link('G-41', 'g41'), link('G-43', 'ignored-abc', { gone: true, local: null })],
    localDocuments: [], opponents: ['Blaine'], occupied: [], completedLevels: ['V'], today: '2026-11-30',
  });
  // G-41 is linked and unreadable: reviewed, not missing, not updated. G-42 is new and unreadable: reviewed, not added.
  // G-43 was dropped by a coach: stays settled. E-44 belongs to a level that failed: not reported.
  assert.deepEqual(plan.review, [{ level: 'V', uid: 'G-41', reason: 'unreadable' }, { level: 'V', uid: 'G-42', reason: 'unreadable' }]);
  assert.deepEqual([plan.missing, plan.updates, plan.adds, plan.creates], [[], [], [], []]);
});

test('first run links one of several identical local games and flags the others as duplicates', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-22', { opponent: 'Blaine' })],
    links: [],
    localDocuments: [
      { collection: 'games', id: 'g23', level: 'V', date: '2026-12-03', time: '19:00', opponent: 'blaine', cancelled: false },
      { collection: 'games', id: 'g22', level: 'V', date: '2026-12-03', time: '7:00 PM', opponent: 'Blaine', cancelled: false },
    ],
    opponents: [], occupied: [], completedLevels: ['V'],
  });
  assert.deepEqual(plan.creates.map(c => [c.collection, c.id]), [['games', 'g22']]);
  assert.deepEqual(plan.duplicates, [{ level: 'V', collection: 'games', id: 'g23', reason: 'duplicate-local' }]);
  assert.deepEqual(plan.review, []);
});

test('flags an unlinked copy of an already linked game as a duplicate without touching it', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-24', { opponent: 'Blaine' })],
    links: [{ level: 'V', uid: 'G-24', collection: 'games', id: 'g24', revision: 0,
      local: { date: '2026-12-03', time: '7:00 PM', cancelled: false },
      sourceSnapshot: { date: '2026-12-03', time: '19:00', cancelled: false } }],
    localDocuments: [
      { collection: 'games', id: 'g24', level: 'V', date: '2026-12-03', time: '7:00 PM', opponent: 'Blaine', cancelled: false },
      { collection: 'games', id: 'g25', level: 'V', date: '2026-12-03', time: '19:00', opponent: 'Blaine', cancelled: false },
    ],
    opponents: [], occupied: [{ level: 'V', date: '2026-12-03' }, { level: 'V', date: '2026-12-03' }], completedLevels: ['V'],
  });
  assert.deepEqual(plan.updates, []);
  assert.deepEqual(plan.creates, []);
  assert.deepEqual(plan.duplicates, [{ level: 'V', collection: 'games', id: 'g25', reason: 'duplicate-local' }]);
  assert.deepEqual(plan.review, []);
});

test('reviews a cancelled varsity game instead of adding it', () => {
  const plan = planRun({
    feedEvents: [feed('V', 'G-11', { opponent: 'Lions', title: 'CPC @ Lions', cancelled: true })],
    links: [],
    localDocuments: [],
    opponents: [],
    occupied: [],
    completedLevels: ['V'],
  });
  assert.deepEqual(plan.adds, []);
  assert.deepEqual(plan.review, [{ level: 'V', uid: 'G-11', reason: 'no-exact-match' }]);
});


test('reviews a feed event with no opponent yet: never linked, never added', () => {
  const local = { collection: 'events', id: 'e1', level: 'JV', date: '2026-12-03', time: '19:00', end: '21:00', opponent: '', cancelled: false };
  for (const firstRun of [true, false]) {
    const plan = planRun({
      feedEvents: [feed('JV', 'u-tbd', { opponent: '' }), feed('C', 'u-tbd-c', { opponent: '', date: '2026-12-09' })],
      links: [], localDocuments: [local], occupied: [{ level: 'JV', date: '2026-12-03' }], opponents: [],
      completedLevels: ['JV', 'C'], firstRun, held: [], today: '2026-11-25',
    });
    assert.deepEqual(plan.creates, []);
    assert.deepEqual(plan.adds, []);
    assert.deepEqual(plan.review.map(item => [item.uid, item.reason]), [['u-tbd', 'no-exact-match'], ['u-tbd-c', 'no-exact-match']]);
  }
});

test('a game dropped from review returns for review, not as an add, when Arbiter changes it', () => {
  const base = {
    localDocuments: [], occupied: [], opponents: [], completedLevels: ['JV'], firstRun: false, held: [], today: '2026-11-01',
  };
  const drop = snapshot => [{ level: 'JV', uid: 'E-9', collection: 'events', id: 'ignored-abc', revision: 0, gone: true,
    sourceSnapshot: snapshot, local: null }];
  const same = { date: '2026-12-03', start: '19:00', end: '21:00', cancelled: false };
  const quiet = planRun({ ...base, feedEvents: [feed('JV', 'E-9')], links: drop(same) });
  assert.deepEqual([quiet.adds, quiet.review], [[], []]);
  const changed = planRun({ ...base, feedEvents: [feed('JV', 'E-9', { time: '18:00' })], links: drop(same) });
  assert.deepEqual(changed.adds, []);
  assert.deepEqual(changed.review, [{ level: 'JV', uid: 'E-9', reason: 'no-exact-match' }]);
  const deleted = planRun({ ...base, feedEvents: [feed('JV', 'E-9', { time: '18:00' })],
    links: [{ ...drop(same)[0], id: 'e9' }] });
  assert.deepEqual([deleted.adds, deleted.review], [[], []]);
});
