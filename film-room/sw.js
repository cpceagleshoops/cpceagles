// Service worker: side panel, the single writer for the clip library, and Game Film sync with The Nest.
import { runOp } from "./lib/store.js";
import { sync, link, NEST } from "./lib/film.js";

const NEST_TABS = NEST + "*";
const setup = () => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.alarms.get("sync").then((a) => { if (!a) chrome.alarms.create("sync", { periodInMinutes: 5 }); });
};
const inject = (pattern, file, allFrames) => chrome.tabs.query({ url: pattern }).then((tabs) => tabs.forEach((t) => chrome.scripting.executeScript({ target: { tabId: t.id, allFrames }, files: [file] }).catch(() => {})));
chrome.runtime.onInstalled.addListener((d) => {
  setup();
  if (d.reason === "install") chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") });
  // Pages that were open before install/update don't have our scripts yet.
  inject("https://*.nfhsnetwork.com/*", "content.js", true);
  inject(NEST_TABS, "bridge.js", false);
});
chrome.runtime.onStartup.addListener(setup);

// --- The Nest tabs that are signed in as a coach and ready to sync ---
const ready = new Set();
async function readyTab() {
  // The worker sleeps and forgets; any open Nest tab can answer for itself.
  for (const t of await chrome.tabs.query({ url: NEST_TABS })) ready.add(t.id);
  for (const id of ready) {
    try { const r = await chrome.tabs.sendMessage(id, { type: "bridge:ping" }); if (r && r.ready) return id; } catch {}
    ready.delete(id);
  }
  return null;
}
// No Nest tab open: open one in the background, use it, and close it again.
async function borrowTab() {
  const tab = await chrome.tabs.create({ url: NEST, active: false });
  const until = Date.now() + 25000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    try { const r = await chrome.tabs.sendMessage(tab.id, { type: "bridge:ping" }); if (r && r.ready) return tab.id; } catch {}
  }
  chrome.tabs.remove(tab.id).catch(() => {});
  return null;
}
const caller = (tabId) => async (msg) => {
  const r = await chrome.tabs.sendMessage(tabId, { type: "bridge:call", msg });
  if (r && (r.notReady || r.timeout)) throw new Error(r.notReady ? "not_ready" : "timeout");
  return r;
};

const storeApi = {
  all: async () => Object.values((await chrome.storage.local.get("clips")).clips || {}),
  merge: (list) => runOp("merge", [list]),
  purge: (ids) => runOp("purge", [ids]),
};

let running = null, queued = null;
async function runSync({ open = false } = {}) {
  // One pass at a time; a request that comes in during a pass gets one fresh pass after it (things may have changed).
  if (running) { if (!queued) queued = running.catch(() => {}).then(() => { queued = null; return runSync({ open }); }); return queued; }
  running = (async () => {
    const prev = (await chrome.storage.local.get("filmSync")).filmSync || {};
    let tabId = await readyTab(), borrowed = false;
    if (!tabId && open) { tabId = await borrowTab(); borrowed = !!tabId; }
    if (!tabId) {
      const out = { ...prev, connected: false, error: open ? "nest_closed" : prev.error || "" };
      await chrome.storage.local.set({ filmSync: out });
      return out;
    }
    try {
      const call = caller(tabId);
      const r = await sync(call, storeApi, (m) => chrome.tabs.sendMessage(tabId, { type: "bridge:tell", msg: m }).catch(() => {}));
      const out = { ...r, connected: true, error: "" };
      await chrome.storage.local.set({ filmSync: out });
      return out;
    } catch (e) {
      const out = { ...prev, connected: true, error: String(e.message || e) };
      chrome.tabs.sendMessage(tabId, { type: "bridge:tell", msg: { type: "status", fail: Date.now() } }).catch(() => {});
      await chrome.storage.local.set({ filmSync: out });
      return out;
    } finally {
      if (borrowed) setTimeout(() => chrome.tabs.remove(tabId).catch(() => {}), 1500);
    }
  })();
  const mine = running;
  try { return await mine; } finally { if (running === mine) running = null; }
}
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "sync") runSync(); });

// Sync soon after a local change that belongs in The Nest.
let t;
const soon = (ms = 1500) => { clearTimeout(t); t = setTimeout(() => runSync(), ms); };
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== "local" || !ch.clips) return;
  if (Object.values(ch.clips.newValue || {}).some((c) => c.dirty && (c.send || c.seen != null))) soon();
});

const STORE_OPS = new Set(["put", "create", "patch", "merge", "remove", "restore", "purge"]);
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || !msg.type || sender.id !== chrome.runtime.id) return false;
  (async () => {
    try {
      if (msg.type === "store" && STORE_OPS.has(msg.op)) reply({ ok: true, value: await runOp(msg.op, msg.args || []) });
      else if (msg.type === "thumb" && /^[A-Za-z0-9_-]{1,64}$/.test(msg.id) && /^data:image\/jpeg;base64,/.test(msg.dataUrl || "")) { await chrome.storage.local.set({ ["thumb:" + msg.id]: msg.dataUrl }); reply({ ok: true }); }
      else if (msg.type === "bridge:ready" && sender.tab) { ready.add(sender.tab.id); soon(300); reply({ ok: true }); }
      else if (msg.type === "bridge:off" && sender.tab) { ready.delete(sender.tab.id); reply({ ok: true }); }
      else if (msg.type === "film:sync") reply({ ok: true, result: await runSync({ open: !!msg.open }) });
      else if (msg.type === "film:link" && msg.ref && typeof msg.url === "string") {
        let tabId = await readyTab(), borrowed = false;
        if (!tabId) { tabId = await borrowTab(); borrowed = !!tabId; }
        if (!tabId) { reply({ ok: false, error: "nest_closed" }); return; }
        try {
          const r = await link(caller(tabId), msg.url, { kind: msg.ref.kind, id: msg.ref.id }, msg.replace || "");
          if (borrowed) setTimeout(() => chrome.tabs.remove(tabId).catch(() => {}), 8000);
          reply({ ok: !!(r && r.ok), changed: !!(r && r.changed), result: r && r.ok ? await runSync() : null });
        } catch (e) { reply({ ok: false, error: String(e.message || e) }); }
      }
      else if (msg.type === "inject" && Number.isInteger(msg.tabId)) { await chrome.scripting.executeScript({ target: { tabId: msg.tabId, allFrames: true }, files: ["content.js"] }); reply({ ok: true }); }
      else reply({ ok: false, error: "unknown" });
    } catch (e) { reply({ ok: false, error: String(e.message || e) }); }
  })();
  return true;
});

chrome.commands.onCommand.addListener((command, tab) => { if (command === "open-panel" && tab) chrome.sidePanel.open({ tabId: tab.id }).catch(() => {}); });
