// The page against a database that has none of the Arbiter tables or functions. Merging deploys index.html before
// the migrations are applied, so the page must stay quiet. Simulated with the database API's own "not found" answers.
import { open, login, go, reset, toasts, checker } from './lib.mjs';

const { check, done } = checker();
reset();
async function session(who) {
  const s = await open(); let hits = 0;
  await s.page.route(/\/rest\/v1\/rpc\/arbiter_/, r => { hits++; r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'PGRST202', details: null, hint: null, message: 'Could not find the function public.arbiter_sync_status without parameters in the schema cache' }) }); });
  await s.page.route(/\/rest\/v1\/arbiter_sync_/, r => { hits++; r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'PGRST205', details: null, hint: null, message: "Could not find the table 'public.arbiter_sync_flags' in the schema cache" }) }); });
  await login(s.page, who);
  return { ...s, hits: () => hits };
}
const arbBits = page => page.evaluate(() => ({ panel: document.querySelectorAll('.arbpanel').length, banner: [...document.querySelectorAll('.banner')].filter(b => /review/i.test(b.innerText)).length,
  badges: [...document.querySelectorAll('.chip')].filter(c => /Arbiter|Kept|Duplicate/i.test(c.innerText)).length, split: document.querySelectorAll('.schsplit').length, rows: document.querySelectorAll('.li,.ev,.card').length }));
for (const who of ['coach', 'admin']) {
  const { browser, page, errors, hits } = await session(who);
  const seen = {};
  for (const h of ['home', 'calendar', 'schedule/v', 'schedule/jv', 'schedule/c']) { await go(page, h); await page.waitForTimeout(900); seen[h] = await arbBits(page); }
  check(`${who}: Home, Calendar and Game schedule render with no review panel, banner, badge or split`, !Object.values(seen).some(x => x.panel || x.banner || x.badges || x.split) && Object.values(seen).every(x => x.rows > 0), JSON.stringify(seen['schedule/v']));
  await go(page, 'schedule/v'); await page.waitForTimeout(600);
  await page.locator('[data-act="editGame"]').first().click(); await page.waitForSelector('#sheetform');
  const warn = await page.locator('#arbwarnbox').count() ? (await page.locator('#arbwarnbox').innerText()).trim() : '';
  check(`${who}: the game edit sheet opens with no Arbiter warning`, warn === '', warn.slice(0, 80));
  await page.locator('#sheetroot button', { hasText: /^Cancel$/ }).click();
  if (who === 'admin') {
    await go(page, 'admin'); await page.waitForTimeout(800); await page.click('[data-adtab="sync"]'); await page.waitForTimeout(1200);
    const txt = await page.evaluate(() => (document.querySelector('main') || document.body).innerText.replace(/\s+/g, ' '));
    check('admin: the Calendar sync tab says it could not load, and offers to try again', /Couldn't load calendar sync/.test(txt) && /Try again/.test(txt), (txt.match(/Couldn't load.{0,120}/) || [''])[0]);
  }
  check(`${who}: no error toasts`, (await toasts(page)).length === 0, JSON.stringify(await toasts(page)));
  check(`${who}: no page errors (sync requests answered "not found": ${hits()})`, errors.length === 0 && hits() > 0, errors.join(' | '));
  await browser.close();
}
done();
