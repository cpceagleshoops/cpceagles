// The review dialog on fixture feeds: select a card ("On the schedule" or "Arbiter update"), then Update schedule.
// Covers adding on an open day, dropping an update and its return, a game moved to another date and the
// two-week window, updating or keeping a game on the same day, linked games that differ, and a game Arbiter dropped.
import { open, login, reload, go, sql, doc, sync, reset, toasts, cardTexts, hasCard, openDlg, dlg, closeDlg, settleCard,
  showAllLevels, flagList, checker } from './lib.mjs';
import { day, monthDay } from './dates.mjs';

const { check, step, done } = checker();
const shows = (text, ymd) => new RegExp(monthDay(ymd) + '\\b').test(text);
const linkOf = uid => sql(`select doc_id from arbiter_sync_links where source_uid='${uid}'`);
const linked = id => sql(`select count(*) from arbiter_sync_links where doc_id='${id}'`) === '1';
const state = (id, field) => sql(`select case when acknowledged ? '${field}' then 'kept' else 'none' end from arbiter_sync_links where doc_id='${id}'`);
const last = async page => (await toasts(page)).at(-1) || '';

// Baseline: G-2 (Varsity, Dec 10) and E-2 (JV, Dec 12) are in review with nothing on their day.
reset();
// Staged on top of it. Each unlinked game stays on its day, so its Arbiter game goes to review.
const e1 = 'e1', e2 = 'e2', e3 = linkOf('E-3'), g3 = linkOf('G-3'), c2 = linkOf('C-2');
sql(`
delete from arbiter_sync_links where source_uid in ('E-1','C-1','E-3','G-3');
update docs set data = data || '{"start":"16:30","end":"18:00"}', updated_at=clock_timestamp() where id='${e1}';   -- both times differ
update docs set data = data || '{"end":"17:45"}', updated_at=clock_timestamp() where id='${e2}';                     -- end time only
update docs set data = data || '{"title":"vs Bears Prep"}', updated_at=clock_timestamp() where id='${e3}';           -- name only
update docs set data = data || '{"time":"6:00 PM"}', updated_at=clock_timestamp() where id='${g3}';                  -- varsity tip-off
update docs set data = data || '{"time":"8:15 PM"}', updated_at=clock_timestamp() where id='g1';                     -- linked, differs
update docs set data = data || '{"start":"17:00","end":"18:30"}', updated_at=clock_timestamp() where id='${c2}';    -- linked, differs
insert into docs(coll,id,data) values ('events','t-gone','{"kind":"game","who":"all","teams":["C"],"title":"vs Dropped","date":"${day('2027-02-20')}","start":"16:00","end":"17:30"}');
insert into arbiter_sync_links(source_level,source_uid,doc_coll,doc_id,source_snapshot) values
  ('C','T-GONE','events','t-gone','{"date":"${day('2027-02-20')}","start":"16:00","end":"17:30","cancelled":false}');`);
const r0 = sync();
console.log('staged:', r0.status, flagList());

const { browser, page, errors } = await open();
await login(page, 'coach');
await showAllLevels(page);

await step('add on an open day', async () => {
  await openDlg(page, 'E-2'); const d = await dlg(page);
  check('nothing that day: two selectable cards, Update disabled, no separate Add or Drop button', JSON.stringify(d.picks) === '["ignore","add"]' && d.updateOff === true && JSON.stringify(d.acts) === '["Update schedule"]' && /Nothing for JV that day/.test(d.text), JSON.stringify(d.acts) + ' ' + JSON.stringify(d.picks));
  await page.click('.arbdlg button.arbev[data-v="ignore"]'); await page.click('.arbdlg button.arbev[data-v="add"]');
  check('selecting a card marks only that card and enables Update', (await page.locator('.arbdlg button.arbev.on').count()) === 1 && (await dlg(page)).updateOff === false);
  await page.click('.arbdlg [data-act="arbApply"]'); await page.waitForTimeout(2000);
  const id = linkOf('E-2'); const x = id ? doc('events', id) : null;
  check('Arbiter card + Update adds the game, linked', !!x && x.date === day('2026-12-12') && x.start === '18:30' && !(await hasCard(page, 'E-2')) && /Added to the schedule/.test(await last(page)), await last(page));
});

await step('moved game and the two-week window', async () => {
  const put = async date => { sql(`insert into docs(coll,id,data) values ('opps','ea','{"name":"Eastlake"}') on conflict (coll,id) do nothing;
    insert into docs(coll,id,data) values ('games','t-moved','{"date":"${date}","time":"6:00 PM","opp":"ea","site":"home","home":true,"lg":false}')
      on conflict (coll,id) do update set data=excluded.data, updated_at=clock_timestamp()`); await reload(page); await showAllLevels(page); };
  const look = async () => { await openDlg(page, 'G-2'); const d = await dlg(page); await closeDlg(page); return d; };
  await put(day('2026-12-12')); let d = await look();
  check('the same opponent two days away is shown beside the update, with Arbiter\'s date highlighted', shows(d.text, '2026-12-12') && shows(d.hot.join(), '2026-12-10') && JSON.stringify(d.picks) === '["reject","accept"]', `hot=${JSON.stringify(d.hot)} acts=${JSON.stringify(d.acts)}`);
  await put(day('2026-12-24')); d = await look();
  check('14 days away is still offered', shows(d.text, '2026-12-24'));
  await put(day('2026-12-25')); d = await look();
  check('15 days away is not offered', !shows(d.text, '2026-12-25') && /Nothing for Varsity that day/.test(d.text));
  sql(`delete from docs where coll='games' and id='t-moved'`); await reload(page); await showAllLevels(page);
});

await step('drop an update', async () => {
  await settleCard(page, 'G-2', 'ignore');
  check('schedule card + Update leaves the schedule alone and drops the update', linkOf('G-2').startsWith('ignored-') && !(await hasCard(page, 'G-2')) && /Schedule kept as is/.test(await last(page)), await last(page));
  let r = sync(); await page.waitForTimeout(2500);
  check('a dropped update stays away on the next run', r.status === 'ok' && !(await hasCard(page, 'G-2')) && !/G-2/.test(flagList()), flagList());
  sql(`update arbiter_sync_links set source_snapshot = source_snapshot || '{"time":"09:00"}' where source_uid='G-2'`);
  r = sync(); await page.waitForTimeout(2500);
  check('when Arbiter\'s details differ from what was dropped it returns for review, and is not added', r.status === 'ok' && (await hasCard(page, 'G-2')) && sql(`select count(*) from docs where coll='games' and data->>'date'='${day('2026-12-10')}'`) === '0', flagList());
});

await step('move a game', async () => {
  sql(`insert into docs(coll,id,data) values ('games','t-moved','{"date":"${day('2026-12-12')}","time":"6:00 PM","opp":"ea","site":"home","home":true,"lg":false}')`);
  await reload(page); await showAllLevels(page);
  await settleCard(page, 'G-2', 'accept');
  check('Arbiter card + Update moves the game to Arbiter\'s date; one game remains', doc('games', 't-moved').date === day('2026-12-10') && linked('t-moved') && sql(`select count(*) from docs where coll='games' and data->>'opp'='ea'`) === '1', doc('games', 't-moved').date);
});

await step('update or keep a game on the same day', async () => {
  await openDlg(page, 'E-1'); let d = await dlg(page);
  check('a game that day: Update, Add as a new game, Edit, Drop this update', d.acts.length === 4 && d.acts[0] === 'Update schedule' && d.acts[1] === 'Add as a new game' && /^Edit /.test(d.acts[2]) && d.acts[3] === 'Drop this update' && JSON.stringify(d.picks) === '["reject","accept"]' && d.updateOff === true, JSON.stringify(d.acts));
  await closeDlg(page);
  await settleCard(page, 'E-1', 'accept');
  let x = doc('events', e1);
  check('Arbiter card + Update writes both times together and links the game', x.start === '18:30' && x.end === '20:00' && linked(e1) && /Schedule updated/.test(await last(page)), `${x.start}-${x.end}`);
  await openDlg(page, 'C-1'); d = await dlg(page); await closeDlg(page);
  check('end-time difference offers no add', !d.acts.some(a => /^Add/.test(a)), JSON.stringify(d.acts));
  await settleCard(page, 'C-1', 'reject');
  x = doc('events', e2);
  check('schedule card + Update leaves the game alone, links it, and marks the difference kept', x.end === '17:45' && linked(e2) && state(e2, 'end') === 'kept' && !(await hasCard(page, 'C-1')) && /Schedule kept as is/.test(await last(page)), `${x.end} ${state(e2, 'end')}`);
  await openDlg(page, 'E-3'); await page.click('.arbdlg button.arbev[data-v="reject"]'); d = await dlg(page);
  check('name-only difference: Update waits until the coach confirms it is the same game', d.updateOff === true && /Different opponent/i.test(d.text) && /Arbiter has Bears\b/.test(d.text) && /The schedule has Bears Prep/.test(d.text), d.text.slice(-200));
  await page.check('#arbsame'); await page.click('.arbdlg [data-act="arbApply"]'); await page.waitForTimeout(2000);
  check('name-only difference: the game links and keeps its title', doc('events', e3).title === 'vs Bears Prep' && linked(e3));
  await settleCard(page, 'G-3', 'accept');
  check('varsity: Arbiter card writes the tip-off', doc('games', g3).time === '19:00' && linked(g3), doc('games', g3).time);
});

await step('linked games that differ', async () => {
  await openDlg(page, c2); const d = await dlg(page); await closeDlg(page);
  check('a linked game that differs has the same two cards and no per-field buttons', JSON.stringify(d.picks) === '["reject","accept"]' && JSON.stringify(d.acts) === '["Update schedule","Edit event"]', JSON.stringify(d.acts));
  await settleCard(page, c2, 'accept');
  const x = doc('events', c2);
  check('Arbiter card sets start and end together', x.start === '16:00' && x.end === '17:30' && !(await hasCard(page, c2)), `${x.start}-${x.end}`);
  await settleCard(page, 'g1', 'reject');
  check('schedule card keeps the tip-off and clears the card', doc('games', 'g1').time === '8:15 PM' && state('g1', 'time') === 'kept' && !(await hasCard(page, 'g1')));
});

await step('a game Arbiter no longer lists', async () => {
  await openDlg(page, 'T-GONE'); const d = await dlg(page);
  check('two selectable cards (keep, delete), Update and Edit only', JSON.stringify(d.picks) === '["keep","delete"]' && JSON.stringify(d.acts) === '["Update schedule","Edit event"]' && /No longer listed/.test(d.text), JSON.stringify(d.acts));
  await page.click('.arbdlg button.arbev[data-v="delete"]'); await page.click('.arbdlg [data-act="arbApply"]'); await page.waitForTimeout(800);
  const confirm = await page.evaluate(() => { const c = document.querySelector('#cfmroot'); return c ? c.innerText.replace(/\s+/g, ' ') : ''; });
  check('Arbiter card + Update asks to confirm the delete', /delete/i.test(confirm) && doc('events', 't-gone') !== null, confirm.slice(0, 80));
  await page.locator('#cfmroot button', { hasText: /^Cancel$/ }).first().click(); await page.waitForTimeout(300);
  await settleCard(page, 'T-GONE', 'keep');
  check('schedule card + Update keeps the game and stops following Arbiter for it', doc('events', 't-gone') !== null && !linked('t-gone') && !(await hasCard(page, 'T-GONE')) && /Kept on the schedule/.test(await last(page)), await last(page));
});

await step('after the next run', async () => {
  const r = sync(); await page.waitForTimeout(2500);
  const cs = await cardTexts(page);
  check('the next sync run is ok and nothing settled comes back', r.status === 'ok' && flagList() === '' && cs.length === 0, `${r.status} flags=[${flagList()}] cards=${cs.length}`);
  await go(page, 'home'); await page.waitForTimeout(500);
  check('with nothing to review, Home shows no review banner and the Calendar no panel', !(await page.evaluate(() => [...document.querySelectorAll('.banner')].some(b => /review/i.test(b.innerText)))));
});
check('no page errors', errors.length === 0, errors.join(' | ').slice(0, 300));
await browser.close();
done();
