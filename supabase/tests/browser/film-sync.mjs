// Game Film and the browser add-on: the messages they swap on the page, with a small stand-in for the add-on.
// Who is answered, what is accepted, linking a film to a game, edits and deletes in both directions, failed saves, reloads.
// This suite only touches rows whose id starts with "fsync-" and removes them again, so it does not need or do a reset.
import { open, login, loginPlayer, reload, go, sql, doc, toasts, watchToasts, checker, URL } from './lib.mjs';

const { check, step, done } = checker();

// ---------------- fixture ----------------
const NF = 'https://www.nfhsnetwork.com/events/cedar-park-christian-school-bothell-wa/';
const K = { jv: 'gamfsync0001', dup: 'gamfsync0002', va: 'gamfsync0003', free: 'gamfsync0004', other: 'gamfsync0005', none: 'gamfsync0006', quiet: 'gamfsync0007', swap: 'gamfsync0008' };
// Far from any real schedule, so the suggestions hold only these games.
const DAY = '2031-03-12';
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
const game = (more = {}) => ({ opp: 'fsync-opp', date: DAY, time: '19:00', site: 'home', home: true, lg: false, ...more });
const event = (team, title, more = {}) => ({ kind: 'game', who: 'all', teams: [team], title, date: DAY, start: '18:30', end: '20:00', ...more });
const mark = (kind, id, level, t, ts, more = {}) => ({ ref: { kind, id }, level, t, author: 'coach', ts, ...more });
const LINE = { c: '#ffd84a', w: 5, p: [[0.1, 0.2], [0.5, 0.6]] };
const OLD_DRAW = { v: 1, shapes: [{ type: 'arrow' }] };
const FIX = [
  ['opps', 'fsync-opp', { name: 'Walruses' }],
  ['events', 'fsync-jv', event('JV', 'JV: vs Otters', { watch: NF + K.jv + '?from=share' })],
  ['events', 'fsync-dup1', event('C', 'C-Team: vs Seals', { watch: NF + K.dup })], ['games', 'fsync-dup2', game({ watch: NF + K.dup })],
  ['games', 'fsync-va', game({ date: '2031-03-20', watch: NF + K.va })],
  ['events', 'fsync-free', event('C', 'C-Team: vs Narwhals')],
  ['games', 'fsync-vfree', game()],
  ['events', 'fsync-other', event('C', 'C-Team: vs Puffins', { date: '2031-03-14', watch: NF + K.other })],
  ['events', 'fsync-far', event('C', 'C-Team: vs Narwhals', { date: '2031-03-25' })],
  ['events', 'fsync-can', event('C', 'C-Team: vs Narwhals', { cancelled: true })],
  ['events', 'fsync-today', event('C', 'C-Team: vs Todayers', { date: today })],
  ['events', 'fsync-quiet', event('JV', 'JV: vs Quails', { watch: NF + K.quiet })],
  ['events', 'fsync-swap', event('JV', 'JV: vs Geese', { date: '2031-03-18', watch: NF + K.swap })],
  ['film', 'fsync-a', mark('event', 'fsync-jv', 'JV', '4:35', 1001, { end: '4:50', period: '1', clock: '0:25', us: 5, them: 8, cat: 'off', note: 'Back cut', clip: 'https://example.test/clip/a', ord: 1, draw: [LINE] })],
  ['film', 'fsync-b', mark('event', 'fsync-jv', 'JV', '9:00', 1002, { ord: 0, draw: OLD_DRAW, zz_extra: { keep: ['me', 7] } })],
  ['film', 'fsync-v', mark('game', 'fsync-va', 'V', '1:05:30', 1003)],
];
const q = x => JSON.stringify(x).replace(/'/g, "''");
const wipe = () => sql(`delete from docs where id like 'fsync-%'`);
const put = (c, id, d) => sql(`insert into docs (coll, id, data) values ('${c}','${id}','${q(d)}') on conflict (coll, id) do update set data = excluded.data, updated_at = now()`);
const seed = () => { wipe(); sql(`insert into docs (coll, id, data) values ${FIX.map(([c, id, d]) => `('${c}','${id}','${q(d)}')`).join(',')}`); };

// ---------------- helpers ----------------
const canon = x => Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canon(x[k])])) : x;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const without = (o, ...ks) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !ks.includes(k)));
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await new Promise(r => setTimeout(r, 100)); } };
const all = () => sql(`select coalesce(json_agg(json_build_array(coll, id, data, updated_at) order by coll, id)::text, '') from docs where id like 'fsync-%'`);
const J = JSON.stringify;

// The stand-in for the add-on. It keeps everything the page sends, and can ask one thing at a time (ask).
// follow(key) is a whole add-on for one film, by the rules in the page's comment: it pulls on every "ready" and sends what changed.
const addon = () => {
  const fa = window.__fa = { got: [], req: 0, wait: new Map(), sent: 0 };
  fa.post = m => { fa.sent++; window.postMessage({ nestFilm: 'addon', ...m }, location.origin); };
  fa.hello = () => fa.post({ type: 'hello' });
  fa.ask = (type, m, ms = 15000) => new Promise(res => { const req = ++fa.req; fa.wait.set(req, res); setTimeout(() => res('silence'), ms); fa.post({ type, req, ...m }); });
  fa.follow = key => {
    const me = fa.me = { key, rows: {}, seen: {}, gone: {}, ref: null, busy: false, again: false, changes: 0 };
    me.edit = (id, more) => { me.rows[id] = { ...me.rows[id], id, ...more, ts: Math.max(Date.now(), (me.rows[id]?.ts || 0) + 1) }; return me.sync(); };
    me.del = id => { me.gone[id] = { seen: me.seen[id], ts: Date.now() }; delete me.rows[id]; return me.sync(); };
    me.sync = async () => {
      if (me.busy) { me.again = true; return; }
      me.busy = true;
      try {
        do {
          me.again = false;
          const r = await fa.ask('pull', { keys: [key], pages: {} }); if (!r.ok) return;
          const g = r.games[key]; if (g.state !== 'linked') return;
          if (me.ref && me.ref !== g.ref) me.seen = {};
          me.ref = g.ref; const there = new Map(g.rows.map(x => [x.id, x]));
          for (const id of Object.keys(me.rows)) if (!there.has(id) && me.seen[id] != null) { delete me.rows[id]; delete me.seen[id]; me.changes++; }
          for (const id of Object.keys(me.gone)) if (!there.has(id)) delete me.gone[id];
          for (const [id, x] of there) {
            if (me.gone[id]) { if (x.ts > me.gone[id].ts) { delete me.gone[id]; me.rows[id] = x; me.seen[id] = x.ts; } else { const a = await fa.ask('remove', { key, id, seen: x.ts }); if (a.ok) delete me.gone[id]; me.again ||= !!a.changed; } continue; }
            if (!me.rows[id] || x.ts > me.rows[id].ts || me.seen[id] !== x.ts && x.ts === me.rows[id].ts) { if (JSON.stringify(me.rows[id]) !== JSON.stringify(x)) me.changes++; me.rows[id] = x; me.seen[id] = x.ts; }
          }
          for (const x of Object.values(me.rows)) if (me.seen[x.id] !== x.ts) {
            const a = await fa.ask('save', { key, row: x, seen: there.get(x.id)?.ts ?? null });
            if (a.ok) { me.seen[x.id] = a.ts; x.ts = a.ts; } else me.again ||= !!a.changed;
          }
        } while (me.again);
      } finally { me.busy = false; }
    };
  };
  window.addEventListener('message', e => {
    const m = e.data; if (!m || m.nestFilm !== 'page') return;
    fa.got.push(m);
    if (m.type === 'reply' && fa.wait.has(m.req)) { fa.wait.get(m.req)(m); fa.wait.delete(m.req); }
    if (m.type === 'ready' && fa.me) fa.me.sync();
  });
};
const ask = (page, type, m, ms) => page.evaluate(([t, x, w]) => window.__fa.ask(t, x, w), [type, m, ms]);
const got = page => page.evaluate(() => window.__fa.got.slice());
const clear = page => page.evaluate(() => { window.__fa.got.length = 0; });
const hello = async page => { await page.evaluate(() => window.__fa.hello()); return until(async () => (await got(page)).some(m => m.type === 'ready'), 4000); };
const pull1 = async (page, key = K.jv) => (await ask(page, 'pull', { keys: [key], pages: {} })).games[key];
const rowOf = async (page, id, key) => (await pull1(page, key)).rows.find(r => r.id === id);
const save = (page, row, seen, key = K.jv) => ask(page, 'save', { key, row, seen });
const form = async (page, id) => { await page.click(`[data-act="editFilm"][data-id="${id}"]`); await page.waitForSelector('#sheetform'); };
const submit = async page => { await page.click('#sheetroot button.btn.gold'); };
const shut = page => page.waitForSelector('#sheetform', { state: 'detached', timeout: 8000 });
const del = async (page, id) => { await form(page, id); await page.click('#sheetroot [data-act="sheetDelete"]'); await page.waitForSelector('#cfm-go'); await page.click('#cfm-go'); await page.waitForSelector('#toast .undo', { timeout: 8000 }); };
const undo = async page => { await page.click('#toast .undo', { timeout: 8000 }); await until(async () => (await toasts(page)).at(-1) === 'Restored', 8000); };
const order = page => page.evaluate(() => [...document.querySelectorAll('.filmlist .clip')].map(c => c.dataset.id).join());
const ASKS = [['pull', { keys: [K.jv], pages: {} }], ['save', { key: K.jv, row: { id: 'fsync-no', t: '1:00', ts: 5 }, seen: null }], ['remove', { key: K.jv, id: 'fsync-a', seen: 1001 }],
  ['link', { key: K.free, url: NF + K.free, ref: { kind: 'event', id: 'fsync-free' } }]];

seed();
const { browser, ctx, page, errors } = await open();
await ctx.addInitScript(addon);
const heard = [];

// ---------------- who is answered ----------------
await step('signed out and player', async () => {
  const before = all();
  await page.goto(URL); await page.waitForSelector('[data-lgu="coach"]');
  await page.evaluate(() => window.__fa.hello());
  const out = []; for (const [t, m] of ASKS) out.push(await ask(page, t, m, 1200));
  check('signed out: nothing is answered and nothing is sent', out.every(x => x === 'silence') && (await got(page)).length === 0, J(await got(page)));
  await loginPlayer(page); await page.evaluate(() => window.__fa.hello());
  const p = []; for (const [t, m] of ASKS) p.push(await ask(page, t, m, 1200));
  check('player: nothing is answered and nothing is sent', p.every(x => x === 'silence') && (await got(page)).length === 0, J(await got(page)));
  check('signed out and player: nothing was saved', all() === before);
  await page.evaluate(() => localStorage.clear());
});

await step('coach: hello', async () => {
  await login(page, 'coach'); await page.waitForTimeout(600);
  check('coach: the page sends nothing until the add-on says hello', (await got(page)).length === 0, J(await got(page)));
  check('coach: hello is answered with ready, which carries no data and says exact film times are kept', await hello(page) && same((await got(page))[0], { nestFilm: 'page', type: 'ready', exact: true }), J(await got(page)));
  await clear(page); await hello(page);
  check('coach: a second hello is answered again', (await got(page)).filter(m => m.type === 'ready').length === 1);
  // Game Film is there only once the add-on has said hello
  await go(page, 'film-e-fsync-jv'); check('coach: and the game\'s film page opens', await page.evaluate(() => location.hash === '#film-e-fsync-jv' && !!document.querySelector('main h1')));
});

// ---------------- pull ----------------
await step('pull', async () => {
  const r = await ask(page, 'pull', { keys: [K.jv, K.dup, K.free, 'constructor', '../x', 7, null], pages: { [K.free]: "Cedar Park Christian vs Narwhals - Boys Freshman Basketball 3/12/2031", [K.none]: 'x' } });
  const g = r.games, a = g[K.jv].rows.find(x => x.id === 'fsync-a');
  check('pull: the game whose link holds the key, with extra parts in the address', g[K.jv].state === 'linked' && g[K.jv].ref === 'event|fsync-jv');
  check('pull: a bookmark carries its fields and drawing, an old category as its tag, nothing else', same(a, { id: 'fsync-a', ts: 1001, t: '4:35', end: '4:50', period: '1', clock: '0:25', us: 5, them: 8, tags: ['Offense'], note: 'Back cut', clip: 'https://example.test/clip/a', draw: [LINE] }), J(a));
  check('pull: bookmarks come in film order, whatever ord is stored', g[K.jv].rows.map(x => x.id).join() === 'fsync-a,fsync-b');
  check('pull: a drawing in a form the add-on does not write is not sent', !('draw' in g[K.jv].rows.find(x => x.id === 'fsync-b')));
  check('pull: a film linked to two games is reported, not guessed', same(g[K.dup], { state: 'double' }), J(g[K.dup]));
  check('pull: a game with bookmarks is included without being asked for', g[K.va]?.rows?.[0]?.id === 'fsync-v' && !(K.other in g));
  const ch = g[K.free].choices.map(c => c.id);
  check('pull: without a match it suggests games near the date, level and opponent first', g[K.free].state === 'none' && ch[0] === 'fsync-free' && ch.includes('fsync-vfree') && ch.length <= 8, ch.join());
  check('pull: the suggestions leave out far and cancelled games', !ch.includes('fsync-far') && !ch.includes('fsync-can'));
  const o = g[K.free].choices.find(c => c.id === 'fsync-other');
  check('pull: a suggested game with a film already says which', o?.watch === NF + K.other && g[K.free].choices[0].watch === '' && /Narwhals/.test(g[K.free].choices[0].label), J(o));
  check('pull: keys that are not film keys are ignored, odd words are harmless', same(Object.keys(g).filter(k => !/^gam/.test(k)), ['constructor']) && g.constructor.state === 'none', Object.keys(g).join());
  const u = await ask(page, 'pull', { keys: [K.free], pages: { [K.free]: 'Cedar Park Christian vs Todayers' } });
  check('pull: a title without a date suggests recent games, today\'s included', u.games[K.free].choices.some(c => c.id === 'fsync-today'), u.games[K.free].choices.map(c => c.id).join());
  const odd = await ask(page, 'pull', { keys: 'x', pages: 5 });
  check('pull: malformed lists are read as empty', odd.ok === true);
});

// ---------------- saves ----------------
await step('save from the add-on', async () => {
  const before = all();
  const row = { id: 'fsync-n1', t: '12:34', end: '12:50', period: 'OT', clock: '3:21', us: 20, them: 18, tags: ['Transition', '  Zone   look ', '2-3'], cat: 'off', note: ' Lane <img src=x onerror="window.__xss=1"> wide ', clip: 'https://example.test/c?x=1&y=2', ts: Date.now() - 5000,
    draw: [{ ...LINE, c: '#FF5A4D', evil: 1, p: [[0.123456, 1], [0, 0.5]] }], ord: 3, author: 'x', ref: { kind: 'game', id: 'fsync-va' }, level: 'V', hidden: { a: 1 } };
  const r = await save(page, row, null), d = doc('film', 'fsync-n1');
  check('save: a new bookmark lands under the linked game with checked values only', r.ok === true && same(d, { ref: { kind: 'event', id: 'fsync-jv' }, level: 'JV', author: 'coach', t: '12:34', end: '12:50', period: 'OT', clock: '3:21', us: 20, them: 18, tags: ['Transition', 'Zone look', '2-3'],
    note: row.note.trim(), clip: row.clip, ts: row.ts, draw: [{ c: '#ff5a4d', w: 5, p: [[0.1235, 1], [0, 0.5]] }] }), J(d));
  check('save: the reply says the ts it is stored under', r.ts === row.ts);
  await until(async () => (await order(page)).includes('fsync-n1'));
  const li = await page.evaluate(() => { const c = document.querySelector('.clip[data-id="fsync-n1"]'); return { note: c.querySelector('.fbnote').textContent, draw: c.querySelector('.fbdraw')?.textContent, img: c.querySelectorAll('img,canvas').length, xss: window.__xss }; });
  check('save: it shows on the page, text as text', li.note === row.note.trim() && !li.img && !li.xss, J(li));
  check('marker: a drawing shows as a small marker and is not drawn', li.draw === 'Drawing' && await page.evaluate(() => !document.querySelector('.clip[data-id="fsync-v"] .fbdraw') && document.querySelectorAll('.fbdraw').length) === 2);
  const b = await rowOf(page, 'fsync-b'), r2 = await save(page, { ...b, note: 'From the add-on', ts: Date.now() }, b.ts), db = doc('film', 'fsync-b');
  check('save: fields the add-on does not know survive its edit', r2.ok && db.note === 'From the add-on' && db.ord === 0 && same(db.zz_extra, { keep: ['me', 7] }) && same(db.draw, OLD_DRAW), J(db));
  const n = await rowOf(page, 'fsync-n1'), { draw, note, ...bare } = n; await save(page, { ...bare, ts: Date.now() }, n.ts);
  check('save: a drawing and a note removed in the add-on are removed here', !('draw' in doc('film', 'fsync-n1')) && !('note' in doc('film', 'fsync-n1')) && draw && note);
  const st = all(), cur = await rowOf(page, 'fsync-n1'); await page.waitForTimeout(400); await clear(page);
  const e1 = await save(page, cur, cur.ts), e2 = await save(page, { ...cur, ts: cur.ts - 1 }, 1);
  await page.waitForTimeout(500);
  check('save: sending back what is already here writes nothing and announces nothing', e1.ok && e2.ok && e2.ts === cur.ts && all() === st && !(await got(page)).some(m => m.type === 'ready'), J([e1, e2]));
  const f = await save(page, { ...cur, note: 'Ahead', ts: Date.now() + 9e8 }, cur.ts), fd = doc('film', 'fsync-n1');
  check('save: a ts from the future is brought back to now', f.ok && f.ts === fd.ts && fd.ts <= Date.now());
  const low = await save(page, { ...cur, note: 'Behind', ts: 10 }, fd.ts);
  check('save: an accepted edit always gets a later ts, so no other copy can miss it', low.ok && low.ts === fd.ts + 1 && doc('film', 'fsync-n1').note === 'Behind', J(low));
  check('save: it changed no other row', before.length > 0 && same(without(doc('film', 'fsync-a')), FIX.find(x => x[1] === 'fsync-a')[2]));
});

await step('refused saves', async () => {
  const before = all(), ok = { id: 'fsync-bad', t: '1:00', ts: 5 }, line = n => ({ ...LINE, p: Array.from({ length: n }, () => [0.5, 0.5]) });
  const bad = { 'no film time': { t: undefined }, 'film time': { t: '4.35' }, 'film time type': { t: 435 }, 'end before start': { end: '0:30' }, 'end': { end: 'x' }, period: { period: '5' }, 'period type': { period: 1 }, clock: { clock: '7:99' },
    'one score': { us: 3 }, 'score range': { us: 201, them: 1 }, 'score type': { us: '3', them: 1 }, 'score fraction': { us: 3.5, them: 1 }, 'score sign': { us: -1, them: 1 }, 'score NaN': { us: NaN, them: 1 }, category: { cat: 'dunk' }, 'category type': { cat: {} },
    'tags type': { tags: 'Press' }, 'tag type': { tags: ['Press', 5] }, 'tag null': { tags: [null] }, 'tag empty': { tags: [''] }, 'tag blank': { tags: ['  '] }, 'tag length': { tags: ['x'.repeat(25)] }, 'huge tag': { tags: ['x'.repeat(3e6)] }, 'tag comma': { tags: ['a,b'] }, 'tag markup': { tags: ['<b>'] }, 'tag control': { tags: ['a\u0007b'] }, 'tag line break': { tags: ['a\nb'] }, 'tag half character': { tags: ['a\ud800'] },
    'nine tags': { tags: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(String) }, 'same tag twice': { tags: ['Press', 'press'] }, 'bad tags with a good category': { tags: ['a,b'], cat: 'off' },
    'long note': { note: 'x'.repeat(601) }, 'huge note': { note: 'x'.repeat(3e6) }, 'note type': { note: ['x'] }, 'clip scheme': { clip: 'javascript:alert(1)//a.b' }, 'http clip': { clip: 'http://example.test/x' }, 'clip data': { clip: 'data:text/html,x' }, 'clip space': { clip: 'https://example.test/a b' }, 'clip length': { clip: 'https://example.test/' + 'x'.repeat(500) },
    'draw type': { draw: 'x' }, 'draw empty': { draw: [] }, 'draw color': { draw: [{ ...LINE, c: 'red' }] }, 'draw color code': { draw: [{ ...LINE, c: '#fff"onx' }] }, 'draw width': { draw: [{ ...LINE, w: 41 }] }, 'draw width zero': { draw: [{ ...LINE, w: 0 }] }, 'draw width NaN': { draw: [{ ...LINE, w: NaN }] },
    'draw range': { draw: [{ ...LINE, p: [[0, 0], [1.01, 0]] }] }, 'draw point': { draw: [{ ...LINE, p: [[0, 0], [1]] }] }, 'draw text point': { draw: [{ ...LINE, p: [[0, 0], ['1', 0]] }] }, 'one point': { draw: [line(1)] }, 'too many strokes': { draw: Array.from({ length: 201 }, () => LINE) },
    'too many points': { draw: [line(4001)] }, 'too many points in all': { draw: Array.from({ length: 6 }, () => line(4000)) }, 'draw null stroke': { draw: [null] },
    'stroke time below 0': { draw: [{ ...LINE, a: -0.01 }] }, 'stroke time over a day': { draw: [{ ...LINE, a: 86400.01 }] }, 'stroke time decimals': { draw: [{ ...LINE, a: 1.234 }] }, 'stroke time text': { draw: [{ ...LINE, a: '5' }] }, 'stroke time NaN': { draw: [{ ...LINE, a: NaN }] }, 'stroke time endless': { draw: [{ ...LINE, a: Infinity }] }, 'stroke time null': { draw: [LINE, { ...LINE, a: null }] },
    'id type': { id: 5 }, 'id signs': { id: 'fsync-"><b>' }, 'id length': { id: 'f'.repeat(65) }, 'id word': { id: 'toString' }, 'id proto': { id: '__proto__' } };
  const wrong = [];
  for (const [n, x] of Object.entries(bad)) { const r = await save(page, { ...ok, ...x }, null); if (r.ok !== false || r.refused !== true) wrong.push(n + ' ' + J(r)); }
  check(`refused: ${Object.keys(bad).length} kinds of bad or oversized bookmarks`, !wrong.length, wrong.join('; '));
  const holes = await page.evaluate(k => { const p = []; p.length = 3; return window.__fa.ask('save', { key: k, row: { id: 'fsync-bad', t: '1:00', ts: 5, draw: [{ c: '#ffffff', w: 5, p }] }, seen: null }); }, K.jv);
  check('refused: a drawing whose list of points has holes', holes.refused === true, J(holes));
  const shapes = []; for (const m of [{ key: K.jv, row: null, seen: null }, { key: K.jv, row: 'x', seen: null }, { key: K.jv, row: [], seen: null }, { row: ok, seen: null }, { key: 'a/b', row: ok, seen: null }, { key: { x: 1 }, row: ok, seen: null }]) shapes.push(await ask(page, 'save', m));
  check('refused: messages of the wrong shape', shapes.every(r => r.refused === true), J(shapes));
  const un = await ask(page, 'format', { key: K.jv }), nore = await page.evaluate(async k => { window.__fa.got.length = 0; for (const req of [undefined, '1', 1.5, NaN, null]) window.__fa.post({ type: 'pull', req, keys: [k] }); for (const x of [null, 5, 'x', [], { nestFilm: 'other', type: 'pull', req: 1 }]) window.postMessage(x, location.origin); await new Promise(r => setTimeout(r, 500)); return window.__fa.got.length; }, K.jv);
  check('refused: an unknown request; a message without a proper number is ignored', un.refused === true && nore === 0, J([un, nore]));
  const noGame = [await save(page, ok, null, K.dup), await save(page, ok, null, K.none)];
  check('refused: a film linked to two games, or none, takes no bookmarks', noGame.every(r => r.ok === false && r.changed === true), J(noGame));
  check('refused: nothing was saved by any of them', all() === before);
  const most = await save(page, { ...ok, id: 'fsync-most', note: 'y'.repeat(600), draw: Array.from({ length: 5 }, () => line(4000)) }, null);
  check('save: the largest allowed bookmark is accepted', most.ok === true && doc('film', 'fsync-most')?.draw.length === 5);
  await ask(page, 'remove', { key: K.jv, id: 'fsync-most', seen: 5 });
});

await step('tags', async () => {
  const s1 = await save(page, { id: 'fsync-tg', t: '6:00', cat: 'inb', ts: 100 }, null), d1 = doc('film', 'fsync-tg');
  check('tags: an older add-on\'s category is kept as the matching tag', s1.ok && same(d1.tags, ['Inbounds']) && !('cat' in d1), J(d1));
  const eight = ['Défense', '2-3', 'a', 'b', 'c', 'd', 'e', 'x'.repeat(24)], s2 = await save(page, { id: 'fsync-tg', t: '6:00', tags: eight, ts: Date.now() }, 100), r = await rowOf(page, 'fsync-tg');
  check('tags: eight tags go in and come back in the same order', s2.ok && same(doc('film', 'fsync-tg').tags, eight) && same(r.tags, eight) && !('cat' in r), J(r));
  const st = all(), e = await save(page, { ...r, ts: Date.now() }, r.ts); check('tags: sending them back is not an edit', e.ok && e.ts === r.ts && all() === st);
  await until(async () => (await order(page)).includes('fsync-tg')); await form(page, 'fsync-tg'); await page.fill('#sf-note', 'Mine');
  const s3 = await save(page, { ...r, tags: ['Press'], ts: Date.now() }, r.ts); await submit(page); await shut(page); const d3 = doc('film', 'fsync-tg');
  check('tags: changed by the add-on while the form is open, they are kept', s3.ok && same(d3.tags, ['Press']) && d3.note === 'Mine', J(d3));
  const r4 = await rowOf(page, 'fsync-tg'); await form(page, 'fsync-tg'); await page.click('#sheetform .tagbtn[data-tag="Defense"]');
  await save(page, { ...r4, tags: ['Other'], note: 'Theirs', ts: Date.now() }, r4.ts); await submit(page); await shut(page); const d4 = doc('film', 'fsync-tg');
  check('tags: changed on both sides, the list saved last wins as a whole', same(d4.tags, ['Press', 'Defense']) && d4.note === 'Theirs', J(d4));
  const r5 = await rowOf(page, 'fsync-tg'), { tags, ...none } = r5, s5 = await save(page, { ...none, ts: Date.now() }, r5.ts);
  check('tags: none left removes the field', s5.ok && !('tags' in doc('film', 'fsync-tg')));
  await ask(page, 'remove', { key: K.jv, id: 'fsync-tg', seen: s5.ts });
});

await step('film time of a stroke', async () => {
  const draw = [{ ...LINE, a: 275.15 }, LINE, { ...LINE, a: 0 }, { ...LINE, a: 86400 }, { ...LINE, a: 1.15 }], row = { id: 'fsync-at', t: '4:35', ts: Date.now() - 1000, draw };
  const s1 = await save(page, row, null), d = doc('film', 'fsync-at'), r = await rowOf(page, 'fsync-at');
  check('stroke time: kept as sent, and left out where there is none', s1.ok && same(d.draw, draw) && same(r.draw, draw), J(d.draw));
  const moved = [{ ...LINE, a: 275.16 }, ...draw.slice(1)], s2 = await save(page, { ...r, draw: moved, ts: Date.now() }, r.ts), e = await save(page, { ...r, draw: moved, ts: Date.now() }, s2.ts);
  check('stroke time: changing only that is an edit, sending it again is not', s2.ok && s2.ts > r.ts && same(doc('film', 'fsync-at').draw, moved) && e.ok && e.ts === s2.ts, J([s2, e]));
  await until(async () => (await order(page)).includes('fsync-at'));
  await form(page, 'fsync-at'); await page.fill('#sf-note', 'Help side'); await submit(page); await shut(page); const p = doc('film', 'fsync-at');
  check('stroke time: an edit on the page keeps it', p.note === 'Help side' && same(p.draw, moved) && same((await rowOf(page, 'fsync-at')).draw, moved), J(p.draw));
  await del(page, 'fsync-at'); const gone = doc('film', 'fsync-at') === null; await undo(page);
  check('stroke time: so does Undo', gone && same((await rowOf(page, 'fsync-at'))?.draw, moved));
  const u = await rowOf(page, 'fsync-at'), none = moved.map(({ a, ...k }) => k), s3 = await save(page, { ...u, draw: none, ts: Date.now() }, u.ts);
  check('stroke time: taking it off is an edit too', s3.ok && same(doc('film', 'fsync-at').draw, none));
  await ask(page, 'remove', { key: K.jv, id: 'fsync-at', seen: s3.ts });
});

await step('exact film time', async () => {
  // y is made after z but lies before it in the film, in the same second
  const sz = await save(page, { id: 'fsync-tz', t: '4:35', ts0: 275.8, ts: 100 }, null), sy = await save(page, { id: 'fsync-ty', t: '4:35', ts0: 275.15, ts: 200 }, null), p = await ask(page, 'pull', { keys: [K.jv], pages: {} });
  const mine = p.games[K.jv].rows.filter(r => /^fsync-t[yz]$/.test(r.id));
  check('exact: kept and sent back, and the pull says so', sz.ok && sy.ok && p.exact === true && doc('film', 'fsync-tz').ts0 === 275.8 && same(mine.map(r => [r.id, r.ts0]), [['fsync-ty', 275.15], ['fsync-tz', 275.8]]), J(mine));
  check('exact: a bookmark without one is sent without the field', !p.games[K.jv].rows.some(r => 'ts0' in r && !/^fsync-t/.test(r.id)));
  let r = await rowOf(page, 'fsync-ty'); const { ts0, ...old } = r, st = all(), e = await save(page, { ...old, ts: Date.now() }, r.ts);
  check('exact: an older add-on sending the bookmark back without it changes nothing', e.ok && e.ts === r.ts && all() === st, J(e));
  const s1 = await save(page, { ...old, note: 'Older add-on', ts: Date.now() }, r.ts), d1 = doc('film', 'fsync-ty');
  check('exact: nor does its edit of something else take it off', s1.ok && d1.ts0 === 275.15 && d1.note === 'Older add-on', J(d1));
  const bad = [null, '275.2', {}, true, NaN, Infinity, -0.5, 86400.5, 275.123, 274.99, 276], wrong = [];
  for (const [i, x] of bad.entries()) { r = await rowOf(page, 'fsync-ty'); const a = await save(page, { ...r, ts0: x, note: 'Bad ' + i, ts: Date.now() }, r.ts), b = await save(page, { id: 'fsync-tb' + i, t: '4:35', ts0: x, ts: 5 }, null), d = doc('film', 'fsync-ty'), n = doc('film', 'fsync-tb' + i);
    if (!a.ok || d.note !== 'Bad ' + i || d.ts0 !== 275.15 || !b.ok || !n || 'ts0' in n) wrong.push(String(x) + ' ' + J([a, d, b, n])); await ask(page, 'remove', { key: K.jv, id: 'fsync-tb' + i, seen: 5 }); }
  check(`exact: ${bad.length} kinds that do not fit are dropped, and the bookmark is saved`, !wrong.length, wrong.join('; '));
  r = await rowOf(page, 'fsync-ty'); const s2 = await save(page, { ...r, ts0: 275.9, ts: Date.now() }, r.ts), d2 = doc('film', 'fsync-ty'), s3 = await save(page, { ...r, ts0: 275.9, ts: Date.now() }, s2.ts);
  check('exact: changing only that is an edit, sending it again is not', s2.ok && s2.ts > r.ts && d2.ts0 === 275.9 && s3.ts === s2.ts, J([s2, s3]));
  await until(async () => (await order(page)).includes('fsync-tz,fsync-ty'));
  await form(page, 'fsync-ty'); await page.fill('#sf-note', 'On the page'); await submit(page); await shut(page); const d3 = doc('film', 'fsync-ty');
  await del(page, 'fsync-ty'); const gone = doc('film', 'fsync-ty') === null; await undo(page);
  check('exact: an edit of the note on the page keeps it, and so does Undo of a delete', d3.note === 'On the page' && d3.ts0 === 275.9 && gone && (await rowOf(page, 'fsync-ty'))?.ts0 === 275.9, J(d3));
  await form(page, 'fsync-ty'); await page.fill('#sf-t', '4:36'); await submit(page); await shut(page); const d4 = doc('film', 'fsync-ty'), r4 = await rowOf(page, 'fsync-ty');
  check('exact: changing the film time on the page drops it', d4.t === '4:36' && !('ts0' in d4) && !('ts0' in r4), J(d4));
  const z = await rowOf(page, 'fsync-tz'), { ts0: was, ...bare } = z, s5 = await save(page, { ...bare, t: '4:40', ts: Date.now() }, z.ts);
  check('exact: so does an older add-on changing the film time', was === 275.8 && s5.ok && !('ts0' in doc('film', 'fsync-tz')), J(doc('film', 'fsync-tz')));
  for (const id of ['fsync-ty', 'fsync-tz']) await ask(page, 'remove', { key: K.jv, id, seen: (await rowOf(page, id)).ts });
});

await step('other senders', async () => {
  await page.waitForTimeout(600); // let the last change be announced
  const before = all();
  const send = { nestFilm: 'addon', type: 'save', req: 900001, key: K.jv, row: { id: 'fsync-evil', t: '1:00', ts: 5 }, seen: null };
  await clear(page);
  await page.evaluate(async m => {
    const s = `<script>for(const w of [parent,top])w.postMessage(${JSON.stringify(m).replace(/</g, '\\u003c')},'*')<\/script>`;
    for (const f of [{ srcdoc: s }, { src: 'data:text/html,' + encodeURIComponent(s) }]) { const i = document.createElement('iframe'); Object.assign(i, f); document.body.appendChild(i); }
    await new Promise(r => setTimeout(r, 800)); document.querySelectorAll('iframe').forEach(i => i.remove());
  }, send);
  check('senders: frames on the page, same origin or not, are ignored', (await got(page)).length === 0 && all() === before, J(await got(page)));
  const other = URL.replace('cpc.test', '127.0.0.1').replace('index.html', 'no-such-page');
  const pop = page.waitForEvent('popup'); await page.evaluate(u => { window.open(u, 'x'); }, other); const w = await pop; await w.waitForLoadState();
  await w.evaluate(m => window.opener.postMessage(m, '*'), send); await page.waitForTimeout(500); await w.close();
  check('senders: a window from another origin is ignored', (await got(page)).length === 0 && all() === before);
  const forge = (o, req) => page.evaluate(([m, origin]) => { window.dispatchEvent(new MessageEvent('message', { source: window, origin: origin || location.origin, data: m })); }, [{ nestFilm: 'addon', type: 'pull', req, keys: [] }, o]);
  for (const o of ['https://evil.test', 'null', URL.replace('/index.html', '.evil.test')]) await forge(o, 900002);
  await page.waitForTimeout(400); const none = (await got(page)).length; await forge('', 900003); await page.waitForTimeout(400);
  check('senders: the origin must match exactly', none === 0 && (await got(page)).length === 1, `${none} then ${(await got(page)).length}`);
});

// ---------------- both directions ----------------
await step('edits made on the page', async () => {
  await clear(page); await form(page, 'fsync-a'); await page.fill('#sf-note', 'Edited here'); await submit(page); await shut(page);
  const ready = await until(async () => (await got(page)).some(m => m.type === 'ready'), 3000), a = await rowOf(page, 'fsync-a'), d = doc('film', 'fsync-a');
  check('page edit: it is announced, with a new ts and the drawing kept', ready && a.note === 'Edited here' && a.ts > 1001 && same(d.draw, [LINE]) && d.ord === 1, J(a));
  const st = all(), r = await save(page, { ...a, note: 'Old add-on copy', ts: 2000 }, 1001);
  check('conflict: an edit based on an older copy is sent back to pull again', r.ok === false && r.changed === true && all() === st, J(r));
  const x = await save(page, { ...a, note: 'Newer add-on copy', ts: Date.now() }, a.ts);
  check('conflict: after pulling, the newer edit goes in', x.ok && doc('film', 'fsync-a').note === 'Newer add-on copy');
  const rm = await ask(page, 'remove', { key: K.jv, id: 'fsync-a', seen: a.ts });
  check('conflict: a delete based on an older copy is sent back too', rm.changed === true && !!doc('film', 'fsync-a'));
});

await step('a form open while the add-on saves', async () => {
  const a = await rowOf(page, 'fsync-a'); await form(page, 'fsync-a'); await page.fill('#sf-end', '5:00');
  const r = await save(page, { ...a, note: 'Add-on note', draw: [LINE, LINE], ts: Date.now() }, a.ts);
  await submit(page); await shut(page); const d = doc('film', 'fsync-a');
  check('form: what each side changed is kept', r.ok && d.end === '5:00' && d.note === 'Add-on note' && d.draw.length === 2, J(d));
  const b = await rowOf(page, 'fsync-a'); await form(page, 'fsync-a'); await page.fill('#sf-note', 'Coach wins');
  await save(page, { ...b, note: 'Add-on loses', ts: Date.now() }, b.ts); await submit(page); await shut(page);
  check('form: the same field changed on both sides takes the later save', doc('film', 'fsync-a').note === 'Coach wins');
  const n = await rowOf(page, 'fsync-n1'); await form(page, 'fsync-n1'); await page.fill('#sf-note', 'Too late');
  const rm = await ask(page, 'remove', { key: K.jv, id: 'fsync-n1', seen: n.ts }); await submit(page); await shut(page); await page.waitForTimeout(500);
  check('form: saving a bookmark the add-on deleted meanwhile does not bring it back', rm.ok && doc('film', 'fsync-n1') === null && (await toasts(page)).some(t => /deleted while you were editing/.test(t)), J(await toasts(page)));
});

await step('deletes and Undo', async () => {
  await until(async () => await order(page) === 'fsync-a,fsync-b');
  check('remove: the add-on\'s delete shows on the page', await order(page) === 'fsync-a,fsync-b', await order(page));
  const again = await ask(page, 'remove', { key: K.jv, id: 'fsync-n1', seen: 1 }), back = await save(page, { id: 'fsync-n1', t: '12:34', ts: Date.now() }, 123);
  check('remove: repeating it is fine; a copy that was known here cannot come back', again.ok === true && back.changed === true && doc('film', 'fsync-n1') === null, J([again, back]));
  const before = doc('film', 'fsync-a'); await clear(page); await del(page, 'fsync-a');
  await until(async () => (await got(page)).some(m => m.type === 'ready'), 3000);
  const gone = !(await rowOf(page, 'fsync-a')), late = await save(page, { id: 'fsync-a', t: '4:35', ts: Date.now() }, before.ts);
  check('page delete: it is announced, and the add-on cannot put it back', gone && late.changed === true && doc('film', 'fsync-a') === null);
  await undo(page); const d = doc('film', 'fsync-a'), r = await rowOf(page, 'fsync-a');
  check('page Undo: the bookmark is back whole, as its newest edit', same(without(d, 'ts'), without(before, 'ts')) && d.ts > before.ts && r?.ts === d.ts && r.draw.length === 2, J(d));
  const rm = await ask(page, 'remove', { key: K.jv, id: 'fsync-a', seen: before.ts });
  check('page Undo: a delete from before it no longer counts', rm.changed === true && !!doc('film', 'fsync-a'));
  const v = await ask(page, 'remove', { key: K.jv, id: 'fsync-v', seen: 1003 });
  check('remove: another game\'s bookmark is left alone', !!doc('film', 'fsync-v'), J(v));
  put('film', 'fsync-x', mark('event', 'fsync-jv', 'JV', '7:00', 50)); await until(async () => !!(await rowOf(page, 'fsync-x')));
  await page.route('**/rest/v1/docs?select=data%2Cupdated_at*', async rt => { await new Promise(r => setTimeout(r, 300)); await rt.continue(); });
  sql(`update docs set data = data || '{"note":"Newer elsewhere","ts":60}', updated_at = now() where id='fsync-x'`);
  const rx = await ask(page, 'remove', { key: K.jv, id: 'fsync-x', seen: 50 }); await page.unroute('**/rest/v1/docs?select=data%2Cupdated_at*');
  check('remove: the server\'s copy is looked at first, so a newer edit from elsewhere is not deleted', rx.changed === true && doc('film', 'fsync-x')?.note === 'Newer elsewhere', J(rx));
  await ask(page, 'remove', { key: K.jv, id: 'fsync-x', seen: 60 });
});

// ---------------- failed saves ----------------
await step('failed saves', async () => {
  const st = all(), row = { id: 'fsync-net', t: '3:00', note: 'Net', ts: Date.now() }, writes = r => ['POST', 'PATCH', 'DELETE'].includes(r.request().method());
  await page.route('**/rest/v1/docs*', r => writes(r) ? r.abort() : r.continue());
  const f1 = await save(page, row, null), a = await rowOf(page, 'fsync-a'), f2 = await ask(page, 'remove', { key: K.jv, id: 'fsync-a', seen: a.ts });
  check('failed: without the network a save and a delete say try later', f1.ok === false && !f1.refused && !f1.changed && f2.ok === false && !f2.refused && !f2.changed && all() === st, J([f1, f2]));
  check('failed: the page does not show the bookmark as saved', !(await rowOf(page, 'fsync-net')) && !!(await rowOf(page, 'fsync-a')));
  await page.unroute('**/rest/v1/docs*');
  const ok = await save(page, row, null);
  check('failed: the retry goes in once', ok.ok && doc('film', 'fsync-net')?.note === 'Net');
  await page.route('**/rest/v1/docs*', async r => { if (!writes(r)) return r.continue(); await r.fetch(); await r.abort(); });
  const edit = { ...row, note: 'Net 2', ts: Date.now() }, l1 = await save(page, edit, row.ts); await page.unroute('**/rest/v1/docs*');
  const stored = doc('film', 'fsync-net').note === 'Net 2'; await page.waitForTimeout(600); const l2 = await save(page, edit, row.ts);
  check('failed: a save that arrived but whose answer was lost is recognised on the retry', l1.ok === false && stored && l2.ok === true && l2.ts === edit.ts, J([l1, l2]));
  const many = await page.evaluate(([k]) => Promise.all([1, 2, 3].map(n => window.__fa.ask('save', { key: k, row: { id: 'fsync-m' + n, t: n + ':00', ts: 1 }, seen: null }))), [K.jv]);
  check('many at once: all are saved', many.every(r => r.ok) && [1, 2, 3].every(n => doc('film', 'fsync-m' + n)));
  const two = await page.evaluate(([k]) => Promise.all(['A', 'B'].map(n => window.__fa.ask('save', { key: k, row: { id: 'fsync-m1', t: '1:00', note: n, ts: Date.now() }, seen: 1 }))), [K.jv]);
  check('many at once: of two edits of the same copy, the second is sent back', two[0].ok && two[1].changed === true && doc('film', 'fsync-m1').note === 'A', J(two));
});

await step('a reload that a save overtakes', async () => {
  // The page reads everything again when it gets the focus after a while. Hold that read until a bookmark has been saved.
  let n = 0, free; const held = new Promise(r => { free = r; });
  await page.route('**/rest/v1/docs?select=coll*', async r => { if (n++) return r.continue(); const a = await r.fetch(); await held; await r.fulfill({ response: a }); });
  await page.evaluate(() => { const d = Date.now; Date.now = () => d() + 120000; window.dispatchEvent(new Event('focus')); Date.now = d; });
  await until(() => n > 0);
  const s = await save(page, { id: 'fsync-race', t: '8:00', ts: Date.now() }, null); await page.waitForTimeout(700); free();
  const seen = []; for (let i = 0; i < 15; i++) { seen.push(!!(await rowOf(page, 'fsync-race'))); await page.waitForTimeout(100); }
  await page.unroute('**/rest/v1/docs?select=coll*');
  check('reload: a bookmark saved while the page was reading again never goes missing from a pull', n > 1 && s.ok && seen.every(Boolean), `${n} reads, ${seen.filter(x => !x).length} misses`);
});

await step('a reload never brings back an older copy', async () => {
  // The page reads again up to three times when something overtakes it. Here every read is overtaken, so the last one has to be merged.
  const title = t => "Boys Freshman vs " + t + " 3/12/2031", shown = async () => (await ask(page, 'pull', { keys: [K.none], pages: { [K.none]: title('Zebras') } })).games[K.none].choices.some(c => /Zebras/.test(c.label));
  const was = doc('events', 'fsync-free'), seen = {}; for (const id of ['fsync-l1', 'fsync-l2', 'fsync-l3']) seen[id] = (await save(page, { id, t: '8:30', note: 'old', ts: Date.now() }, null)).ts;
  await page.waitForTimeout(1000); const gates = [];
  await page.route('**/rest/v1/docs?select=coll*', async r => { const a = await r.fetch(); await new Promise(f => gates.push(f)); await r.fulfill({ response: a }); });
  await page.evaluate(() => { const d = Date.now; Date.now = () => d() + 240000; window.dispatchEvent(new Event('focus')); Date.now = d; });
  const out = [];
  for (let i = 0; i < 4; i++) {
    out.push(await until(() => gates.length > i));
    const s = await save(page, { id: 'fsync-l1', t: '8:30', note: 'new ' + i, ts: Date.now() }, seen['fsync-l1']); out.push(s.ok); seen['fsync-l1'] = s.ts;
    if (i === 3) { out.push((await save(page, { id: 'fsync-l4', t: '8:40', note: 'new', ts: Date.now() }, null)).ok, (await ask(page, 'remove', { key: K.jv, id: 'fsync-l2', seen: seen['fsync-l2'] })).ok);
      put('events', 'fsync-free', { ...was, title: 'C-Team: vs Zebras' }); out.push(await until(shown)); }
    if (gates[i]) gates[i]();
  }
  await page.waitForTimeout(1500); await page.unroute('**/rest/v1/docs?select=coll*'); const rows = (await pull1(page)).rows.filter(r => /^fsync-l/.test(r.id)).map(r => r.id.slice(-2) + ' ' + r.note).sort().join();
  check('reload: overtaken every time, it puts back no edited, new or deleted bookmark', out.every(Boolean) && rows === 'l1 new 3,l3 old,l4 new', J([out, rows]));
  check("reload: nor someone else's change to a game", await shown());
  put('events', 'fsync-free', was); await until(async () => !(await shown())); for (const id of ['fsync-l1', 'fsync-l3', 'fsync-l4']) await ask(page, 'remove', { key: K.jv, id, seen: (await rowOf(page, id)).ts });
});

// ---------------- linking ----------------
await step('link a film', async () => {
  const ref = { kind: 'event', id: 'fsync-free' }, url = NF + K.free, before = all();
  const bad = { http: url.replace('https', 'http'), host: url.replace('www.', ''), 'host end': url.replace('.com', '.com.evil.test'), user: url.replace('www.', 'x@www.'), port: url.replace('.com', '.com:444'), query: url + '?a=1', hash: url + '#x', slash: url + '/', path: url.replace('/events/', '/live/'), deeper: url.replace('/events/', '/x/events/'), dots: NF + '../' + K.free,
    'other key': NF + K.none, script: 'javascript:alert(1)//' + K.free, space: ' ' + url, newline: url + '\n', type: { href: url }, long: url.replace('cedar', 'c'.repeat(400)) };
  const wrong = []; for (const [n, u] of Object.entries(bad)) { const r = await ask(page, 'link', { key: K.free, url: u, ref }); if (r.refused !== true) wrong.push(n + ' ' + J(r)); }
  check(`link: ${Object.keys(bad).length} addresses that are not a clean NFHS game page are refused`, !wrong.length, wrong.join('; '));
  const refs = []; for (const r of [null, 'event|fsync-free', { kind: 'player', id: 'x' }, { kind: 'event', id: 'fsync-zz' }, { kind: 'game', id: 'fsync-free' }, { kind: 'event', id: '__proto__' }]) refs.push(await ask(page, 'link', { key: K.free, url, ref: r }));
  check('link: only a game on the schedule', refs.every(r => r.refused === true) && all() === before, J(refs));
  await clear(page); const ok = await ask(page, 'link', { key: K.free, url, ref }), d = doc('events', 'fsync-free');
  check('link: one request saves the address and nothing else', ok.ok === true && same(d, { ...FIX.find(x => x[1] === 'fsync-free')[2], watch: url }), J(d));
  check('link: it is announced and the film is linked', await until(async () => (await got(page)).some(m => m.type === 'ready'), 3000) && (await pull1(page, K.free)).ref === 'event|fsync-free');
  const twice = await ask(page, 'link', { key: K.free, url, ref }), elsewhere = await ask(page, 'link', { key: K.free, url, ref: { kind: 'game', id: 'fsync-vfree' } });
  check('link: repeating it is fine; a film already on another game is not linked twice', twice.ok === true && elsewhere.changed === true && !doc('games', 'fsync-vfree').watch, J([twice, elsewhere]));
  const u2 = NF + K.none, r2 = { kind: 'event', id: 'fsync-other' }, tries = []; for (const x of [undefined, true, '', NF + K.jv]) tries.push(await ask(page, 'link', { key: K.none, url: u2, ref: r2, replace: x }));
  check('link: another film on that game stays without an explicit replace naming it', tries.every(r => r.changed === true) && doc('events', 'fsync-other').watch === NF + K.other, J(tries));
  const rep = await ask(page, 'link', { key: K.none, url: u2, ref: r2, replace: NF + K.other });
  check('link: naming the link being replaced replaces it', rep.ok === true && doc('events', 'fsync-other').watch === u2);
  // a game's form opened before the link
  await go(page, 'calendar/' + DAY); await page.waitForTimeout(400);
  await page.evaluate(() => { const b = document.createElement('button'); b.dataset.act = 'editGame'; b.dataset.id = 'fsync-vfree'; document.body.appendChild(b); b.click(); b.remove(); }); await page.waitForSelector('#sheetform');
  const g = await ask(page, 'link', { key: 'gamfsync0009', url: NF + 'gamfsync0009', ref: { kind: 'game', id: 'fsync-vfree' } });
  await submit(page); await page.waitForTimeout(1200);
  check('link: a varsity game; a form opened before it cannot take the link off again', g.ok && doc('games', 'fsync-vfree').watch === NF + 'gamfsync0009', J(doc('games', 'fsync-vfree')));
  if (await page.locator('#sheetform').count()) { await page.locator('#sheetroot button', { hasText: /^Cancel$/ }).click(); await shut(page); }
});

await step('a film moved to another game', async () => {
  const s0 = await save(page, { id: 'fsync-mv', t: '2:00', note: 'Moves', ts: 100 }, null, K.swap), copy = await save(page, { id: 'fsync-mv', t: '2:00', note: 'Moves', ts: 100 }, null, K.free);
  check('move: the same id used under another film does not pull the bookmark out of its game', s0.ok && copy.refused === true && doc('film', 'fsync-mv').ref.id === 'fsync-swap', J(copy));
  sql(`update docs set data = data - 'watch', updated_at = now() where id='fsync-swap'`); sql(`update docs set data = data || '{"watch":"${NF + K.swap}"}', updated_at = now() where id='fsync-far'`);
  await until(async () => (await pull1(page, K.swap)).ref === 'event|fsync-far');
  const m = await save(page, { id: 'fsync-mv', t: '2:00', note: 'Moves', ts: 100 }, null, K.swap), d = doc('film', 'fsync-mv');
  check('move: when the link moves to the right game the bookmark follows', m.ok && d.ref.id === 'fsync-far' && d.level === 'C' && d.note === 'Moves', J([m, d]));
});

// ---------------- a whole add-on on two computers ----------------
let two;
await step('two computers', async () => {
  two = await browser.newContext({ viewport: { width: 1280, height: 900 } }); await two.addInitScript(addon);
  const p2 = await two.newPage(); p2.on('pageerror', e => errors.push('second: ' + e.message)); await login(p2, 'admin'); await watchToasts(p2);
  await p2.evaluate(() => window.__fa.hello()); await p2.waitForTimeout(300);
  await go(page, 'film-e-fsync-quiet'); await go(p2, 'film-e-fsync-quiet');
  for (const p of [page, p2]) { await p.evaluate(k => window.__fa.follow(k), K.quiet); check(`two: ${p === page ? 'the coach' : 'the admin'} is answered`, await hello(p)); }
  const rows = p => p.evaluate(() => window.__fa.me.rows), agree = (fn, ms = 8000) => until(async () => { const [a, b] = [await rows(page), await rows(p2)]; return same(a, b) && fn(a); }, ms), mine = (p, fn, ...a) => p.evaluate(([f, x]) => window.__fa.me[f](...x), [fn, a]);
  await mine(page, 'edit', 'fsync-q1', { t: '1:00', note: 'One', draw: [LINE] }); await mine(p2, 'edit', 'fsync-q2', { t: '2:00', note: 'Two' });
  check('two: each computer gets the other\'s bookmark', await agree(a => a['fsync-q1']?.draw && a['fsync-q2']?.note === 'Two'), J([await rows(page), await rows(p2)]));
  await Promise.all([mine(page, 'edit', 'fsync-q1', { note: 'Coach' }), mine(p2, 'edit', 'fsync-q1', { note: 'Admin' })]);
  check('two: edits of one bookmark at the same moment settle on one of them everywhere', await agree(a => ['Coach', 'Admin'].includes(a['fsync-q1'].note) && a['fsync-q1'].note === doc('film', 'fsync-q1').note), J([await rows(page), await rows(p2)]));
  await until(async () => await order(p2) === 'fsync-q1,fsync-q2');
  await form(p2, 'fsync-q2'); await p2.fill('#sf-note', 'From the page'); await submit(p2); await shut(p2);
  check('two: an edit on the page reaches both add-ons', await agree(a => a['fsync-q2'].note === 'From the page'));
  await del(p2, 'fsync-q1');
  check('two: a delete on the page reaches both add-ons', await agree(a => !a['fsync-q1']));
  await undo(p2);
  check('two: so does its Undo, drawing included', await agree(a => a['fsync-q1']?.draw?.length === 1) && !!doc('film', 'fsync-q1'));
  await mine(page, 'del', 'fsync-q1');
  check('two: a delete in one add-on reaches the page and the other', await agree(a => !a['fsync-q1']) && doc('film', 'fsync-q1') === null && await until(async () => await order(p2) === 'fsync-q2'), await order(p2));
  // the admin brings it back from the change log
  await go(p2, 'admin'); await p2.getByText(/^Change log$/).first().click(); await p2.waitForSelector('[data-act="admRestore"]');
  const row = p2.locator('.logrow', { hasText: 'Bookmark at 1:00' }).first(); await row.locator('[data-act="admRestore"]').click(); await p2.click('#cfm-go');
  check('two: an add-on that deleted it takes it back when an admin restores it from the change log', await agree(a => !!a['fsync-q1']), J([await rows(page), await rows(p2)]));
  await page.waitForTimeout(1500);
  const count = () => Promise.all([page, p2].map(p => p.evaluate(() => window.__fa.sent + window.__fa.got.length))), st = all(), c0 = await count(); let req = 0;
  const on = r => { if (/\/rest\/v1\/docs/.test(r.url())) req++; }; page.on('request', on); p2.on('request', on);
  await page.waitForTimeout(6000); page.off('request', on); p2.off('request', on);
  check('two: then it is quiet. No messages, no reads, no writes', same(c0, await count()) && req === 0 && all() === st, `${c0} then ${await count()}, ${req} requests`);
  heard.push(...await got(p2));
});

await step('reload and sign out', async () => {
  heard.push(...await got(page)); await reload(page); await page.waitForTimeout(500);
  check('reload: quiet again until the next hello', (await got(page)).length === 0 && await hello(page));
  await page.click('[data-act="signout"]'); await page.waitForSelector('[data-lgu="coach"]');
  check('sign out: the add-on is told once', await until(async () => (await got(page)).filter(m => m.type === 'off').length === 1, 3000), J(await got(page)));
  const n = (await got(page)).length, st = all(), out = []; for (const [t, m] of ASKS) out.push(await ask(page, t, m, 1000)); await page.evaluate(() => window.__fa.hello()); await page.waitForTimeout(400);
  check('sign out: after that nothing is answered or sent', out.every(x => x === 'silence') && (await got(page)).length === n && all() === st);
  heard.push(...await got(page));
  check('nothing the page ever sent holds a login or token', heard.length > 20 && !/eyJ[A-Za-z0-9_-]{10}|access_token|refresh_token|sb_publishable|@/.test(J(heard)), `${heard.length} messages`);
});

check('no page errors', !errors.length, errors.slice(0, 3).join(' | '));
await browser.close();
wipe();
done();
