// Shared helpers for the browser tests. Local stack only; see README.md.
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const WORK = join(HERE, '.work');
const env = Object.fromEntries(readFileSync(join(WORK, 'env.sh'), 'utf8').split('\n')
  .map(l => l.match(/^export (\w+)="(.*)"$/)).filter(Boolean).map(m => [m[1], m[2]]));
export const API_URL = env.SUPABASE_URL, PUBLISHABLE_KEY = env.PUBLISHABLE_KEY, SERVICE_ROLE_KEY = env.SUPABASE_SERVICE_ROLE_KEY;
// localhost and 127.0.0.1 put the page in device-only mode, so the tests use a mapped host name.
export const URL = `http://cpc.test:${env.PAGE_PORT || 8090}/index.html`;
export const PASS = 'local-test-pass-123', TEAM_PASS = 'local-team-pass-123';
export const WORKER = 'http://127.0.0.1:8000/';

export const sql = q => execSync(`"${env.DOCKER}" exec -i ${env.DB_CONTAINER} psql -U postgres -d postgres -At -v ON_ERROR_STOP=1`, { input: q }).toString().trim();
export const doc = (c, id) => { const r = sql(`select data from docs where coll='${c}' and id='${id}'`); return r ? JSON.parse(r) : null; };
export const sync = () => JSON.parse(execSync(`sh "${join(HERE, 'sync.sh')}"`).toString());
export const reset = () => execSync(`sh "${join(HERE, 'reset.sh')}"`, { stdio: 'ignore' });
export const genFeeds = stage => execSync(`sh "${join(HERE, 'gen-feeds.sh')}" ${stage}`);
export const feedPath = file => join(WORK, 'feeds', file);
export const feedEdit = (file, uid, field, value) => {
  const p = feedPath(file), s = readFileSync(p, 'utf8');
  const re = new RegExp(`(UID:${uid}\\n(?:(?!END:VEVENT)[\\s\\S])*?${field}:)[^\\n]*`);
  if (!re.test(s)) throw new Error('feed edit missed ' + uid);
  writeFileSync(p, s.replace(re, `$1${value}`));
};
export const flagList = () => sql(`select source_level||':'||source_uid||':'||reason from arbiter_sync_flags where kind='review' order by 1`).replace(/\n/g, ' ');

export async function open() {
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP cpc.test 127.0.0.1'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  // Deliberate permission probes and missing-table checks answer 400/403/404; those are not page errors.
  page.on('console', m => { if (m.type() === 'error' && !/404|favicon|ERR_|status of 40[03]/.test(m.text())) errors.push('console: ' + m.text()); });
  return { browser, ctx, page, errors };
}
export async function signedIn(page) {
  await page.getByText('Sign out').first().waitFor({ timeout: 15000 });
  const got = page.getByRole('button', { name: 'Got it' }); if (await got.count()) await got.first().click();
  await page.waitForTimeout(1200);
  await watchToasts(page);
}
export async function login(page, who) {
  await page.goto(URL);
  await page.waitForSelector('[data-lgu="coach"]');
  await page.click('[data-lgu="coach"]');
  await page.fill('#lg-email', `${who}.test@example.test`);
  await page.fill('#lg-pass', PASS);
  await page.keyboard.press('Enter');
  await signedIn(page);
}
export async function loginPlayer(page) {
  await page.goto(URL);
  await page.waitForSelector('[data-lgu="player"]'); await page.click('[data-lgu="player"]');
  await page.fill('#lg-pass', TEAM_PASS); await page.keyboard.press('Enter');
  await signedIn(page);
}
export const reload = async page => { await page.reload(); await signedIn(page); };
export const go = async (page, hash) => { await page.evaluate(h => { location.hash = h; }, hash); await page.waitForTimeout(500); };
export const watchToasts = page => page.evaluate(() => {
  window.__toasts = [];
  const t = document.querySelector('#toast');
  const rec = () => { const x = t.textContent.trim(); if (x && window.__toasts.at(-1) !== x) window.__toasts.push(x); };
  new MutationObserver(rec).observe(t, { childList: true, subtree: true, characterData: true });
});
export const toasts = page => page.evaluate(() => window.__toasts.slice());

// The review panel and its dialog. A card is found by the id inside its key: a document id, or an Arbiter UID.
export const cardTexts = page => page.evaluate(() => [...document.querySelectorAll('.arbpanel .arbcard')].map(c => c.innerText.replace(/\s+/g, ' ').trim()));
export const hasCard = (page, id) => page.evaluate(i => [...document.querySelectorAll('.arbpanel .arbcard')].some(c => c.dataset.key.split(/[^A-Za-z0-9-]+/).includes(i)), id);
export const openDlg = async (page, id) => {
  await page.evaluate(i => [...document.querySelectorAll('.arbpanel .arbcard')].find(c => c.dataset.key.split(/[^A-Za-z0-9-]+/).includes(i)).click(), id);
  await page.waitForSelector('.arbdlg');
};
export const dlg = page => page.evaluate(() => { const d = document.querySelector('.arbdlg'); return d ? {
  text: d.innerText.replace(/\s+/g, ' '), picks: [...d.querySelectorAll('button.arbev')].map(b => b.dataset.v),
  acts: [...d.querySelectorAll('.arbacts button')].map(b => b.innerText.trim()), hot: [...d.querySelectorAll('.arbdiff')].map(e => e.innerText.trim()),
  updateOff: d.querySelector('[data-act="arbApply"]') ? d.querySelector('[data-act="arbApply"]').disabled : null } : null; });
export const closeDlg = async page => { if (await page.locator('.arbdlg').count()) await page.click('.arbdlg [data-act="arbClose"]'); };
export const dlgText = async (page, id) => { await openDlg(page, id); const d = await dlg(page); await closeDlg(page); return d.text; };
// Select a card ("accept", "add", "delete" are the Arbiter card; "reject", "ignore", "keep" the schedule card) and press Update schedule.
export const settleCard = async (page, id, v) => { await openDlg(page, id); await page.click(`.arbdlg button.arbev[data-v="${v}"]`); await page.click('.arbdlg [data-act="arbApply"]'); await page.waitForTimeout(2000); };
export const showAllLevels = async page => { await go(page, 'calendar'); await page.waitForTimeout(800); await page.click('[data-act="calLevel"][data-v="all"]'); await page.waitForTimeout(400); };

export function checker() {
  const results = [];
  const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(name + ' (threw)', false, String(e.message).split('\n')[0]); } };
  const done = () => { const failed = results.filter(r => !r.ok); console.log(`\n${results.length - failed.length}/${results.length} passed`); process.exitCode = failed.length ? 1 : 0; };
  return { check, step, done };
}
