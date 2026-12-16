// Login-based flows of the Arbiter sync on fixture feeds: edit warnings, Kept, the review dialog,
// varsity date moves, permissions, saving, cancelled games, games Arbiter drops, and the admin switch.
import { open, login, loginPlayer, reload, go, sql, doc, sync, reset, genFeeds, feedPath, feedEdit, toasts, watchToasts,
  cardTexts, openDlg, dlgText, settleCard, closeDlg, checker, API_URL, PUBLISHABLE_KEY, WORKER } from './lib.mjs';
import { day, utc, longDay, shortDay } from './dates.mjs';
import { readFileSync, writeFileSync } from 'node:fs';

const { check, step, done } = checker();
reset();
const chips = (page, act, id) => page.evaluate(([a, i]) => {
  const b = document.querySelector(`[data-act="${a}"][data-id="${i}"]`); if (!b) return null;
  const row = b.closest('.li,.ev'); return [...row.querySelectorAll('.arbrow .chip')].map(c => c.textContent.trim());
}, [act, id]);
const panel = page => page.evaluate(() => (document.querySelector('.arbpanel') || {}).innerText || '');
const settle = page => page.waitForTimeout(2600); // arbSoon is 1.5s after the realtime echo
async function editEvent(page, id, fields) {
  await page.click(`[data-act="editEvent"][data-id="${id}"]`);
  await page.waitForSelector('#sheetform');
  for (const [k, v] of Object.entries(fields)) await page.fill('#sf-' + k, v);
  await page.click('#sheetroot button.btn.gold');
  await page.waitForSelector('#sheetform', { state: 'detached', timeout: 8000 });
}
// A second client in the page that shares the signed-in session (same storage key).
const asUser = (page, fnBody, arg) => page.evaluate(async ([body, a, url, key]) => {
  window.__c2 ||= window.supabase.createClient(url, key, { auth: { persistSession: true, autoRefreshToken: false } });
  return await (new Function('c', 'a', `return (async()=>{${body}})()`))(window.__c2, a);
}, [fnBody, arg, API_URL, PUBLISHABLE_KEY]);

// ---------------- coach ----------------
const C = await open();
const page = C.page;
await login(page, 'coach');

await step('coach sees the status panel', async () => {
  await go(page, 'calendar'); await page.waitForTimeout(800); await page.click('[data-act="calLevel"][data-v="all"]'); await page.waitForTimeout(400);
  const p = await panel(page); const cs = await cardTexts(page);
  check('coach sees the review panel with the two baseline items, and no sync status', /^Needs review/.test(p.trim()) && cs.length === 2 && !/Arbiter sync|Last checked/.test(p), JSON.stringify(cs).slice(0, 200));
  await go(page, 'schedule/jv');
});

await step('edit warning', async () => {
  await editEvent(page, 'e1', { start: '19:00' });
  await settle(page);
  check('conflicting coach edit is saved, not blocked', doc('events', 'e1').start === '19:00', 'db start=' + doc('events', 'e1').start);
  const c = await chips(page, 'editEvent', 'e1');
  check('row shows "Differs from Arbiter" badge', c && c.includes('Differs from Arbiter'), JSON.stringify(c));
  const p = (await cardTexts(page)).join(' | '); const dt = await dlgText(page, 'e1');
  check('panel lists the difference and the dialog shows both times', /Differs from Arbiter: Start/.test(p) && /ON THE SCHEDULE.*7:00 PM.*ARBITER UPDATE.*6:30 PM/i.test(dt), dt.slice(0, 200));
  await page.click('[data-act="editEvent"][data-id="e1"]');
  await page.waitForSelector('#sheetform');
  const w = await page.evaluate(() => document.querySelector('#arbwarnbox').innerText);
  check('coach sees the edit warning in the sheet', /Differs from Arbiter/.test(w) && /Saving keeps your values/.test(w) && /Use Arbiter's value/.test(w) && /Keep mine/.test(w), w.replace(/\s+/g, ' ').slice(0, 160));
  await page.locator('#sheetroot button', { hasText: /^Cancel$/ }).click();
  await page.waitForSelector('#sheetform', { state: 'detached' });
});

await step('keep mine', async () => {
  await settleCard(page, 'e1', 'reject');
  await page.waitForTimeout(1500);
  let c = await chips(page, 'editEvent', 'e1');
  check('"Keep mine" shows "Kept"', c && c.length === 1 && c[0] === 'Kept' && (await toasts(page)).includes('Schedule kept as is'), JSON.stringify(c));
  check('"Kept" leaves the coach value in place', doc('events', 'e1').start === '19:00');

  await editEvent(page, 'e1', { start: '19:15' });
  await settle(page);
  c = await chips(page, 'editEvent', 'e1');
  check('"Kept" reopens when the coach side changes', c && c.includes('Differs from Arbiter'), JSON.stringify(c));
  await settleCard(page, 'e1', 'reject');
  await page.waitForTimeout(1500);
  c = await chips(page, 'editEvent', 'e1');
  check('kept again after the second "Keep mine"', c && c[0] === 'Kept', JSON.stringify(c));

  feedEdit('jv.ics', 'E-1', 'DTSTART', utc('2026-12-05', '18:45')); // Arbiter moves start to 6:45 PM
  const r = sync();
  await settle(page);
  c = await chips(page, 'editEvent', 'e1');
  const live = c && c.includes('Differs from Arbiter');
  check('"Kept" reopens when Arbiter changes (without a page reload)', live, `run ${r.status}; chips ${JSON.stringify(c)}`);
  if (!live) {
    await reload(page); await go(page, 'schedule/jv');
    c = await chips(page, 'editEvent', 'e1');
    check('"Kept" reopens when Arbiter changes (after a reload)', c && c.includes('Differs from Arbiter'), JSON.stringify(c));
  }
  const p = await dlgText(page, 'e1');
  check('dialog shows the new Arbiter value', /ON THE SCHEDULE.*7:15 PM.*ARBITER UPDATE.*6:45 PM/i.test(p), p.slice(0, 200));
  check('coach value survived the sync', doc('events', 'e1').start === '19:15');
});

await step("use Arbiter's value", async () => {
  await settleCard(page, 'e1', 'accept');
  await page.waitForTimeout(1800);
  const d = doc('events', 'e1');
  const ack = sql(`select acknowledged from arbiter_sync_links where doc_id='e1'`);
  const c = await chips(page, 'editEvent', 'e1');
  check(`"Use Arbiter's value" writes the value`, d.start === '18:45' && (await toasts(page)).includes('Schedule updated'), 'db start=' + d.start);
  check('...and clears the hold', ack === '{}' && c && c.length === 0, `ack=${ack} chips=${JSON.stringify(c)}`);
  const rowTime = await page.evaluate(() => document.querySelector('[data-act="editEvent"][data-id="e1"]').closest('.li').innerText);
  check('row shows the new time without a reload', /6:45/.test(rowTime), rowTime.replace(/\s+/g, ' ').slice(0, 80));

  // Same button inside the edit sheet fills the form; Save writes it.
  await editEvent(page, 'e1', { end: '20:30' });
  await settle(page);
  await page.click('[data-act="editEvent"][data-id="e1"]');
  await page.waitForSelector('#sheetform');
  await page.click('#arbwarnbox [data-act="arbFill"][data-f="end"]');
  const filled = await page.inputValue('#sf-end');
  await page.click('#sheetroot button.btn.gold');
  await page.waitForSelector('#sheetform', { state: 'detached' });
  await settle(page);
  const c2 = await chips(page, 'editEvent', 'e1');
  check(`sheet "Use Arbiter's value" fills the field and Save clears the badge`, filled === '20:00' && doc('events', 'e1').end === '20:00' && c2 && c2.length === 0, `filled=${filled} chips=${JSON.stringify(c2)}`);
});

await step('varsity game dates', async () => {
  // 1. unedited date: Arbiter's move applies, like JV and C
  feedEdit('v.ics', 'G-1', 'DTSTART', utc('2026-12-04', '19:00')); feedEdit('v.ics', 'G-1', 'DTEND', utc('2026-12-04', '21:00')); // -> Dec 4
  let r = sync();
  check('unedited varsity game date moves with Arbiter', doc('games', 'g1').date === day('2026-12-04'), `run ${r.status}; db date=${doc('games', 'g1').date}`);
  await go(page, 'schedule/v'); await settle(page);
  let c = await chips(page, 'editGame', 'g1');
  check('...and the row shows no badge', c && c.length === 0, JSON.stringify(c));
  // 2. coach-edited date: held, shown without a reload, and the coach can take Arbiter's date
  await page.click('[data-act="editGame"][data-id="g1"]'); await page.waitForSelector('#sheetform');
  await page.fill('#sf-date', day('2026-12-06')); await page.click('#sheetroot button.btn.gold');
  await page.waitForSelector('#sheetform', { state: 'detached', timeout: 8000 });
  feedEdit('v.ics', 'G-1', 'DTSTART', utc('2026-12-07', '19:00')); feedEdit('v.ics', 'G-1', 'DTEND', utc('2026-12-07', '21:00')); // -> Dec 7
  r = sync(); await settle(page);
  c = await chips(page, 'editGame', 'g1');
  const p = await dlgText(page, 'g1');
  check('coach-edited varsity date is held and shown without a reload', doc('games', 'g1').date === day('2026-12-06') && c && c.includes('Differs from Arbiter') && new RegExp(`ON THE SCHEDULE.*${longDay('2026-12-06')}\\b.*ARBITER UPDATE.*${longDay('2026-12-07')}\\b`, 'i').test(p), p.slice(0, 200));
  await settleCard(page, 'g1', 'accept'); await page.waitForTimeout(1800);
  c = await chips(page, 'editGame', 'g1');
  check(`"Use Arbiter's value" moves a varsity game date`, doc('games', 'g1').date === day('2026-12-07') && c && c.length === 0, 'db date=' + doc('games', 'g1').date);
  // 3. a box score keyed by the date blocks the move
  sql(`insert into docs(coll,id,data) values ('statgames','${day('2026-12-15')}','{"lines":[]}')`);
  feedEdit('v.ics', 'G-3', 'DTSTART', utc('2026-12-16', '19:00')); feedEdit('v.ics', 'G-3', 'DTEND', utc('2026-12-16', '21:00')); // -> Dec 16
  r = sync(); await settle(page);
  const gid = sql(`select doc_id from arbiter_sync_links where source_uid='G-3'`);
  c = await chips(page, 'editGame', gid);
  check('a game with a box score keeps its date and is flagged', doc('games', gid).date === day('2026-12-15') && c && c.includes('Differs from Arbiter'), `db date=${doc('games', gid).date} chips=${JSON.stringify(c)}`);
  const before = (await toasts(page)).length;
  await settleCard(page, gid, 'accept'); await page.waitForTimeout(1500);
  const t = (await toasts(page)).slice(before);
  check('...and "Use Arbiter\'s value" is refused for it', doc('games', gid).date === day('2026-12-15') && t.some(x => /applied by hand/.test(x)), JSON.stringify(t));
  await closeDlg(page);
  sql(`delete from docs where coll='statgames' and id='${day('2026-12-15')}'`);
});

await step('coach cannot see admin or run sync', async () => {
  const nav = await page.evaluate(() => [...document.querySelectorAll('a[href="#admin"]')].length);
  await go(page, 'admin');
  const hash = await page.evaluate(() => location.hash);
  const body = await page.evaluate(() => document.body.innerText);
  check('coach has no admin link and #admin is refused', nav === 0 && hash !== '#admin' && !/Calendar sync/.test(body), `links=${nav} hash=${hash}`);
  const r = await asUser(page, `
    const runs = await c.from('arbiter_sync_runs').select('id');
    const set = await c.from('arbiter_sync_settings').select('enabled');
    const upd = await c.from('arbiter_sync_settings').update({enabled:false}).eq('singleton', true).select('enabled');
    const links = await c.from('arbiter_sync_links').select('doc_id');
    const pub = await c.rpc('arbiter_publish_flags', {p_run_id:1, p_review:[], p_duplicates:[]});
    const app = await c.rpc('arbiter_apply_source', {p_level:'V', p_uid:'G-1', p_revision:0, p_snapshot:{}});
    const url = await c.rpc('arbiter_feed_url', {p_level:'V'});
    const s = await c.auth.getSession();
    return {runs:(runs.data||[]).length, set:(set.data||[]).length, upd:upd.error?upd.error.code:(upd.data||[]).length, links:links.error?links.error.code:(links.data||[]).length,
      pub:pub.error&&pub.error.code, app:app.error&&app.error.code, url:url.error&&url.error.code, token:s.data.session.access_token};`);
  let worker = 0;
  try { worker = (await fetch(WORKER, { method: 'POST', headers: { authorization: 'Bearer ' + r.token } })).status; } catch (e) { worker = String(e); }
  delete r.token;
  const enabled = sql('select enabled from arbiter_sync_settings');
  check('coach cannot read runs or settings, change the toggle, or call sync RPCs', r.runs === 0 && r.set === 0 && (r.upd === 0 || typeof r.upd === 'string') && r.links !== undefined && typeof r.links === 'string' && r.pub === '42501' && r.app === '42501' && r.url === '42501' && enabled === 't', JSON.stringify(r) + ' enabled=' + enabled);
  check('coach token cannot run the sync worker', worker === 401, 'worker HTTP ' + worker);
});

await step('clearing a note saves', async () => {
  await go(page, 'calendar/' + day('2026-12-08'));
  await page.waitForSelector('[data-act="editEvent"][data-id="n1"]');
  await editEvent(page, 'n1', { note: '' });
  await page.waitForTimeout(600);
  const d = doc('events', 'n1');
  check('clearing a note on an event saves', !d.note, 'db note=' + JSON.stringify(d.note) + ' keys=' + Object.keys(d).join(','));
});

await step('undo after delete', async () => {
  await go(page, 'schedule/v');
  await page.click('[data-act="editGame"][data-id="g9"]');
  await page.waitForSelector('#sheetform');
  await page.click('#sheetroot [data-act="sheetDelete"]');
  await page.waitForTimeout(500);
  const btns = await page.evaluate(() => [...document.querySelectorAll('dialog button, .modal button, #sheetroot button, #confirm button')].map(b => b.textContent.trim()).filter(Boolean));
  await page.locator('button', { hasText: /^Delete/ }).last().click();
  await page.waitForSelector('#toast .undo', { timeout: 6000 });
  const gone = doc('games', 'g9') === null;
  await page.click('#toast .undo');
  await page.waitForTimeout(1500);
  const back = doc('games', 'g9');
  const t = await toasts(page);
  check('Undo right after deleting a game restores it', gone && back && back.date === day('2026-12-20') && !t.some(x => /changed on the server|Couldn't/.test(x)), `deleted=${gone} restored=${!!back} toasts=${JSON.stringify(t.slice(-3))}`);
  // and the restored game can still be saved (version is known again)
  await page.click('[data-act="editGame"][data-id="g9"]');
  await page.waitForSelector('#sheetform');
  await page.click('#sheetroot button.btn.gold');
  await page.waitForSelector('#sheetform', { state: 'detached', timeout: 8000 });
  check('restored game saves again without a stale-save error', !(await toasts(page)).some(x => /changed on the server/.test(x)));
});

await step('three quick saves', async () => {
  await go(page, 'schedule/c');
  const before = (await toasts(page)).length;
  for (const n of [1, 2, 3]) await editEvent(page, 'e2', { note: 'quick save ' + n });
  await page.waitForTimeout(2500);
  const t = (await toasts(page)).slice(before);
  check('three quick saves to one document produce no stale-save error', doc('events', 'e2').note === 'quick save 3' && !t.some(x => /changed on the server|Couldn't/.test(x)), `db note=${doc('events', 'e2').note}; toasts=${JSON.stringify(t)}`);
  // and one more after the realtime echoes have all landed
  await editEvent(page, 'e2', { note: 'after echoes' });
  await page.waitForTimeout(800);
  check('a fourth save after the echoes also succeeds', doc('events', 'e2').note === 'after echoes');
});

await step('cancelled games', async () => {
  const p0 = feedPath('jv.ics'); writeFileSync(p0, readFileSync(p0, 'utf8').replace('UID:E-3\n', 'UID:E-3\nSTATUS:CANCELLED\n'));
  const r = sync();
  const eid = sql(`select doc_id from arbiter_sync_links where source_uid='E-3'`);
  await go(page, 'schedule/jv'); await settle(page);
  const c = await chips(page, 'editEvent', eid);
  check('a game Arbiter cancels shows "Cancelled" to the coach, without a reload', r.status === 'ok' && doc('events', eid).cancelled === true && c && c.includes('Cancelled') && !c.includes('Differs from Arbiter'), JSON.stringify(c));
  await go(page, 'calendar/' + day('2026-12-16')); await page.waitForTimeout(500);
  const cal = await chips(page, 'editEvent', eid);
  check('...and in the calendar day list', cal && cal.includes('Cancelled'), JSON.stringify(cal));
  // players see Cancelled and no sync badges or panel
  const P = await open();
  await loginPlayer(P.page);
  await go(P.page, 'schedule/jv'); await P.page.waitForTimeout(800);
  const txt = await P.page.evaluate(() => document.body.innerText);
  const chipsAll = await P.page.evaluate(() => [...document.querySelectorAll('.arbrow .chip')].map(x => x.textContent.trim()));
  check('a player sees "Cancelled" but no sync badges or panel', chipsAll.length === 1 && chipsAll[0] === 'Cancelled' && !/Arbiter/.test(txt), JSON.stringify(chipsAll));
  await P.browser.close();
});

await step('missing from feed', async () => {
  genFeeds(5);
  const r = sync();
  await reload(page);
  await go(page, 'schedule/c');
  const cs = await cardTexts(page); const p = cs.join(' | ');
  const rows = cs.filter(l => /Arbiter no longer lists/.test(l)).length;
  check('games removed from the feed are review cards', r.status === 'ok' && rows >= 1 && p.includes(shortDay('2026-12-17') + ' · 4:00 PM · vs Hawks') && doc('events', 'arb-c-d4830411faa4c893') !== null && doc('games', 'g1') !== null, `run ${r.status}; rows=${rows}`);
});
check('no page errors in the coach session', C.errors.length === 0, C.errors.join(' | ').slice(0, 300));
await C.browser.close();

// ---------------- admin ----------------
const A = await open();
const ap = A.page;
await login(ap, 'admin');
await step('admin toggle', async () => {
  const nav = await ap.evaluate(() => document.querySelectorAll('a[href="#admin"]').length);
  await go(ap, 'admin');
  await ap.click('[data-adtab="sync"]');
  await ap.waitForSelector('[data-act="admSyncToggle"]');
  const txt = await ap.evaluate(() => document.querySelector('main, #app, body').innerText);
  check('admin sees the Calendar sync tab and recent runs', nav > 0 && /Arbiter calendar sync/.test(txt) && /Recent runs/.test(txt) && /Turn off sync/.test(txt), (txt.match(/Recent runs[\s\S]{0,120}/) || [''])[0].replace(/\s+/g, ' '));
  await ap.click('[data-act="admSyncToggle"]');
  await ap.waitForTimeout(1200);
  const off = sql('select enabled from arbiter_sync_settings');
  const label = await ap.textContent('[data-act="admSyncToggle"]');
  const r = sync();
  check('admin toggle turns sync off; the worker then does nothing', off === 'f' && /Turn on sync/.test(label) && (await toasts(ap)).includes('Calendar sync is off') && r.status === 'disabled', `enabled=${off} worker=${r.status}`);
  await ap.click('[data-act="admSyncToggle"]');
  await ap.waitForTimeout(1200);
  const on = sql('select enabled from arbiter_sync_settings');
  check('admin toggle turns sync back on', on === 't' && (await toasts(ap)).includes('Calendar sync is on'), 'enabled=' + on);
  await go(ap, 'schedule/v');
  check('admin also sees the review panel', /Needs review/.test(await panel(ap)));
});
check('no page errors in the admin session', A.errors.length === 0, A.errors.join(' | ').slice(0, 300));
await A.browser.close();

done();
