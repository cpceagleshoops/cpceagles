// Fixes from the pull request review: a stale sheet can never overwrite someone else's change, cancelled games
// are not the next game and never need a score, calendar exports mark them cancelled, and the worker accepts
// only its own secret.
// Also: one unreadable Arbiter event goes to review while its level still syncs, another sport is left out,
// and a varsity game against an opponent the schedule does not have goes to review.
import { open, login, go, sql, doc, sync, reset, feedPath, feedEdit, flagList, toasts, hasCard, openDlg, dlg, closeDlg, checker, WORK, WORKER, SERVICE_ROLE_KEY } from './lib.mjs';
import { day, utc, shortDay } from './dates.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { check, step, done } = checker();
reset();
const C = await open();
const page = C.page;
await login(page, 'coach');
const stale = t => t.filter(x => /changed on the server/.test(x)).length;
const sheetValue = (page, key) => page.evaluate(k => { const el = document.querySelector('#sf-' + k); return el ? el.value : null; }, key);
const otherChange = (id, field, value) => sql(`update docs set data = jsonb_set(data, '{${field}}', '"${value}"'), updated_at = clock_timestamp() where coll = 'events' and id = '${id}'`);

await step('stale sheet, live update delivered', async () => {
  // Someone else changes the event while the sheet is open, and the live update reaches this page.
  await go(page, 'schedule/jv');
  await page.click('[data-act="editEvent"][data-id="e1"]'); await page.waitForSelector('#sheetform');
  await page.fill('#sf-note', 'my note');
  otherChange('e1', 'start', '19:15');
  await page.waitForTimeout(2500);
  await page.click('#sheetroot button.btn.gold'); await page.waitForTimeout(2500);
  const open1 = await page.locator('#sheetform').count();
  const d1 = doc('events', 'e1');
  check('a save from a sheet opened before someone else\'s change is refused, even after the live update arrived',
    stale(await toasts(page)) === 1 && d1.start === '19:15' && d1.note === undefined, `start=${d1.start} note=${d1.note}`);
  check('the sheet reopens with the refreshed values', open1 === 1 && await sheetValue(page, 'start') === '19:15' && await sheetValue(page, 'note') === '',
    `open=${open1} start=${await sheetValue(page, 'start')} note=${await sheetValue(page, 'note')}`);
  // Pressing Save again now saves the refreshed form: the other change survives.
  await page.fill('#sf-note', 'my note again');
  await page.click('#sheetroot button.btn.gold');
  await page.waitForSelector('#sheetform', { state: 'detached', timeout: 8000 });
  const d2 = doc('events', 'e1');
  check('saving the reopened sheet keeps the other change and adds mine', d2.start === '19:15' && d2.note === 'my note again' && stale(await toasts(page)) === 1, JSON.stringify(d2));
});

await C.browser.close();

// The same with live updates cut off, so the page still holds the old version: the refusal the review described.
const N = await open();
await N.page.routeWebSocket(/realtime/, ws => ws.close());
await login(N.page, 'coach');
await step('stale sheet, live update not delivered', async () => {
  const page = N.page;
  await go(page, 'schedule/jv');
  await page.click('[data-act="editEvent"][data-id="e1"]'); await page.waitForSelector('#sheetform');
  await page.fill('#sf-note', 'offline note');
  otherChange('e1', 'end', '21:45');
  await page.waitForTimeout(800);
  await page.click('#sheetroot button.btn.gold'); await page.waitForTimeout(2500);
  const first = doc('events', 'e1');
  const reopened = await page.locator('#sheetform').count() === 1 && await sheetValue(page, 'end') === '21:45' && await sheetValue(page, 'note') === 'my note again';
  if (await page.locator('#sheetform').count()) { await page.click('#sheetroot button.btn.gold'); await page.waitForTimeout(2500); }
  const second = doc('events', 'e1');
  check('a refused save reopens the sheet from the server copy, and a second Save does not overwrite the other change',
    first.end === '21:45' && first.note === 'my note again' && reopened && second.end === '21:45' && second.note === 'my note again' && stale(await toasts(page)) === 1,
    `after first save end=${first.end} note=${first.note}; reopened=${reopened}; after second save end=${second.end} note=${second.note}`);
});
await N.browser.close();

// ---------------- cancelled games ----------------
const D = await open();
const p2 = D.page;
await step('cancelled games', async () => {
  // Arbiter cancels the first upcoming game at varsity and JV; one past varsity game is cancelled and one is not.
  for (const [file, uid] of [['v.ics', 'G-1'], ['jv.ics', 'E-1']]) {
    const f = feedPath(file); writeFileSync(f, readFileSync(f, 'utf8').replace(`UID:${uid}\n`, `UID:${uid}\nSTATUS:CANCELLED\n`));
  }
  const r = sync();
  sql(`insert into docs (coll, id, data) values
    ('games','gp1','{"date":"${day('2026-11-10')}","time":"7:00 PM","opp":"bl","site":"home","home":true,"lg":false,"cancelled":true}'),
    ('games','gp2','{"date":"${day('2026-11-12')}","time":"7:00 PM","opp":"li","site":"home","home":true,"lg":false}')`);
  await login(p2, 'coach');
  check('the worker applied both cancellations', r.status === 'ok' && doc('games', 'g1').cancelled === true && doc('events', 'e1').cancelled === true, JSON.stringify(r));
  const home = await p2.evaluate(() => ({
    hero: (document.querySelector('.card.hero') || {}).innerText || '',
    jv: ([...document.querySelectorAll('.ngcard')].find(c => /JV/i.test(c.querySelector('.eyebrow').innerText)) || {}).innerText || '',
    banner: [...document.querySelectorAll('a.banner')].map(b => b.innerText.replace(/\s+/g, ' ')).join(' | '),
  }));
  check('Home: the next varsity game skips the cancelled one', /Meridian/i.test(home.hero) && !/Blaine/i.test(home.hero) && !/Cancelled/.test(home.hero), home.hero.replace(/\s+/g, ' ').slice(0, 120));
  check('Home: the next JV game skips the cancelled one', /Bears/.test(home.jv) && !/Lions/.test(home.jv) && !/Cancelled/.test(home.jv), home.jv.replace(/\s+/g, ' ').slice(0, 120));
  check('Home: only the past game that is not cancelled needs a final score', /1 past game needs a final score/.test(home.banner), home.banner);
  const rows = async hash => { await go(p2, hash); await p2.waitForTimeout(400); return p2.evaluate(() => Object.fromEntries([...document.querySelectorAll('.li')].map(r => {
    const b = r.querySelector('[data-act="editGame"],[data-act="editEvent"]'); return [b ? b.dataset.id : '', r.innerText.replace(/\s+/g, ' ')]; }))); };
  const v = await rows('schedule/v');
  const next = Object.entries(v).filter(([, t]) => /Up next/.test(t)).map(([id]) => id);
  check('varsity schedule: the cancelled game keeps its chip and is not "Up next"', /Cancelled/.test(v.g1) && !/Up next/.test(v.g1) && next.length === 1 && /Meridian/.test(v[next[0]]), `g1="${v.g1}" next=${next}`);
  check('varsity schedule: a cancelled past game does not ask for a final score', !/Needs final score/.test(v.gp1) && /Cancelled/.test(v.gp1) && /Needs final score/.test(v.gp2), `gp1="${v.gp1}" gp2="${v.gp2}"`);
  const j = await rows('schedule/jv');
  const jnext = Object.entries(j).filter(([, t]) => /Up next/.test(t)).map(([, t]) => t);
  check('JV schedule: the cancelled game is not "Up next"', /Cancelled/.test(j.e1) && !/Up next/.test(j.e1) && jnext.length === 1 && /Bears/.test(jnext[0]), `e1="${j.e1}" next="${jnext[0]}"`);
  // The page's calendar generator (the same code the "cal" feed function uses), run on the documents as stored.
  const html = readFileSync(join(WORK, 'site', 'index.html'), 'utf8');
  const src = html.slice(html.indexOf('const ICS=(()=>{'), html.indexOf('const ICS_OPTS='));
  const ICS = new Function(src + ';return ICS')();
  const rowsOf = c => sql(`select coalesce(json_agg(json_build_object('coll', coll, 'id', id, 'data', data)), '[]') from docs where coll = '${c}'`);
  const all = ['games', 'events', 'opps'].flatMap(c => JSON.parse(rowsOf(c)));
  const feed = ICS.buildCalendar({ name: 't', items: ICS.feedItems(all, 'all', {}), now: 0 });
  const block = uid => feed.split('BEGIN:VEVENT').find(b => b.includes('UID:' + uid)) || '';
  check('the calendar feed generator marks exactly the cancelled games STATUS:CANCELLED',
    /\r\nSTATUS:CANCELLED\r\n/.test(block('games-g1@')) && /STATUS:CANCELLED/.test(block('events-e1@')) && /STATUS:CANCELLED/.test(block('games-gp1@')) &&
    block('games-g9@') !== '' && !/STATUS/.test(block('games-g9@')) && (feed.match(/STATUS:CANCELLED/g) || []).length === 3, 'cancelled in feed: ' + (feed.match(/STATUS:CANCELLED/g) || []).length);
  // The in-app download, through the real button on the cancelled JV game.
  await p2.click('[data-act="editEvent"][data-id="e1"]'); await p2.waitForSelector('#sheetform');
  const [dl] = await Promise.all([p2.waitForEvent('download', { timeout: 8000 }), p2.click('#sheetroot [data-act="icsEvent"]')]);
  const file = readFileSync(await dl.path(), 'utf8');
  check('the downloaded calendar file marks a cancelled game STATUS:CANCELLED', /\r\nSTATUS:CANCELLED\r\n/.test(file) && /UID:events-e1@/.test(file), file.replace(/\r\n/g, ' | ').slice(-160));
});
check('no page errors', C.errors.length === 0 && N.errors.length === 0 && D.errors.length === 0, [...C.errors, ...N.errors, ...D.errors].join(' | ').slice(0, 300));
await D.browser.close();

// ---------------- unreadable events and other sports ----------------
const addEvent = (file, uid, summary, start, end, extra = '', sport = 'Boys Basketball - HS') => {
  const f = feedPath(file);
  writeFileSync(f, readFileSync(f, 'utf8').replace('END:VCALENDAR', `BEGIN:VEVENT\nUID:${uid}\nSUMMARY:${summary}\nDTSTART:${start}\nDTEND:${end}\n${extra}DESCRIPTION:Sport: ${sport}\\nTeam: Cedar Park Christian School\\nLevel: x\nEND:VEVENT\nEND:VCALENDAR`));
};
const lastRun = () => JSON.parse(sql('select summary from arbiter_sync_runs order by id desc limit 1'));
reset();
const U = await open();
await login(U.page, 'coach');
await step('unreadable events', async () => {
  const page = U.page;
  const jv = feedPath('jv.ics');
  // The linked JV game turns TENTATIVE, a new game has a summary that cannot be read, a girls' game appears,
  // and one ordinary game changes its end time.
  writeFileSync(jv, readFileSync(jv, 'utf8').replace('UID:E-1\n', 'UID:E-1\nSTATUS:TENTATIVE\n'));
  addEvent('jv.ics', 'E-9', 'JV Boys Basketball - HS vs One @ Two', utc('2026-12-21', '18:30'), utc('2026-12-21', '20:00'));
  addEvent('jv.ics', 'E-8', 'JV Girls Basketball - HS vs Bears', utc('2026-12-22', '18:30'), utc('2026-12-22', '20:00'), '', 'Girls Basketball - HS');
  feedEdit('jv.ics', 'E-3', 'DTEND', utc('2026-12-16', '20:15'));
  const before = doc('events', 'e1');
  const r = sync(); const run = lastRun(); const flags = flagList();
  const e3 = doc('events', sql(`select doc_id from arbiter_sync_links where source_uid='E-3'`));
  check('one unreadable game does not fail its level: the run is ok and the other JV game still updates',
    r.status === 'ok' && run.levels.JV === 'ok' && e3.end === '20:15', `${JSON.stringify(run.levels)} E-3 end=${e3.end}`);
  check('both unreadable games are in review, and the linked one is not reported missing or changed',
    /JV:E-1:unreadable/.test(flags) && /JV:E-9:unreadable/.test(flags) && !/E-1:missing/.test(flags) && JSON.stringify(doc('events', 'e1')) === JSON.stringify(before) && run.counts.unreadable === 2, flags);
  check('a game of another sport is left out: not added, not in review',
    run.counts.skipped === 1 && !/E-8/.test(flags) && sql(`select count(*) from arbiter_sync_links where source_uid in ('E-8','E-9')`) === '0'
    && sql(`select count(*) from docs where coll='events' and data->>'date' in ('${day('2026-12-21')}','${day('2026-12-22')}')`) === '0', JSON.stringify(run.counts));
  await go(page, 'schedule/jv'); await page.waitForTimeout(2600);
  const linked = await hasCard(page, 'E-1') && (await openDlg(page, 'E-1'), await dlg(page)); await closeDlg(page);
  const fresh = await hasCard(page, 'E-9') && (await openDlg(page, 'E-9'), await dlg(page)); await closeDlg(page);
  check('the coach sees a card for each, with the schedule game and Edit for the linked one and no Update button',
    linked && /can't read/.test(linked.text) && /Lions/.test(linked.text) && linked.acts.some(a => /^Edit/.test(a)) && linked.updateOff === null
    && fresh && /One @ Two/.test(fresh.text) && fresh.updateOff === null && fresh.picks.length === 0,
    JSON.stringify({ linked: linked && linked.text.slice(0, 200), fresh: fresh && fresh.text.slice(0, 160) }));
  // Arbiter fixes the first game: its card goes away and nothing else happens to it.
  writeFileSync(jv, readFileSync(jv, 'utf8').replace('UID:E-1\nSTATUS:TENTATIVE\n', 'UID:E-1\n'));
  sync();
  check('once Arbiter fixes the game its review item clears', !/E-1/.test(flagList()) && /JV:E-9:unreadable/.test(flagList()) && JSON.stringify(doc('events', 'e1')) === JSON.stringify(before), flagList());
});

// ---------------- varsity opponents ----------------
await step('varsity opponents', async () => {
  const page = U.page;
  const opps = () => sql(`select string_agg(data->>'name', ',' order by data->>'name') from docs where coll='opps'`);
  const names = opps();
  addEvent('v.ics', 'G-5', 'Varsity Boys Basketball - HS vs Blaine High School', utc('2026-12-22', '19:00'), utc('2026-12-22', '21:00'));
  addEvent('v.ics', 'G-6', 'Varsity Boys Basketball - HS @ Issaquah High School', utc('2026-12-28', '19:00'), utc('2026-12-28', '21:00'));
  const r = sync();
  const g5 = doc('games', sql(`select doc_id from arbiter_sync_links where source_uid='G-5'`) || 'none');
  check('"Blaine High School" is added against the existing opponent Blaine', r.status === 'ok' && g5 && g5.opp === 'bl' && g5.date === day('2026-12-22') && opps() === names, `game=${JSON.stringify(g5)} opponents=${opps()}`);
  check('a game against an opponent the schedule does not have goes to review: no game, no new opponent',
    /V:G-6:no-exact-match/.test(flagList()) && sql(`select count(*) from arbiter_sync_links where source_uid='G-6'`) === '0' && sql(`select count(*) from docs where coll='games' and data->>'date'='${day('2026-12-28')}'`) === '0' && opps() === names, flagList());
  await go(page, 'schedule/v'); await page.waitForTimeout(2600);
  await openDlg(page, 'G-6');
  const options = await page.evaluate(() => [...document.querySelectorAll('#arbopp option')].map(o => o.textContent));
  check('the dialog asks which opponent: new under Arbiter\'s name, or one the schedule already has',
    options[0] === 'New opponent: Issaquah High School' && options.includes('Blaine') && options.includes('Lions') && await page.locator('#arbexh').count() === 1, JSON.stringify(options));
  await page.selectOption('#arbopp', 'li'); await page.check('#arbexh');
  await page.click('.arbdlg button.arbev[data-v="add"]');
  const kept = await page.evaluate(() => [document.querySelector('#arbopp').value, document.querySelector('#arbexh').checked]);
  await page.click('.arbdlg [data-act="arbApply"]'); await page.waitForTimeout(2000);
  const g6 = doc('games', sql(`select doc_id from arbiter_sync_links where source_uid='G-6'`) || 'none');
  check('the coach picks an existing opponent and Exhibition; the game is added that way and no opponent is created',
    kept[0] === 'li' && kept[1] === true && g6 && g6.opp === 'li' && g6.type === 'exh' && g6.site === 'away' && g6.date === day('2026-12-28') && opps() === names && (await toasts(page)).includes('Added to the schedule'),
    `kept=${JSON.stringify(kept)} game=${JSON.stringify(g6)} opponents=${opps()}`);
  const row = await page.evaluate(when => { const b = [...document.querySelectorAll('[data-act="editGame"]')].map(x => x.closest('.li').innerText.replace(/\s+/g, ' ')).find(t => new RegExp(when, 'i').test(t)); return b || ''; }, shortDay('2026-12-28').replace(' ', '\\s*') + '\\b');
  check('the new game shows on the schedule as an exhibition against that opponent', /Lions/.test(row) && /Exhibition/.test(row), row);
  // The same choice left at "New opponent" creates the opponent under Arbiter's name.
  addEvent('v.ics', 'G-7', 'Varsity Boys Basketball - HS vs Sehome High School', utc('2026-12-30', '19:00'), utc('2026-12-30', '21:00'));
  sync(); await page.waitForTimeout(2600);
  await openDlg(page, 'G-7'); await page.click('.arbdlg button.arbev[data-v="add"]'); await page.click('.arbdlg [data-act="arbApply"]'); await page.waitForTimeout(2000);
  const g7 = doc('games', sql(`select doc_id from arbiter_sync_links where source_uid='G-7'`) || 'none');
  check('left at "New opponent", the game is added with a new opponent and is not an exhibition',
    g7 && g7.type === undefined && sql(`select data->>'name' from docs where coll='opps' and id='${g7 && g7.opp}'`) === 'Sehome High School', JSON.stringify(g7));
  check('a following run changes nothing and brings nothing back', sync().status === 'ok' && !/G-[567]/.test(flagList()) && sql(`select count(*) from docs where coll='games' and data->>'date' in ('${day('2026-12-22')}','${day('2026-12-28')}','${day('2026-12-30')}')`) === '3', flagList());
});
check('no page errors in the review session', U.errors.length === 0, U.errors.join(' | ').slice(0, 300));
await U.browser.close();

// ---------------- worker credential ----------------
await step('worker credential', async () => {
  const post = async headers => { try { return (await fetch(WORKER, { method: 'POST', headers })).status; } catch (e) { return String(e); } };
  const svc = await post({ authorization: 'Bearer ' + SERVICE_ROLE_KEY });
  const none = await post({});
  check('the worker refuses the service role key and a missing token', SERVICE_ROLE_KEY.length > 20 && svc === 401 && none === 401, `service key: ${svc}, no token: ${none}`);
  check('the worker runs with its own secret', sync().status === 'ok');
  sql(`insert into arbiter_sync_runs (outcome) values ('running')`);
  const busy = sync();
  sql(`delete from arbiter_sync_runs where outcome = 'running'`);
  check('a second run while one is recorded as running answers busy', busy.status === 'busy', JSON.stringify(busy));
});

done();
