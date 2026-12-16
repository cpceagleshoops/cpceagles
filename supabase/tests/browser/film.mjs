// Game Film: the coach's game list, bookmarks, ordering and presentation; its entry points and deletes; the change log;
// and that players get none of it, on the page or from the database. Scouting clips share the reorder code, so they are here too.
import { open, login, loginPlayer, reload, go, sql, doc, reset, toasts, showAllLevels, checker, API_URL, PUBLISHABLE_KEY } from './lib.mjs';

const { check, step, done } = checker();
reset();

// ---------------- fixture ----------------
// Dates count from today in Pacific time, as the page does, because the game list depends on what has been played.
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
const day = n => new Date(Date.parse(today + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const short = ymd => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const DRAW = { v: 1, shapes: [{ type: 'arrow', pts: [[0.1, 0.2], [0.5, 0.6]], color: '#f00' }] };
const game = (opp, n, more = {}) => ({ opp, date: day(n), time: '19:00', site: 'home', home: true, lg: false, ...more });
const event = (team, title, n, more = {}) => ({ kind: 'game', who: 'all', teams: [team], title, date: day(n), start: '18:30', end: '20:00', ...more });
const mark = (kind, id, level, t, ts, more = {}) => ({ ref: { kind, id }, level, t, author: 'coach', ts, ...more });
const FIX = [
  ['opps', 'bl', { name: 'Blaine' }], ['opps', 'li', { name: 'Lions' }], ['opps', 'me', { name: 'Meridian' }], ['opps', 'ze', { name: 'Zebras' }],
  ['players', 'p1', { first: 'Test', last: 'Player', no: '4', level: 'V' }],
  ['games', 'gbox', game('bl', -10, { us: 61, them: 55 })],
  ['statgames', day(-10), { lines: [{ id: 'p1', min: 20, pts: 12, reb: 3, ast: 2, stl: 1, blk: 0, to: 1, fgm: 5, fga: 9, tpm: 1, tpa: 3, ftm: 1, fta: 2, pf: 2, pm: 6 }] }],
  ['games', 'gzeb', game('ze', -7, { us: 50, them: 41 })],
  ['games', 'glink', game('me', -5, { us: 40, them: 52, site: 'away', home: false, watch: 'https://www.nfhsnetwork.com/events/cpc/gamfilmglink' })],
  ['games', 'gcan', game('li', -3, { cancelled: true })],
  ['games', 'gtoday', game('li', 0)],
  ['games', 'gfut', game('me', 4)],
  ['events', 'jpast', event('JV', 'JV: CPC @ Lions', -6, { us: 44, them: 39 })],
  ['events', 'jcan', event('JV', 'JV: vs Tigers', -2, { cancelled: true })],
  ['events', 'jtoday', event('JV', 'JV: vs Bears', 0)],
  ['events', 'jfut', event('JV', 'JV: vs Hawks', 3)],
  ['events', 'cpast', event('C', 'C-Team: vs Lions', -4)],
  ['events', 'prac', { ...event('V', 'Practice', -1), kind: 'practice' }],
  ['film', 'fa', mark('game', 'gbox', 'V', '4:35', 1001, { end: '4:50', period: '1', clock: '0:25', us: 5, them: 8, cat: 'off', note: 'Back cut is open', clip: 'https://example.test/clip/fa' })],
  ['film', 'fb', mark('game', 'gbox', 'V', '20:10', 1002, { period: '2', clock: '6:02', cat: 'def', note: 'Late help', draw: DRAW, zz_extra: { keep: ['me', 7] } })],
  ['film', 'fc', mark('game', 'gbox', 'V', '1:05:30', 1003, { note: 'Press break' })],
  ['film', 'fj', mark('event', 'jpast', 'JV', '9:00', 1004, { note: 'JV zone' })],
  ['film', 'fz1', mark('game', 'gzeb', 'V', '2:00', 1005)], ['film', 'fz2', mark('game', 'gzeb', 'V', '3:00', 1006)],
  ['clips', 'c1', { opp: 'bl', label: 'First clip', t: '1:00', author: 'coach', ts: 1 }],
  ['clips', 'c2', { opp: 'bl', label: 'Second clip', t: '2:00', author: 'coach', ts: 2 }],
  ['clips', 'c3', { opp: 'bl', label: 'Third clip', t: '3:00', author: 'coach', ts: 3 }],
];
sql(`delete from arbiter_sync_flags where true; delete from arbiter_sync_links where true; delete from docs where true;
insert into docs (coll, id, data) values ${FIX.map(([c, id, d]) => `('${c}','${id}','${JSON.stringify(d).replace(/'/g, "''")}')`).join(',')};`);

// ---------------- helpers ----------------
// jsonb reorders keys, so documents are compared with sorted keys.
const canon = x => Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canon(x[k])])) : x;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const without = (o, ...ks) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !ks.includes(k)));
// The same bookmark with a later ts, which every edit sets. Undo of a delete counts as an edit too; other documents come back exactly.
const newer = (now, was) => !!now && same(without(now, 'ts'), without(was, 'ts')) && now.ts > was.ts;
const undone = (now, was) => was.ref ? newer(now, was) : same(now, was);
const marksOf = id => { const r = sql(`select json_build_object('id', id, 'data', data) from docs where coll='film' and data->'ref'->>'id'='${id}' order by id`); return r ? r.split('\n').map(l => JSON.parse(l)) : []; };
const count = (coll = 'film') => +sql(`select count(*) from docs where coll='${coll}'`);
const ords = (coll, ids) => ids.map(i => (doc(coll, i) || {}).ord);
const hash = page => page.evaluate(() => location.hash);
const text = (page, sel) => page.evaluate(s => { const e = document.querySelector(s); return e ? e.innerText.replace(/\s+/g, ' ').trim() : null; }, sel);
// Each row's number, shown and in its buttons' labels, is its place in the list.
const checkNums = async (page, when, ids) => { const got = await page.evaluate(() => [...document.querySelectorAll('.filmlist .clip')].map(c => [c.dataset.id, c.querySelector('.fbn b').textContent, ...new Set([...c.querySelectorAll('[aria-label]')].map(e => (e.getAttribute('aria-label').match(/bookmark (\d+)/) || [])[1]))].join(':')));
  check('number: ' + when, got.join() === ids.map((id, i) => [id, i + 1, i + 1].join(':')).join(), got.join()); };
const index = page => page.evaluate(() => [...document.querySelectorAll('.filmrow')].map(r => ({
  href: r.querySelector('a.opp').getAttribute('href'), title: r.querySelector('a.opp').textContent.trim(),
  res: (r.querySelector('.gres') || { textContent: '' }).textContent.replace(/\s+/g, ''), n: r.querySelector('.right .chip').textContent.trim() })));
const order = (page, list = '.filmlist') => page.evaluate(s => [...document.querySelectorAll(s + ' .clip[data-id]')].map(c => c.dataset.id), list);
const focused = page => page.evaluate(() => { const a = document.activeElement; return a ? { id: a.id, act: a.dataset.act || '', cls: a.className, row: (a.closest('.clip') || { dataset: {} }).dataset.id || '' } : null; });
const watchBtn = page => page.evaluate(() => { const a = document.querySelector('.head .row a.btn.gold'); return a && { label: a.textContent.trim(), href: a.href }; });
const filmLinks = page => page.evaluate(() => [...document.querySelectorAll('a,button')].filter(e => /Review game film/.test(e.textContent)).map(e => e.getAttribute('href') || e.dataset.act));
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await new Promise(r => setTimeout(r, 150)); } };
const NFHS = 'https://www.nfhsnetwork.com/events/cpc/gamfilm'; // + a game's id: its film page, with the film key at the end
// Bookmarks are made by the browser add-on only, so the suite adds one the way the add-on does: by a message to the page.
const addonSave = (page, key, row) => page.evaluate(([k, r]) => new Promise(res => {
  const on = e => { const m = e.data; if (!m || m.nestFilm !== 'page' || m.req !== 1) return; window.removeEventListener('message', on); res(m); };
  window.addEventListener('message', on); setTimeout(() => res(null), 8000);
  window.postMessage({ nestFilm: 'addon', type: 'save', req: 1, key: k, row: r, seen: null }, location.origin);
}), ['gamfilm' + key, row]);
const NOTE = 'Run the lane <b>wide</b> ' + Date.now().toString(36);
const SELECTS = ['period'];
const tagBtn = (page, t) => page.locator(`#sheetform .tagbtn[data-tag="${t}"]`);
const fill = async (page, f) => { for (const [k, v] of Object.entries(f)) if (k === 'tags') for (const t of v) await tagBtn(page, t).click(); else await (SELECTS.includes(k) ? page.selectOption('#sf-' + k, v) : page.fill('#sf-' + k, v)); };
const submit = page => page.click('#sheetroot button.btn.gold');
const saved = page => page.waitForSelector('#sheetform', { state: 'detached', timeout: 8000 });
// Leaves an open sheet without saving, answering "Discard changes?" if it is asked.
const dropSheet = async page => {
  if (!await page.locator('#sheetform').count()) return;
  await page.locator('#sheetroot button', { hasText: /^Cancel$/ }).click(); await page.waitForTimeout(200);
  if (await page.locator('#dc-go').count()) await page.click('#dc-go');
  await saved(page); await page.waitForTimeout(300);
};
const openEvent = async (page, id, n) => { await go(page, 'calendar/' + day(n)); await page.click(`[data-act="editEvent"][data-id="${id}"]`); await page.waitForSelector('#sheetform'); };
// Submits a sheet that must be refused: the message shows, the sheet stays open.
const refused = async (page, msg) => {
  await page.evaluate(() => { window.__toasts.length = 0; document.querySelector('#toast').textContent = ''; });
  await submit(page); await page.waitForTimeout(350);
  const t = await toasts(page), openStill = await page.locator('#sheetform').count() === 1;
  return { ok: openStill && t.some(x => msg.test(x)), got: JSON.stringify(t) + (openStill ? '' : ' (sheet closed)') };
};
const confirmBox = async page => { await page.waitForSelector('#cfm-go'); return page.evaluate(() => ({ title: document.querySelector('#cfm-t').textContent.trim(), body: document.querySelector('#cfm-d').textContent.trim(), impacts: [...document.querySelectorAll('#cfmroot .impacts li')].map(l => l.textContent.trim()) })); };
const undo = async page => { await page.click('#toast .undo', { timeout: 8000 }); await until(async () => (await toasts(page)).at(-1) === 'Restored', 8000); };
const drag = async (page, list, id, overId) => {
  const box = async i => { const b = await page.locator(`${list} .clip[data-id="${i}"] .cliphandle`).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
  await page.locator(`${list} .clip[data-id="${id}"]`).scrollIntoViewIfNeeded();
  const a = await box(id), b = await box(overId);
  await page.mouse.move(a.x, a.y); await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(a.x, a.y + (b.y - a.y) * i / 10 + (b.y > a.y ? 6 : -6));
  await page.mouse.up();
};
// A second client in the page that shares the signed-in session (same storage key).
const asUser = (page, fnBody) => page.evaluate(async ([body, url, key]) => {
  window.__c2 ||= window.supabase.createClient(url, key, { auth: { persistSession: true, autoRefreshToken: false } });
  return await (new Function('c', `return (async()=>{${body}})()`))(window.__c2);
}, [fnBody, API_URL, PUBLISHABLE_KEY]);
// Everything the database sends the page: answers to its reads, and live updates over the socket.
const listen = page => {
  const seen = { reads: 0, filmReads: 0, filmLive: 0, live: 0 }, film = s => /"coll"\s*:\s*"film"/.test(s);
  page.on('response', async r => { if (!/\/rest\/v1\/docs/.test(r.url()) || r.request().method() !== 'GET') return; try { const b = await r.text(); seen.reads++; if (film(b)) seen.filmReads++; } catch (e) { /* page went away */ } });
  page.on('websocket', ws => ws.on('framereceived', f => { const s = String(f.payload); if (/"coll"\s*:/.test(s)) seen.live++; if (film(s)) seen.filmLive++; }));
  return seen;
};
const phone = async (page, fn) => { await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(400); try { await fn(); } finally { await page.setViewportSize({ width: 1280, height: 900 }); await page.waitForTimeout(300); } };
const moreKeys = async page => { await page.click('.tabbar [data-act="more"]'); await page.waitForSelector('#sheetroot .nav'); return page.evaluate(() => [...document.querySelectorAll('#sheetroot .nav a')].map(a => a.dataset.k)); };

// ---------------- coach ----------------
const C = await open();
const page = C.page;
const coachNet = listen(page);
await login(page, 'coach');

await step('coach menu', async () => {
  const rail = await page.evaluate(() => [...document.querySelectorAll('.rail .nav a[href="#film"]')].filter(a => a.offsetParent).map(a => a.textContent.trim()));
  check('menu: the desktop rail has Game Film', rail.length === 1 && rail[0] === 'Game Film', JSON.stringify(rail));
  await page.click('.rail .nav a[href="#film"]'); await page.waitForTimeout(400);
  check('menu: the rail entry opens Game Film', await hash(page) === '#film' && /^Game Film$/i.test(await text(page, 'h1')), await text(page, 'h1'));
  await go(page, 'home');
  await phone(page, async () => {
    const keys = await moreKeys(page);
    check('menu: the phone More sheet has Game Film', keys.filter(k => k === 'film').length === 1, keys.join(','));
    await page.click('#sheetroot .nav a[data-k="film"]'); await page.waitForTimeout(700);
    check('menu: the More entry opens Game Film', await hash(page) === '#film' && /^Game Film$/i.test(await text(page, 'h1')) && await page.locator('#sheetroot .sheet').count() === 0, await hash(page));
  });
});

await step('game list', async () => {
  const on = () => page.evaluate(() => [...document.querySelectorAll('.schtabs a[aria-pressed="true"]')].map(a => a.dataset.lv).join());
  const show = rows => JSON.stringify(rows.map(r => [r.href, r.title, r.res, r.n]));
  await go(page, 'film');
  let L = await index(page); let head = await text(page, '.head p');
  check('list: Varsity shows today and past games, newest first, and no cancelled or future game', await on() === 'V' && L.map(r => r.href).join() === '#film-g-gtoday,#film-g-glink,#film-g-gzeb,#film-g-gbox', show(L));
  check('list: opponents and results', L.map(r => r.title).join() === 'vs Lions,@ Meridian,vs Zebras,vs Blaine' && L.map(r => r.res).join() === ',L40–52,W50–41,W61–55', show(L));
  check('list: bookmark counts per game and in total', L.map(r => r.n).join() === 'No bookmarks,No bookmarks,2 bookmarks,3 bookmarks' && /4 games · 5 bookmarks/.test(head), head);
  await page.click('.schtabs a[data-lv="JV"]'); await page.waitForTimeout(400);
  L = await index(page); head = await text(page, '.head p');
  check('list: JV filter', await hash(page) === '#film/jv' && await on() === 'JV' && L.map(r => r.href).join() === '#film-e-jtoday,#film-e-jpast' && L[1].res === 'W44–39' && L[1].n === '1 bookmark' && /^JV · 2 games · 1 bookmark$/.test(head), head + ' ' + show(L));
  await page.click('.schtabs a[data-lv="C"]'); await page.waitForTimeout(400);
  L = await index(page);
  check('list: C-Team filter', await hash(page) === '#film/c' && await on() === 'C' && L.map(r => r.href).join() === '#film-e-cpast' && L[0].res === '' && L[0].n === 'No bookmarks', show(L));
  await go(page, 'home'); await reload(page); await go(page, 'film');
  check('list: the level is remembered across a reload', await on() === 'C' && (await index(page)).length === 1, 'level ' + await on());
  await page.click('.schtabs a[data-lv="V"]'); await page.waitForTimeout(400);
  check('list: back to Varsity', await on() === 'V' && (await index(page)).length === 4);
});

await step('review screen', async () => {
  await page.click('.filmrow a[href="#film-g-gbox"]'); await page.waitForTimeout(500);
  const h = await text(page, '.head'), row = await text(page, '.filmlist .clip[data-id="fa"]');
  check('review: a varsity game, with its result and bookmarks in film-time order', /Varsity ·/i.test(h) && /vs Blaine W 61–55/i.test(h) && (await order(page)).join() === 'fa,fb,fc', h + ' ' + (await order(page)).join());
  check('review: a bookmark row shows time, end, category, scoreboard and note', /4:35/.test(row) && /to 4:50/.test(row) && /Offense/i.test(row) && /Q1 0:25 · 5–8/.test(row) && /Back cut is open/.test(row), row);
  await checkNums(page, 'rows are numbered in film-time order, on screen and for a screen reader', ['fa', 'fb', 'fc']);
  const plays = await page.evaluate(() => [...document.querySelectorAll('.filmlist .clip')].map(c => (c.querySelector('a.playic') || {}).href || '-'));
  check('review: only a bookmark with a clip link has a play button', plays.join() === 'https://example.test/clip/fa,-,-', plays.join());
  let w = await watchBtn(page);
  check('review: without a saved film link the button reads "Watch on NFHS" and the shortcut shows', w.label === 'Watch on NFHS' && /nfhsnetwork\.com\/schools\//.test(w.href) && await page.locator('.linkbtn', { hasText: "Add this game's film link" }).count() === 1, JSON.stringify(w));
  await go(page, 'film-g-glink'); w = await watchBtn(page);
  check('review: with a saved film link the button reads "Watch game film" and the shortcut is gone', w.label === 'Watch game film' && w.href === NFHS + 'glink' && await page.locator('.linkbtn').count() === 0, JSON.stringify(w));
  const em = await page.evaluate(() => { const e = document.querySelector('.card .empty'), a = e.querySelector('a'); return { t: e.textContent, links: e.querySelectorAll('a').length, label: a && a.textContent, href: a && a.href }; });
  check('review: without bookmarks it says the add-on makes them, with the NFHS link', /No bookmarks yet/.test(em.t) && /NFHS page with the Game Film add-on/.test(em.t) && em.links === 1 && em.label === 'Watch on NFHS' && em.href === NFHS + 'glink', JSON.stringify(em));
  await go(page, 'film-e-jpast'); const j = await text(page, '.head');
  check('review: a JV game', /JV ·/i.test(j) && /@ Lions W 44–39/i.test(j) && (await order(page)).join() === 'fj' && await page.locator('.cliphandle').count() === 0, j);
  await go(page, 'film-e-cpast'); const c = await text(page, '.head');
  check('review: a C-Team game without bookmarks or a film link has no Present, no link in the message, and no way to add one here', /C-Team ·/i.test(c) && /vs Lions/i.test(c) && /No bookmarks yet/.test(await text(page, 'main .empty, .empty')) && await page.locator('.card .empty a').count() === 0 && !/Add bookmark/i.test(await page.evaluate(() => document.querySelector('main').innerText)) && await page.locator('[data-act="filmPresent"]').count() === 0, c);
  await go(page, 'film-g-nosuch');
  check('review: an unknown game says so', /Game not found/i.test(await page.evaluate(() => document.body.innerText)));
});

await step('film link', async () => {
  await go(page, 'film-g-gzeb');
  await page.click('.linkbtn[data-act="editGame"]'); await page.waitForSelector('#sheetform');
  check("film link: the shortcut opens the varsity game's edit sheet", /^Edit game$/i.test(await text(page, '#sh-title')) && await page.locator('#sf-watch').isVisible());
  await page.fill('#sf-watch', 'https://example.test/film/gzeb'); await submit(page); await saved(page); await page.waitForTimeout(400);
  let w = await watchBtn(page);
  check('film link: saving it there changes the watch button', doc('games', 'gzeb').watch === 'https://example.test/film/gzeb' && w.label === 'Watch game film' && w.href === 'https://example.test/film/gzeb' && await hash(page) === '#film-g-gzeb', JSON.stringify(w));
  for (const [id, lv] of [['jpast', 'JV'], ['cpast', 'C-Team']]) {
    const before = doc('events', id);
    await go(page, 'film-e-' + id);
    await page.click('.linkbtn[data-act="editEvent"]'); await page.waitForSelector('#sheetform');
    const r = [];
    for (const bad of ['example.test/film', 'javascript:alert(1)', 'https://exa mple.test/x']) { await page.fill('#sf-watch', bad); r.push(await refused(page, /Watch link must start with https/)); }
    check(`film link: a ${lv} game event refuses a bad watch link`, r.every(x => x.ok) && same(doc('events', id), before), r.map(x => x.got).join(' '));
    await page.fill('#sf-watch', NFHS + id); await submit(page); await saved(page); await page.waitForTimeout(400);
    w = await watchBtn(page); const d = doc('events', id);
    check(`film link: a ${lv} game event saves its watch link and keeps its score`, d.watch === NFHS + id && (d.us ?? null) === (before.us ?? null) && (d.them ?? null) === (before.them ?? null) && w.label === 'Watch game film' && w.href === d.watch, JSON.stringify(d));
  }
  await openEvent(page, 'prac', -1).catch(async () => { await showAllLevels(page); await openEvent(page, 'prac', -1); });
  check('film link: a practice has no watch field', await page.locator('#sf-watch').isHidden());
  await dropSheet(page);
});

await step('a bookmark opens its film', async () => {
  const film = NFHS + 'open?from=share', rows = { 'fo a#1': ['2:00', 1, { note: 'Skip pass', end: '2:10', clip: 'https://example.test/clip/fo' }], fo2: ['3:00', 2, { note: 'Box out' }] };
  sql(`insert into docs (coll, id, data) values ${[['events', 'jopen', event('JV', 'JV: vs Cranes', -1, { watch: film + '#old' })], ['events', 'jelse', event('JV', 'JV: vs Wrens', -1, { watch: 'https://example.test/film' })], ['film', 'fo3', mark('event', 'jelse', 'JV', '1:00', 1)],
    ...Object.entries(rows).map(([id, [t, ts, x]]) => ['film', id, mark('event', 'jopen', 'JV', t, ts, x)])].map(([c, id, d]) => `('${c}','${id}','${JSON.stringify(d)}')`).join(',')}`);
  const links = () => page.evaluate(() => [...document.querySelectorAll('.filmlist .clip')].map(c => { const a = c.querySelector('.fbgo a'); return a ? [a.getAttribute('href'), a.getAttribute('aria-label'), a.target, a.rel].join(' ') : '-'; }));
  const hints = () => page.locator('.fbhint').count(), want = [['fo%20a%231', 1, '2:00'], ['fo2', 2, '3:00']].map(([id, n, t]) => `${film}#nest=${id} Watch bookmark ${n} at ${t} on NFHS _blank noopener`);
  await go(page, 'film-e-jelse'); await until(async () => (await order(page)).join() === 'fo3');
  check('open: a film on another site has no row links and no hint', (await links()).join() === '-' && await hints() === 0);
  await go(page, 'film-g-gbox'); check('open: nor has a game without a film link', (await links()).join() === '-,-,-' && await hints() === 0);
  await go(page, 'film-e-jopen'); await until(async () => (await order(page)).length === 2); const got = await links();
  check('open: each row links to the film at its bookmark, keeping the query and replacing the fragment', got.join() === want.join(), got.join());
  check('open: one hint says what the add-on adds', await hints() === 1 && /Opens at that moment if the Game Film add-on is installed/.test(await text(page, '.fbhint')));
  const ctx = page.context(); await ctx.route(/nfhsnetwork\.com|example\.test/, r => r.fulfill({ contentType: 'text/html', body: 'film' }));
  const opens = async (sel, at) => { const [p] = await Promise.all([ctx.waitForEvent('page'), page.click(sel, at)]); await p.waitForLoadState(); const r = [p.url(), await p.evaluate(() => window.opener === null)]; await p.close(); return r.join(' '); };
  const a = '.clip[data-id="fo2"] ', o = [await opens(a + '.ts'), await opens(a + '.fbb', { position: { x: 150, y: 8 }, force: true }), await opens('.clip[data-id="fo a#1"] .playic')];
  check('open: the time and the note area open the film, which gets no handle on this page; Play clip still opens the clip', o.join() === [film + '#nest=fo2 true', film + '#nest=fo2 true', 'https://example.test/clip/fo true'].join(), o.join());
  await page.click(a + '[data-act="editFilm"]'); await page.waitForSelector('#sheetform'); const edit = await page.inputValue('#sf-t') === '3:00' && ctx.pages().length === 1; await dropSheet(page);
  await page.focus(a + '.cliphandle'); await page.keyboard.press('ArrowUp'); const moved = await links(); await until(() => ords('film', ['fo2', 'fo a#1']).join() === '0,1'); await page.waitForTimeout(1500);
  check('open: Edit and reordering work as before, and the link label takes the new number', edit && moved[0] === want[1].replace('bookmark 2', 'bookmark 1') && (await links()).join() === moved.join(), moved.join());
  await page.click('[data-act="filmPresent"]'); await page.waitForSelector('#fpbody .fpwatch'); const now = () => page.evaluate(() => { const e = document.querySelector('#fpbody .fpwatch'); return [e.getAttribute('href'), e.getAttribute('aria-label'), e.target, e.rel].join(' '); });
  const p1 = await now(), po = await opens('.fpwatch'); await page.click('#fpnext'); const p2 = await now(); await page.keyboard.press('Escape'); await page.waitForSelector('.filmpres', { state: 'detached' });
  check('open: Present has the link of the bookmark it shows', [p1, p2].join() === moved.join() && po === film + '#nest=fo2 true', [p1, p2, po].join());
  await ctx.unroute(/nfhsnetwork\.com|example\.test/);
  sql(`delete from docs where (coll='film' or coll='events') and id in ('jopen','jelse','fo3','fo2','fo a#1')`); await page.waitForTimeout(600);
});

await step('a bookmark from the add-on', async () => {
  await go(page, 'film-g-glink');
  const all = { t: '12:34', end: '12:50', period: '2', clock: '3:21', us: 20, them: 18, tags: ['Transition'], note: NOTE, clip: 'https://example.test/clip/new?x=1&y=2' };
  const t0 = Date.now(), r1 = await addonSave(page, 'glink', { id: 'fnew1', ...all, ts: t0 }); await page.waitForTimeout(400);
  const m = marksOf('glink'), d = (m[0] || {}).data || {};
  check('add: every field is saved under the varsity game', r1?.ok === true && m.length === 1 && same(without(d, 'author', 'ts'), { ...all, ref: { kind: 'game', id: 'glink' }, level: 'V' }) && !!d.author && Math.abs(d.ts - t0) < 60000, JSON.stringify(d));
  const row = await text(page, '.filmlist .clip');
  check('add: the row shows it without a reload', /12:34 to 12:50/.test(row) && /Transition/i.test(row) && /Q2 3:21 · 20–18/.test(row) && row.includes(NOTE), row);
  await go(page, 'film-e-cpast');
  await addonSave(page, 'cpast', { id: 'fnew2', t: '1:02:03', end: '', clip: 'https://example.test/clip/c', ts: Date.now() }); await page.waitForTimeout(400);
  const c = (marksOf('cpast')[0] || {}).data || {};
  check('add: a C-Team bookmark points at the event and leaves out blank fields', same(without(c, 'author', 'ts'), { ref: { kind: 'event', id: 'cpast' }, level: 'C', t: '1:02:03', clip: 'https://example.test/clip/c' }), JSON.stringify(c));
});

await step('validation', async () => {
  sql(`insert into docs (coll, id, data) values ('film','ftoday','${JSON.stringify(mark('event', 'jtoday', 'JV', '5:00', 3000))}')`);
  const n = count(), was = doc('film', 'ftoday');
  await go(page, 'film-e-jtoday'); await until(async () => (await order(page)).join() === 'ftoday');
  await page.click('[data-act="editFilm"][data-id="ftoday"]'); await page.waitForSelector('#sheetform');
  const blank = { t: '5:00', end: '', period: '', clock: '', us: '', them: '', note: '', clip: '' };
  const bad = async (name, msg, cases) => {
    const r = [];
    for (const c of cases) { await fill(page, { ...blank, ...c }); r.push({ c: JSON.stringify(c).slice(0, 60), ...await refused(page, msg) }); }
    check('validation: ' + name, r.every(x => x.ok), r.filter(x => !x.ok).map(x => x.c + ' ' + x.got).join(' '));
  };
  await bad('film time is required', /Film time is required/, [{ t: '' }]);
  await bad('film time format', /Film time should look like/, [{ t: 'abc' }, { t: '435' }, { t: '4:5' }, { t: '-4:35' }, { t: '4:35pm' }]);
  await bad('film time minutes and seconds stop at 59', /Film time should look like/, [{ t: '4:60' }, { t: '1:60:00' }, { t: '1:05:75' }]);
  await bad('end format', /End should look like/, [{ end: 'later' }, { end: '5:61' }]);
  await bad('end must be after the start', /End must be after the film time/, [{ end: '4:59' }, { end: '5:00' }, { t: '1:00:00', end: '59:59' }]);
  await bad('game clock format', /Game clock should look like/, [{ clock: '25' }, { clock: '0:75' }]);
  await bad('both scores or neither', /Enter both scores, or leave both blank/, [{ us: '10' }, { them: '10' }]);
  await bad('scores stay within 0 to 200', /must be from 0 to 200/, [{ us: '201', them: '3' }, { us: '3', them: '-1' }]);
  await bad('clip link is https only', /That link doesn't look right/, [{ clip: 'http://example.test/c' }, { clip: 'javascript:alert(1)' }, { clip: 'ftp://example.test/c' }, { clip: 'https://exa mple.test/c' }, { clip: 'nodots' }]);
  await fill(page, { ...blank, note: 'x'.repeat(601) });
  check('validation: typing in the note stops at 600 characters', (await page.inputValue('#sf-note')).length === 600);
  await page.evaluate(() => { document.querySelector('#sf-note').value = 'x'.repeat(601); }); // past the field's own limit
  const long = await refused(page, /Note must be 600 characters or fewer/);
  check('validation: a longer note is refused', long.ok, long.got);
  check('validation: nothing refused was saved', count() === n && same(doc('film', 'ftoday'), was), `${count()} of ${n}`);
  await fill(page, { ...blank, us: '0', them: '0', note: 'x'.repeat(600), clip: 'example.test/clip/c' }); await submit(page); await saved(page);
  const d = (marksOf('jtoday')[0] || {}).data || {};
  check('validation: a 600-character note, a 0–0 score and a clip link without https:// are accepted', d.clip === 'https://example.test/clip/c' && d.us === 0 && d.them === 0 && (d.note || '').length === 600 && d.level === 'JV', JSON.stringify(without(d, 'note')));
});

await step('edit', async () => {
  const before = doc('film', 'fb');
  await go(page, 'film-g-gbox');
  await page.click('[data-act="editFilm"][data-id="fb"]'); await page.waitForSelector('#sheetform');
  const form = await page.evaluate(() => ['t', 'end', 'period', 'clock', 'us', 'them', 'tags', 'note', 'clip'].map(k => document.querySelector('#sf-' + k).value).join('|'));
  check('edit: the sheet opens with the saved values', form === '20:10||2|6:02|||["Defense"]|Late help|', form);
  await fill(page, { note: 'Late help, again', clock: '' }); await submit(page); await saved(page); await page.waitForTimeout(400);
  const d = doc('film', 'fb');
  check('edit: untouched fields survive, with the drawing and a field the form does not know; the old category becomes a tag', newer(d, { ...without(before, 'clock', 'cat'), tags: ['Defense'], note: 'Late help, again' }) && same(d.draw, DRAW) && same(d.zz_extra, { keep: ['me', 7] }), JSON.stringify(d));
  check('edit: the row shows the change', (await toasts(page)).includes('Bookmark saved') && /Late help, again/.test(await text(page, '.filmlist .clip[data-id="fb"]')));
});

await step('delete and Undo', async () => {
  const before = doc('film', 'fb');
  await page.click('[data-act="editFilm"][data-id="fb"]'); await page.waitForSelector('#sheetform');
  await page.click('#sheetroot [data-act="sheetDelete"]');
  let c = await confirmBox(page);
  check('delete: it asks first, naming the bookmark', /Delete this bookmark\?/.test(c.title) && /20:10/.test(c.body) && /Late help, again/.test(c.body) && !!doc('film', 'fb'), JSON.stringify(c));
  await page.locator('#cfmroot button', { hasText: /^Cancel$/ }).click(); await page.waitForTimeout(200);
  check('delete: Cancel keeps it', !!doc('film', 'fb') && await page.locator('#cfmroot').count() === 0);
  await page.click('#sheetroot [data-act="sheetDelete"]'); await page.waitForSelector('#cfm-go'); await page.click('#cfm-go');
  await page.waitForSelector('#toast .undo', { timeout: 8000 });
  const gone = doc('film', 'fb') === null, list = (await order(page)).join();
  check('delete: confirming removes it', gone && list === 'fa,fc', list);
  await checkNums(page, 'the rows close up after a delete', ['fa', 'fc']);
  await undo(page); await page.waitForTimeout(300);
  check('delete: Undo brings it back whole', undone(doc('film', 'fb'), before) && (await order(page)).join() === 'fa,fb,fc', (await order(page)).join());
  await checkNums(page, 'and open again after Undo', ['fa', 'fb', 'fc']);
});

await step('reorder', async () => {
  await go(page, 'film-g-gbox');
  const ids = ['fa', 'fb', 'fc'], timeBtn = () => page.locator('[data-act="filmTimeOrder"]').count();
  check('order: no "Sort by film time" before anything is moved', await timeBtn() === 0 && ords('film', ids).every(o => o === undefined));
  await page.focus('.filmlist .clip[data-id="fa"] .cliphandle'); await page.keyboard.press('ArrowDown');
  await checkNums(page, 'an arrow key renumbers at once', ['fb', 'fa', 'fc']);
  await until(() => ords('film', ids).join() === '1,0,2'); await page.waitForTimeout(1500); // the live echo of the save has landed
  const f = await focused(page);
  check('order: the arrow key moves a bookmark and saves the order', (await order(page)).join() === 'fb,fa,fc' && ords('film', ids).join() === '1,0,2' && (await toasts(page)).includes('Bookmark order saved'), ords('film', ids).join());
  check('order: the handle keeps keyboard focus after the save, for the next arrow key', f.row === 'fa' && /cliphandle/.test(f.cls), JSON.stringify(f));
  await drag(page, '.filmlist', 'fc', 'fb'); await checkNums(page, 'so does dragging', ['fc', 'fb', 'fa']);
  await until(() => ords('film', ids).join() === '2,1,0'); await page.waitForTimeout(400);
  check('order: dragging with the mouse moves a bookmark and saves the order', (await order(page)).join() === 'fc,fb,fa' && ords('film', ids).join() === '2,1,0', (await order(page)).join() + ' ord ' + ords('film', ids).join());
  await reload(page); await go(page, 'film-g-gbox');
  check('order: it holds after a reload', (await order(page)).join() === 'fc,fb,fa' && await timeBtn() === 1, (await order(page)).join());
  await page.click('[data-act="editFilm"][data-id="fa"]'); await page.waitForSelector('#sheetform'); await fill(page, { note: 'Back cut is open' }); await submit(page); await saved(page);
  check('order: saving a bookmark keeps its place', doc('film', 'fa').ord === 2);
  await page.click('[data-act="filmTimeOrder"]');
  await until(() => ids.every(i => !('ord' in doc('film', i)))); await page.waitForTimeout(500);
  check('order: "Sort by film time" clears the manual order', ids.every(i => !('ord' in doc('film', i))) && (await order(page)).join() === 'fa,fb,fc' && await timeBtn() === 0 && (await toasts(page)).includes('Sorted by film time'), (await order(page)).join());
  await checkNums(page, 'and sorting by film time', ids); check('number: none is saved', ids.every(i => !/"(n|no|num|number)":/.test(JSON.stringify(doc('film', i)))));
  check('order: moving and sorting kept the drawing and the unknown field', same(doc('film', 'fb').draw, DRAW) && same(doc('film', 'fb').zz_extra, { keep: ['me', 7] }));
});

await step('bookmarks in the same second', async () => {
  // By ts alone, or by t alone, the order would be another one. eb has an exact time that does not fit its t, so it counts as 5:00.
  const ids = ['ed', 'eb', 'ec', 'ea'], at = { ea: ['5:00', 300.9, 1], eb: ['5:00', 250, 2], ec: ['5:00', 300.25, 3], ed: ['4:59', 299.99, 4] }, exact = () => ids.map(i => doc('film', i)?.ts0).join();
  sql(`insert into docs (coll, id, data) values ${Object.entries(at).map(([id, [t, ts0, ts]]) => `('film','${id}','${JSON.stringify(mark('game', 'gtoday', 'V', t, ts, { ts0 }))}')`).join(',')}`);
  await go(page, 'film-g-gtoday'); await until(async () => (await order(page)).length === 4);
  await checkNums(page, 'bookmarks in the same second are in film order', ids);
  await page.focus('.filmlist .clip[data-id="ed"] .cliphandle'); await page.keyboard.press('ArrowDown');
  await until(() => ords('film', ids).join() === '1,0,2,3'); await page.waitForTimeout(1500);
  const moved = (await order(page)).join(), kept = exact();
  await page.click('[data-act="filmTimeOrder"]'); await until(() => ids.every(i => !('ord' in doc('film', i)))); await page.waitForTimeout(500);
  check('exact time: moving a bookmark keeps it', moved === 'eb,ed,ec,ea' && kept === '299.99,250,300.25,300.9', moved + ' ' + kept);
  check('exact time: "Sort by film time" goes by it and keeps it', (await order(page)).join() === ids.join() && exact() === kept, (await order(page)).join() + ' ' + exact());
  sql(`delete from docs where coll='film' and id in ('ea','eb','ec','ed')`); await until(async () => (await order(page)).length === 0);
});

await step('presentation', async () => {
  await go(page, 'film-g-gbox');
  const start = async () => { await page.click('[data-act="filmPresent"]'); await page.waitForSelector('.filmpres #fpbody .fptime'); await page.waitForTimeout(250); };
  const at = () => page.evaluate(() => ({ pos: document.querySelector('#fppos').textContent.trim(), body: document.querySelector('#fpbody').innerText.replace(/\s+/g, ' ').trim(),
    play: (document.querySelector('#fpbody a.fpplay') || {}).href || null, prevOff: document.querySelector('#fpprev').getAttribute('aria-disabled'), nextOff: document.querySelector('#fpnext').getAttribute('aria-disabled') }));
  const closed = async () => { await page.waitForSelector('.filmpres', { state: 'detached', timeout: 4000 }); await page.waitForTimeout(350); const f = await focused(page); return { ok: await hash(page) === '#film-g-gbox' && f.act === 'filmPresent', d: await hash(page) + ' focus ' + JSON.stringify(f) }; };
  await start();
  let s = await at(); const size = await page.evaluate(() => { const r = document.querySelector('.filmpres').getBoundingClientRect(); return [r.width, r.height, innerWidth, innerHeight].map(Math.round).join(); });
  check('present: the first bookmark with time, tag, scoreboard and note', /4:35/.test(s.body) && /to 4:50/.test(s.body) && /Offense/i.test(s.body) && /Q1 0:25 · 5–8/.test(s.body) && /Back cut is open/.test(s.body) && /vs Blaine/i.test(await text(page, '#fp-title')), s.body);
  check('present: it fills the screen and focus starts on Next', size === '1280,900,1280,900' && (await focused(page)).id === 'fpnext', size);
  check('present: position text, with Previous off at the start', s.pos === '1 of 3' && s.prevOff === 'true' && s.nextOff === 'false', JSON.stringify(s));
  check('present: Play clip opens the clip link', s.play === 'https://example.test/clip/fa', String(s.play));
  await page.click('#fpnext'); s = await at();
  check('present: Next moves on, and there is no Play clip without a link', s.pos === '2 of 3' && /20:10/.test(s.body) && s.play === null, JSON.stringify(s));
  await page.click('#fpprev'); s = await at();
  check('present: Previous goes back', s.pos === '1 of 3' && /4:35/.test(s.body), s.pos);
  const seq = []; for (const k of ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft']) { await page.keyboard.press(k); seq.push((await at()).pos[0]); }
  check('present: Left and Right step through and stop at the ends', seq.join('') === '233211', seq.join(''));
  seq.length = 0; for (const k of ['PageDown', 'PageDown', 'PageDown']) { await page.keyboard.press(k); seq.push((await at()).pos[0]); }
  const end = await at(); for (const k of ['PageUp', 'PageUp', 'PageUp']) { await page.keyboard.press(k); seq.push((await at()).pos[0]); }
  check('present: PageDown and PageUp, as a clicker sends them', seq.join('') === '233211' && end.nextOff === 'true' && /1:05:30/.test(end.body), seq.join(''));
  await page.keyboard.press('Escape'); let c = await closed();
  check('present: Escape leaves and focus returns to Present', c.ok, c.d);
  await start(); await page.click('.filmpres [aria-label="Close presentation"]'); c = await closed();
  check('present: Close leaves and focus returns to Present', c.ok, c.d);
  await start(); await page.goBack(); c = await closed();
  check('present: Back leaves, stays on the game, and focus returns to Present', c.ok, c.d);
});

await step('tags in the form', async () => {
  await go(page, 'film-g-gbox'); const before = doc('film', 'fa');
  const form = async id => { await page.click(`[data-act="editFilm"][data-id="${id}"]`); await page.waitForSelector('#sheetform'); };
  const on = () => page.evaluate(() => [...document.querySelectorAll('#sheetform .tagbtn[aria-pressed="true"]')].map(b => b.dataset.tag).join());
  const names = () => page.evaluate(() => [...document.querySelectorAll('#sheetform .tagbtn')].map(b => b.dataset.tag).join());
  const typed = async (t, how = 'Enter') => { await page.fill('#sf-tags-new', t); if (how === 'Enter') await page.press('#sf-tags-new', 'Enter'); else await page.click('#sf-tags-add'); };
  await form('fa');
  check('tags: the form offers the starters, with the old category on', await names() === 'Offense,Defense,Transition,Press,Inbounds,Other' && await on() === 'Offense', await names() + ' on ' + await on());
  const aria = await page.evaluate(() => { const g = document.querySelector('#sf-tags').closest('[role="group"]'); return [document.getElementById(g.getAttribute('aria-labelledby')).textContent, document.querySelector('#sf-tags-new').getAttribute('aria-label'), document.querySelector('#sf-tags-st').getAttribute('role')].join(); });
  check('tags: the group, the box and what was added have names for a screen reader', aria === 'Tags,New tag,status', aria);
  await typed('  Zone   look ');
  check('tags: Enter adds a tag, turns it on and leaves the form open', await on() === 'Offense,Zone look' && await page.inputValue('#sf-tags-new') === '' && await page.textContent('#sf-tags-st') === 'Zone look is on', await on());
  await typed('defense', 'button'); await typed('ZONE LOOK');
  check('tags: a tag typed in other letters is the one already there', await on() === 'Offense,Defense,Zone look' && (await names()).split(',').length === 7, await names());
  await tagBtn(page, 'Offense').focus(); await page.keyboard.press('Space');
  check('tags: the keyboard turns one off', await on() === 'Defense,Zone look', await on());
  const no = []; for (const t of ['a,b', '<b>x', 'x>y']) { await page.evaluate(() => { window.__toasts.length = 0; document.querySelector('#toast').textContent = ''; }); await typed(t); no.push((await toasts(page)).some(x => /without commas or angle brackets/.test(x))); }
  check('tags: commas and angle brackets are refused with a message', no.every(Boolean) && await on() === 'Defense,Zone look', no.join());
  await page.fill('#sf-tags-new', 'x'.repeat(40)); check('tags: typing stops at 24 characters', (await page.inputValue('#sf-tags-new')).length === 24);
  for (const t of ['T3', 'T4', 'T5', 'T6', 'T7', 'T8']) await typed(t);
  await typed('T9'); const nine = await on();
  check('tags: the ninth is refused', nine === 'Defense,Zone look,T3,T4,T5,T6,T7,T8' && (await toasts(page)).some(x => /Up to 8 tags/.test(x)), nine);
  await page.fill('#sf-tags-new', ''); for (const t of ['T3', 'T4', 'T5', 'T6', 'T7', 'T8']) await tagBtn(page, t).click();
  await page.fill('#sf-tags-new', 'Set play'); await submit(page); await saved(page); await page.waitForTimeout(300);
  const d = doc('film', 'fa');
  check('tags: Save keeps them in the order chosen, with one still in the box, and drops the old category', newer(d, { ...without(before, 'cat'), tags: ['Zone look', 'Defense', 'Set play'] }), JSON.stringify(d.tags));
  const chips = await page.evaluate(() => [...document.querySelectorAll('.filmlist .clip[data-id="fa"] .chip')].map(c => c.textContent).join());
  check('tags: the review list shows a chip for each', chips === d.tags.join(), chips);
  await form('fc');
  check('tags: another bookmark is offered the tags already in use, with none on', await names() === 'Offense,Defense,Transition,Press,Inbounds,Other,Set play,Zone look' && await on() === '', await names());
  await tagBtn(page, 'Press').click(); await page.locator('#sheetroot button', { hasText: /^Cancel$/ }).click(); await page.waitForTimeout(200);
  check('tags: closing after a change asks first', await page.locator('#dc-go').count() === 1); await page.click('#dc-go'); await saved(page); await page.waitForTimeout(300);
  await form('fa'); for (const t of d.tags) await tagBtn(page, t).click(); await submit(page); await saved(page); await page.waitForTimeout(300);
  check('tags: with none on, the bookmark has no tags at all', !('tags' in doc('film', 'fa')) && !('cat' in doc('film', 'fa')));
});

await step('tags in the presentation', async () => {
  const put = (id, t, more) => ['film', id, mark('game', 'gbox', 'V', t, 2000, more)], q = d => JSON.stringify(d).replace(/'/g, "''");
  sql(`update docs set data = data || '{"tags":["Offense","Zone"]}', updated_at = clock_timestamp() where id = 'fa';` + [put('ft1', '1:10:00', { tags: ['zone', 'Press'], note: 'One' }), put('ft2', '1:20:00', { cat: 'off' })].map(([c, id, d]) => `insert into docs (coll, id, data) values ('${c}','${id}','${q(d)}');`).join(''));
  await go(page, 'film-g-gbox'); await until(async () => (await order(page)).join() === 'fa,fb,fc,ft1,ft2'); await page.waitForTimeout(600);
  const snap = () => sql("select string_agg(id || data::text || updated_at::text, '' order by id) from docs where coll='film'"), st = snap();
  const start = async () => { await page.click('[data-act="filmPresent"]'); await page.waitForSelector('.filmpres #fpbody .fptime'); await page.waitForTimeout(250); };
  const bar = () => page.evaluate(() => [...document.querySelectorAll('#fptags button')].map(b => b.textContent.replace(/\s+/g, ' ').trim() + (b.getAttribute('aria-pressed') === 'true' ? '*' : '')).join(', '));
  const at = () => page.evaluate(() => [document.querySelector('#fppos').textContent, document.querySelector('.fptime').firstChild.textContent, document.querySelector('#fpprev').getAttribute('aria-disabled'), document.querySelector('#fpnext').getAttribute('aria-disabled')].join('|'));
  const pick = k => page.click(`#fptags button[data-v="${k}"]`), is = async (name, want) => { const g = await at(); check(name, g === want, g); };
  await start();
  check('filter: it lists only this game\'s tags with counts, and starts at All', await bar() === 'All 5*, Defense 1, Offense 2, Press 1, Zone 2', await bar());
  await pick('zone'); check('filter: a tag turns on and All off, and the button keeps the focus', await bar() === 'All 5, Defense 1, Offense 2, Press 1, Zone 2*' && await page.evaluate(() => document.activeElement.dataset.v) === 'zone', await bar());
  await is('filter: the position counts within it', '1 of 2|4:35|true|false');
  await page.keyboard.press('ArrowRight'); await is('filter: arrows skip what is not in it', '2 of 2|1:10:00|false|true');
  await page.keyboard.press('PageDown'); await is('filter: and stop at its end', '2 of 2|1:10:00|false|true');
  await page.keyboard.press('PageUp'); await is('filter: PageUp too', '1 of 2|4:35|true|false');
  await page.click('#fpnext'); await is('filter: and the buttons', '2 of 2|1:10:00|false|true');
  await pick('defense'); await is('filter: several tags show bookmarks with any of them', '3 of 3|1:10:00|false|true');
  await page.click('#fpprev'); await is('filter: in film order', '2 of 3|20:10|false|false');
  await pick(''); await is('filter: All clears it and stays on the same bookmark', '2 of 5|20:10|false|false');
  await page.click('#fpnext'); await pick('offense'); await is('filter: when the bookmark drops out it goes to the next match', '2 of 2|1:20:00|false|true');
  await pick('defense'); await pick('offense'); await is('filter: or to the last one when none follows', '1 of 1|20:10|true|true');
  check('filter: nothing was saved', snap() === st);
  await page.keyboard.press('Escape'); await page.waitForSelector('.filmpres', { state: 'detached' }); await page.waitForTimeout(350); await start();
  check('filter: the next presentation starts at All again', /^All 5\*/.test(await bar()) && /^1 of 5/.test(await at()), await bar());
  await pick('zone'); sql("update docs set data = data - 'tags', updated_at = clock_timestamp() where id in ('fa','ft1')"); await page.waitForTimeout(1500); await page.keyboard.press('ArrowRight');
  check('filter: a tag that nobody uses any more goes away, and All is back', await bar() === 'All 5*, Defense 1, Offense 1' && /of 5/.test(await at()), await bar() + ' ' + await at());
  await page.keyboard.press('Escape'); await page.waitForSelector('.filmpres', { state: 'detached' }); await page.waitForTimeout(350);
  await go(page, 'film-g-gzeb'); await start(); check('filter: a game without tags has no filter', !(await page.locator('#fptags').isVisible()));
  await page.keyboard.press('Escape'); await page.waitForSelector('.filmpres', { state: 'detached' });
  sql("delete from docs where id in ('ft1','ft2')"); await go(page, 'film-g-gbox'); await until(async () => (await order(page)).join() === 'fa,fb,fc');
});

await step('entry points', async () => {
  const links = async id => { await go(page, 'game-' + id); return (await filmLinks(page)).join(); };
  check('entry: a varsity game page with a box score links to its film', await links('gbox') === '#film-g-gbox');
  check('entry: a played varsity game without a box score links to its film', await links('glink') === '#film-g-glink');
  const un = [await links('gtoday'), await links('gfut')];
  check('entry: a varsity game not played yet has no link', un.join('') === '' , JSON.stringify(un));
  await go(page, 'game-gbox'); await page.locator('a', { hasText: 'Review game film' }).click(); await page.waitForTimeout(400);
  check('entry: the varsity link opens the review screen', await hash(page) === '#film-g-gbox' && await page.locator('.filmlist').count() === 1);
  await showAllLevels(page);
  const got = {};
  for (const [id, n] of [['jpast', -6], ['cpast', -4], ['jtoday', 0], ['jfut', 3], ['jcan', -2], ['prac', -1]]) { await openEvent(page, id, n); got[id] = await page.locator('#sheetform .filmgo').count(); await dropSheet(page); }
  check('entry: JV and C-Team event sheets offer it for past games and today', got.jpast === 1 && got.cpast === 1 && got.jtoday === 1, JSON.stringify(got));
  check('entry: not for a future game, a cancelled game or a practice', got.jfut === 0 && got.jcan === 0 && got.prac === 0, JSON.stringify(got));
  await openEvent(page, 'jpast', -6); await page.click('.filmgo'); await page.waitForTimeout(700);
  check('entry: the event sheet button closes the sheet and opens the review screen', await hash(page) === '#film-e-jpast' && await page.locator('#sheetform').count() === 0, await hash(page));
  await openEvent(page, 'jpast', -6); await page.fill('#sf-note', 'unsaved'); await page.click('.filmgo'); await page.waitForTimeout(300);
  const asked = await page.locator('#dc-go').count(); await page.click('#dc-go'); await page.waitForTimeout(700);
  check('entry: with unsaved edits it asks before leaving', asked === 1 && await hash(page) === '#film-e-jpast' && !doc('events', 'jpast').note, `asked=${asked} ${await hash(page)}`);
});

await step('deletes take bookmarks along', async () => {
  const snap = ids => ids.map(([c, i]) => doc(c, i));
  const run = async (label, ref, docs, impact, ask) => {
    const all = [...docs, ...marksOf(ref).map(m => ['film', m.id])], before = snap(all), others = count() - marksOf(ref).length;
    await ask(); const c = await confirmBox(page);
    check(`cascade: deleting ${label} lists its bookmarks first`, c.impacts.includes(impact), JSON.stringify(c.impacts));
    if (await page.locator('#cfm-chk').count()) await page.check('#cfm-chk');
    if (await page.locator('#cfm-in').count()) await page.fill('#cfm-in', 'Zebras');
    await page.click('#cfm-go'); await page.waitForSelector('#toast .undo', { timeout: 10000 });
    const after = snap(all);
    check(`cascade: deleting ${label} removes its bookmarks and no others`, after.every(x => x === null) && count() === others && before.every(Boolean), `${after.filter(Boolean).length} left, ${count()} of ${others} others`);
    await undo(page);
    const back = snap(all);
    check(`cascade: Undo restores ${label} with its bookmarks`, back.every((x, i) => undone(x, before[i])), back.map((x, i) => undone(x, before[i]) ? '' : all[i].join('/')).filter(Boolean).join(' '));
  };
  await run('a varsity game', 'gbox', [['games', 'gbox'], ['statgames', day(-10)]], '3 game film bookmarks', async () => { await go(page, 'game-gbox'); await page.click('[data-act="del"][data-k="game"][data-id="gbox"]'); });
  await go(page, 'film-g-gbox');
  check('cascade: the restored bookmarks are back on the review screen', (await order(page)).join() === 'fa,fb,fc', (await order(page)).join());
  await run('a JV game event', 'jpast', [['events', 'jpast']], '1 game film bookmark', async () => { await openEvent(page, 'jpast', -6); await page.click('#sheetroot [data-act="sheetDelete"]'); });
  await run('an opponent', 'gzeb', [['opps', 'ze'], ['games', 'gzeb']], '2 game film bookmarks on those games', async () => { await go(page, 'opp-ze'); await page.locator('[data-act="editOpp"][data-id="ze"]').first().click(); await page.waitForSelector('#sheetform'); await page.click('#sheetroot [data-act="sheetDelete"]'); });
});

await step('scouting clips still reorder', async () => {
  const ids = ['c1', 'c2', 'c3'], list = '.cliplist[data-opp="bl"]', film = sql(`select md5(string_agg(id||data::text, '' order by id)) from docs where coll='film'`);
  await go(page, 'opp-bl');
  await page.evaluate(() => { document.querySelector('details[data-panel="film"]').open = true; }); await page.waitForTimeout(300);
  check('clips: the opponent page lists them in order', (await order(page, list)).join() === 'c1,c2,c3', (await order(page, list)).join());
  await page.focus(`${list} .clip[data-id="c1"] .cliphandle`); await page.keyboard.press('ArrowDown');
  await until(() => ords('clips', ids).join() === '1,0,2'); await page.waitForTimeout(400);
  check('clips: the arrow key reorders and saves', (await order(page, list)).join() === 'c2,c1,c3' && ords('clips', ids).join() === '1,0,2' && (await toasts(page)).includes('Film order saved'), ords('clips', ids).join());
  await drag(page, list, 'c3', 'c2');
  await until(() => ords('clips', ids).join() === '2,1,0'); await page.waitForTimeout(400);
  check('clips: dragging reorders and saves', (await order(page, list)).join() === 'c3,c2,c1' && ords('clips', ids).join() === '2,1,0', (await order(page, list)).join() + ' ord ' + ords('clips', ids).join());
  check('clips: they save as scouting clips and leave game film alone', count('clips') === 3 && doc('clips', 'c1').label === 'First clip' && sql(`select md5(string_agg(id||data::text, '' order by id)) from docs where coll='film'`) === film);
});

// ---------------- player ----------------
const P = await open();
const pp = P.page;
const playerNet = listen(pp);
await loginPlayer(pp);
await step('player', async () => {
  const keys = await pp.evaluate(() => [...document.querySelectorAll('.rail .nav a')].map(a => a.getAttribute('href')));
  check('player: no Game Film in the desktop rail', keys.length > 5 && !keys.includes('#film'), keys.join(','));
  await phone(pp, async () => {
    const more = await moreKeys(pp);
    check('player: no Game Film in the phone More sheet', more.length > 2 && !more.includes('film') && !/Game Film/i.test(await pp.evaluate(() => document.body.innerText)), more.join(','));
    await pp.keyboard.press('Escape'); await pp.waitForTimeout(300);
  });
  const bad = [];
  for (const r of ['film', 'film/v', 'film/jv', 'film/c', 'film-g-gbox', 'film-g-glink', 'film-e-jpast', 'film-e-cpast']) {
    await go(pp, 'roster'); await go(pp, r);
    const s = await pp.evaluate(() => ({ h: location.hash, film: document.querySelectorAll('.filmrow,.filmlist,.filmtools,.schtabs').length, on: (document.querySelector('.rail .nav a.on') || {}).textContent }));
    if (s.h !== '#home' || s.film || s.on !== 'Home') bad.push(r + ' ' + JSON.stringify(s));
  }
  check('player: every film address lands on Home', bad.length === 0, bad.join(' | '));
  const links = [];
  for (const r of ['game-gbox', 'game-glink', 'schedule/v', 'schedule/jv', 'schedule/c', 'calendar/' + day(-6), 'home']) { await go(pp, r); links.push(...await filmLinks(pp)); }
  await go(pp, 'game-gbox');
  check('player: no "Review game film" on game pages, schedules or the calendar', links.length === 0 && /vs Blaine/i.test(await text(pp, 'h1')), links.join());
});

await step('database', async () => {
  const ask = `const f = await c.from('docs').select('id').eq('coll','film'); const a = await c.from('docs').select('coll'); const one = await c.from('docs').select('id,data').eq('coll','film').eq('id','fa');
    return { err: (f.error || a.error || one.error || {}).message || null, film: (f.data || []).length, all: (a.data || []).length, inAll: (a.data || []).filter(x => x.coll === 'film').length, one: (one.data || []).length };`;
  const inDb = count(), pl = await asUser(pp, ask), co = await asUser(page, ask);
  check("database: the player's own session is sent no film rows, however it asks", inDb > 0 && pl.err === null && pl.film === 0 && pl.inAll === 0 && pl.one === 0 && pl.all > 0, JSON.stringify(pl) + ' in db ' + inDb);
  check('database: a coach session reads them all', co.err === null && co.film === inDb && co.inAll === inDb && co.one === 1, JSON.stringify(co));
  check('database: the page loads carried film rows for the coach and none for the player', playerNet.reads > 0 && playerNet.filmReads === 0 && coachNet.filmReads > 0, `player ${JSON.stringify(playerNet)} coach ${JSON.stringify(coachNet)}`);
  const c0 = coachNet.filmLive, l0 = playerNet.live;
  sql(`insert into docs (coll, id, data) values ('film', 'flive', '${JSON.stringify(mark('game', 'gtoday', 'V', '0:30', 1))}'), ('opps', 'live', '{"name":"Live Check"}')`);
  const both = await until(() => coachNet.filmLive > c0 && playerNet.live > l0, 10000); await pp.waitForTimeout(1500);
  check('database: a new bookmark is sent live to the coach and not to the player', both && playerNet.filmLive === 0, `player ${JSON.stringify(playerNet)} coach ${JSON.stringify(coachNet)}`);
  sql(`delete from docs where id in ('flive', 'live')`);
});
check('no page errors in the player session', P.errors.length === 0, P.errors.join(' | ').slice(0, 300));
await P.browser.close();
check('no page errors in the coach session', C.errors.length === 0, C.errors.join(' | ').slice(0, 300));
await C.browser.close();

// ---------------- admin ----------------
const A = await open();
const ap = A.page;
await login(ap, 'admin');
await step('change log', async () => {
  check('admin: the menu has Game Film too', await ap.locator('.rail .nav a[href="#film"]').count() === 1);
  await go(ap, 'admin'); await ap.click('[data-adtab="log"]'); await ap.waitForSelector('#adf-coll');
  await ap.selectOption('#adf-coll', { label: 'Game Film' }); await ap.waitForTimeout(1500);
  const rows = await ap.evaluate(() => [...document.querySelectorAll('.logrow')].map(r => ({ act: r.querySelector('.chip').textContent.trim(), label: r.querySelector('.lbl').textContent.trim(), by: r.querySelector('.what .small').textContent.trim() })));
  check('change log: the Game Film section lists only bookmark changes', rows.length > 0 && rows.every(r => / · Game Film$/.test(r.by) && /^Bookmark/.test(r.label)), `${rows.length} rows; ` + JSON.stringify(rows.find(r => !/^Bookmark/.test(r.label)) || rows[0]));
  await ap.waitForFunction(() => { const b = document.querySelector('[data-act="admMore"]'); if (b && !b.disabled) b.click(); return !b; }, null, { timeout: 15000, polling: 400 });
  const all = await ap.evaluate(() => [...document.querySelectorAll('.logrow')].map(r => r.querySelector('.what').innerText.replace(/\s+/g, ' ')));
  const by = sql(`select name from staff where email='coach.test@example.test'`) + ' · Game Film';
  const want = `Bookmark at 12:34 · Transition: “${NOTE}” (@ Meridian · ${short(day(-5))})`;
  check('change log: an added bookmark shows its time, tags, note, game and coach', all.some(x => x.includes(want) && x.endsWith(by)), all.find(x => x.includes(NOTE)) || 'not found');
});
check('no page errors in the admin session', A.errors.length === 0, A.errors.join(' | ').slice(0, 300));
await A.browser.close();

done();
