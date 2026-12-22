// Saving and page rendering with the sync code in place: quick saves to one item, the varsity schedule row with
// its sync badge, a game save, every menu page, and the Home banner.
import { open, login, reload, go, sql, reset, toasts, checker } from './lib.mjs';
import { day } from './dates.mjs';

const { check, done } = checker();
reset();
sql(`insert into docs(coll,id,data) values ('events','t-save','{"kind":"practice","who":"all","teams":["JV"],"title":"Save test practice","date":"${day('2027-02-10')}","start":"15:00","end":"16:00","author":"coach","ts":1}');
update docs set data = data || '{"time":"8:15 PM"}', updated_at=clock_timestamp() where id='g1';`);
const { browser, page, errors } = await open();
await login(page, 'coach');
const bad = t => t.some(x => /changed on the server|stale|couldn|failed|try again/i.test(x));

await go(page, 'calendar/' + day('2027-02-10')); await page.waitForTimeout(800);
const save = async start => { await page.click('[data-act="editEvent"][data-id="t-save"]'); await page.waitForSelector('#sheetform'); await page.fill('#sf-start', start); await page.click('#sheetroot button.btn.gold'); await page.waitForSelector('#sheetform', { state: 'detached', timeout: 8000 }); };
await save('15:10'); await save('15:20'); await save('15:30'); await page.waitForTimeout(2500); await save('15:40'); await page.waitForTimeout(1500);
const t1 = await toasts(page);
check('four saves to one event (three quick, one after the echoes) all land, with no stale-save error', sql(`select data->>'start' from docs where id='t-save'`) === '15:40' && !bad(t1), JSON.stringify(t1));

await go(page, 'schedule/v'); await page.waitForTimeout(900);
const rows = await page.evaluate(() => [...document.querySelectorAll('.li')].filter(r => r.querySelector('[data-act="editGame"]')).map(r => ({ id: r.querySelector('[data-act="editGame"]').dataset.id, meta: !!r.querySelector('.gmeta'), badge: [...r.querySelectorAll('.arbrow .chip')].map(c => c.innerText.trim()) })));
const g1 = rows.find(r => r.id === 'g1');
check('varsity rows render with their pencil, and a game that differs from Arbiter shows its badge', rows.length >= 3 && rows.every(r => r.meta) && !!g1 && g1.badge.includes('Differs from Arbiter'), JSON.stringify(rows.map(r => [r.id.slice(0, 8), r.badge])));

await page.click('[data-act="editGame"][data-id="g9"]'); await page.waitForSelector('#sheetform'); await page.click('#sheetroot button.btn.gold'); await page.waitForSelector('#sheetform', { state: 'detached', timeout: 8000 });
check('a varsity game opens and saves without error', !bad((await toasts(page)).slice(t1.length)), JSON.stringify((await toasts(page)).slice(t1.length)));

const hashes = [...new Set(await page.evaluate(() => [...document.querySelectorAll('nav a[href^="#"], aside a[href^="#"]')].map(a => a.getAttribute('href'))))];
const empty = [];
for (const h of hashes) { await go(page, h.slice(1)); await page.waitForTimeout(500); if (await page.evaluate(() => (document.querySelector('main') || document.body).innerText.trim().length) < 20) empty.push(h); }
check('every menu page renders', empty.length === 0 && hashes.length > 5, `${hashes.join(' ')}${empty.length ? ' EMPTY: ' + empty.join(' ') : ''}`);

await go(page, 'home'); await page.waitForTimeout(600);
check('Home shows the review banner when items need review', await page.evaluate(() => [...document.querySelectorAll('.banner')].some(b => /need.* review/i.test(b.innerText))));
check('no page errors', errors.length === 0, errors.join(' | ').slice(0, 400));
await browser.close();
done();
