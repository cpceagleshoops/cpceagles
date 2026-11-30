// Fixes from the pull request review: a stale sheet can never overwrite someone else's change, cancelled games
// are not the next game and never need a score, calendar exports mark them cancelled, and the worker accepts
// only its own secret.
import { open, login, go, sql, doc, sync, reset, feedPath, toasts, checker, WORK, WORKER, SERVICE_ROLE_KEY } from './lib.mjs';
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
    ('games','gp1','{"date":"2026-11-10","time":"7:00 PM","opp":"bl","site":"home","home":true,"lg":false,"cancelled":true}'),
    ('games','gp2','{"date":"2026-11-12","time":"7:00 PM","opp":"li","site":"home","home":true,"lg":false}')`);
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
