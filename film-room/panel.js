import { fmt, parseT, esc, norm, clipLabel, matchup, clipLen, deepLink, gameKeyFromUrl } from "./lib/util.js";
import { allClips, patchClip, deleteClip, restoreClip, settings as getSettings, setSettings, thumb as getThumb } from "./lib/store.js";

/* ============================ state ============================ */
const S = {
  tab: "game", tabId: null, tabUrl: "", port: null, meta: null, vs: null,
  clips: [], thumbs: new Map(), editing: null, settings: null,
  film: {}, pick: null,
  q: "", fopp: "", reel: null, pendingUndo: null,
};
const $ = (s, r = document) => r.querySelector(s);
const app = $("#app");
const isGameUrl = (u) => /^https:\/\/[^/]*nfhsnetwork\.com\/events\/[^/]+\/[^/?#]+/.test(u || "");
const send = (m) => chrome.runtime.sendMessage(m).catch((e) => ({ ok: false, error: e.message }));
const oppOf = (c) => (c.teams || []).find((t) => !/cedar park christian/i.test(t) || /lynnwood/i.test(t)) || (c.gameTitle || "").split(" - ")[0] || "Unsorted";
const gameState = (key) => (S.film.games || {})[key] || null;
const gameClips = () => (S.meta && S.meta.key ? S.clips.filter((c) => c.gameKey === S.meta.key).sort((a, b) => a.start - b.start) : []);
const ICON = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l12.5-7.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4.5" width="4" height="15" rx="1"/><rect x="14" y="4.5" width="4" height="15" rx="1"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M11 6 5 12l6 6M19 6l-6 6 6 6"/></svg>',
  fwd: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m13 6 6 6-6 6M5 6l6 6-6 6"/></svg>',
  stepb: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M15 6 9 12l6 6M6 6v12"/></svg>',
  stepf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m9 6 6 6-6 6M18 6v12"/></svg>',
  loop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M17 2l3 3-3 3M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3M20 13v2a4 4 0 0 1-4 4H4"/></svg>',
  pen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>',
};

/* ============================ data ============================ */
async function loadData() {
  const st = await chrome.storage.local.get(["filmSync"]);
  S.clips = await allClips();
  S.settings = await getSettings();
  S.film = st.filmSync || {};
}
async function thumbFor(id) {
  if (S.thumbs.has(id)) return S.thumbs.get(id);
  S.thumbs.set(id, null);
  const t = await getThumb(id);
  S.thumbs.set(id, t);
  if (t) document.querySelectorAll(`[data-th="${CSS.escape(id)}"]`).forEach((el) => { el.innerHTML = `<img src="${t}" alt="">` + el.dataset.extra; });
  return t;
}
/* ============================ tab + port ============================ */
async function attach() {
  const forced = +new URLSearchParams(location.search).get("tabId"); // used when the panel is opened as a page (testing)
  if (!S.winId && !forced) S.winId = (await chrome.windows.getCurrent()).id;
  const [tab] = forced ? [await chrome.tabs.get(forced).catch(() => null)] : await chrome.tabs.query({ active: true, windowId: S.winId });
  if (!tab) return;
  if (tab.id === S.tabId && tab.url === S.tabUrl && S.port) return;
  S.tabId = tab.id; S.tabUrl = tab.url || "";
  if (S.port) { try { S.port.disconnect(); } catch {} S.port = null; }
  S.vs = null; S.meta = null;
  if (isGameUrl(tab.url)) {
    try {
      const port = chrome.tabs.connect(tab.id, { name: "efc-room", frameId: 0 });
      S.port = port;
      port.onMessage.addListener(onPort);
      port.onDisconnect.addListener(() => {
        if (S.port !== port) return;
        S.port = null; S.vs = null; S.tabUrl = ""; renderSoon();
        S.tries = (S.tries || 0) + 1;
        if (S.tries === 1) send({ type: "inject", tabId: tab.id }); // page opened before the extension: add the script
        if (S.tries <= 8) setTimeout(attach, Math.min(10000, 600 * 2 ** (S.tries - 1)));
      });
      port.onMessage.addListener(() => { S.tries = 0; });
      port.postMessage({ op: "hello" });
    } catch { S.port = null; }
  }
  render();
}
chrome.tabs.onActivated.addListener((i) => { if (!S.winId || i.windowId === S.winId) { S.tries = 0; attach(); } });
chrome.tabs.onUpdated.addListener((id, info) => { if (id === S.tabId && (info.url || info.status === "complete")) { S.tabUrl = ""; attach(); } });
chrome.windows.onFocusChanged.addListener((w) => { if (w === S.winId) attach(); });
const post = (m) => { if (S.port) try { S.port.postMessage(m); } catch {} };

function onPort(m) {
  if (m.op === "meta") { S.meta = m.meta; render(); return; }
  if (m.op === "state") {
    const first = !S.vs && m.state;
    const structural = !S.vs !== !m.state || (S.vs && m.state && (!!S.vs.rec !== !!m.state.rec || (S.vs.range && S.vs.range.id) !== (m.state.range && m.state.range.id) || S.vs.paused !== m.state.paused || S.vs.rate !== m.state.rate));
    S.vs = m.state;
    if (m.state && m.state.meta && m.state.meta.key) S.meta = m.state.meta;
    if (first) render();
    else if (structural) { const ae = document.activeElement; if (ae && ae.closest && ae.closest(".ed, .search, form") && $("#deck")) renderDeck(); else render(); }
    else liveUpdate();
    return;
  }
  if (m.op === "rangeEnded") onRangeEnded(m.id);
}

/* ============================ playback ============================ */
function playClip(c, opts = {}) {
  const reelInfo = S.reel ? { i: S.reel.i, n: S.reel.ids.length } : null;
  const payload = { op: "playRange", id: c.id, start: c.start, end: c.end ?? c.start + 10, loop: !!opts.loop, label: clipLabel(c).slice(0, 60), drawing: c.drawing || null, reel: reelInfo };
  if (S.meta && S.meta.key === c.gameKey && S.port) { post(payload); return; }
  // Different game: open it and let the page jump to the clip when the video is ready.
  chrome.storage.local.set({ pendingSeek: { key: c.gameKey, start: c.start, end: c.end ?? c.start + 10, id: c.id, at: Date.now() } });
  const url = deepLink(c.url, c.start);
  if (S.tabId && isGameUrl(S.tabUrl)) chrome.tabs.update(S.tabId, { url });
  else chrome.tabs.create({ url });
  toast("Opening " + (c.gameTitle || "the game") + "…");
}
function startReel(list, title) {
  if (!list.length) return toast("No clips to play");
  S.reel = { ids: list.map((c) => c.id), i: 0, title };
  playClip(list[0]);
  render();
}
function onRangeEnded(id) {
  if (!S.reel) { render(); return; }
  if (S.reel.ids[S.reel.i] !== id) return;
  reelStep(1);
}
function reelStep(d) {
  if (!S.reel) return;
  const i = S.reel.i + d;
  if (i < 0 || i >= S.reel.ids.length) { toast("Reel finished"); S.reel = null; post({ op: "stopRange" }); render(); return; }
  S.reel.i = i;
  const c = S.clips.find((x) => x.id === S.reel.ids[i]);
  if (!c) return reelStep(d);
  playClip(c); render();
}

/* ============================ actions ============================ */
let saveT = null;
async function patch(id, p, quiet) {
  const c = S.clips.find((x) => x.id === id); if (!c) return;
  Object.assign(c, p, { fresh: false });
  try { await patchClip(id, { ...p, fresh: false }); } catch (e) { toast("Couldn't save: " + e.message); return; }
  if (!quiet) flashSaved(c);
}
function flashSaved(c) { const el = $("#saved"); if (el) { el.textContent = c && (c.send || c.seen != null) ? "Saved · syncing to The Nest" : "Saved"; clearTimeout(flashSaved.t); flashSaved.t = setTimeout(() => el && (el.textContent = ""), 1800); } }
// Typing saves after a short pause; anything that re-renders flushes it first so no keystrokes are lost.
let pendingSave = null;
function queueSave(fn) { clearTimeout(saveT); pendingSave = fn; saveT = setTimeout(() => { const f = pendingSave; pendingSave = null; f && f(); }, 350); }
function flushSave() { if (pendingSave) { clearTimeout(saveT); const f = pendingSave; pendingSave = null; f(); } }
async function removeClip(id) {
  const c = S.clips.find((x) => x.id === id); if (!c) return;
  S.pendingUndo = { ...c };
  await deleteClip(id);
  if (S.editing === id) S.editing = null;
  toast("Clip deleted", "Undo", async () => { const u = S.pendingUndo; S.pendingUndo = null; if (u) await restoreClip(u); });
}
async function copyLink(c) { await navigator.clipboard.writeText(deepLink(c.url, c.start)); toast("Link copied · opens right at " + fmt(c.start)); }
function exportCSV(list, name) {
  const q = (s) => { let v = String(s ?? ""); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  const rows = [["Game", "Date", "Start", "End", "Title", "Link"].join(",")].concat(
    list.map((c) => [matchup(c), c.gameDate, fmt(c.start), fmt(c.end), clipLabel(c), deepLink(c.url, c.start)].map(q).join(",")));
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([rows.join("\n")], { type: "text/csv" })); a.download = (name || "clips").replace(/[^\w-]+/g, "_") + ".csv"; a.click();
}

/* ============================ toast ============================ */
function toast(msg, action, fn) {
  const el = $("#toast");
  el.innerHTML = esc(msg) + (action ? ` <button style="color:var(--gold2);font-weight:700;margin-left:8px;pointer-events:auto">${esc(action)}</button>` : "");
  el.classList.add("show");
  if (action) el.querySelector("button").onclick = () => { fn && fn(); el.classList.remove("show"); };
  clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove("show"), action ? 5000 : 2400);
}

/* ============================ render ============================ */
let rs = null;
function renderSoon() { clearTimeout(rs); rs = setTimeout(render, 30); }
function render() {
  flushSave();
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === S.tab));
  $("#who").textContent = S.film.connected ? "Connected to The Nest" : "Game Film in The Nest";
  const focus = document.activeElement && document.activeElement.id ? { id: document.activeElement.id, s: document.activeElement.selectionStart, e: document.activeElement.selectionEnd } : null;
  app.innerHTML = S.tab === "game" ? viewGame() : S.tab === "library" ? viewLibrary() : viewSettings();
  app.insertAdjacentHTML("beforeend", reelBar());
  if (focus) { const el = document.getElementById(focus.id); if (el) { el.focus(); try { el.setSelectionRange(focus.s, focus.e); } catch {} } }
  document.querySelectorAll("[data-th]").forEach((el) => thumbFor(el.dataset.th));
  liveUpdate();
}

function liveUpdate() {
  const v = S.vs; if (!v) return;
  const ck = $("#clock"); if (ck) ck.innerHTML = fmt(v.t) + (v.d ? `<small>/ ${fmt(v.d)}</small>` : "");
  const fill = $("#fill"); if (fill && v.d) fill.style.width = (100 * v.t / v.d) + "%";
  const rk = $("#rk"); if (rk && v.rec && v.d) { rk.style.left = (100 * v.rec.start / v.d) + "%"; rk.style.width = Math.max(0.3, 100 * (v.t - v.rec.start) / v.d) + "%"; }
  const rt = $("#rectime"); if (rt && v.rec) rt.textContent = fmt(v.t - v.rec.start);
}

function viewGame() {
  if (!isGameUrl(S.tabUrl)) {
    return `<div class="empty"><div class="art">🎬</div><h3>Open a game on NFHS Network</h3><p>The Film Room works beside any NFHS game page.</p><p>Your saved clips are in the <b>Library</b> tab.</p>
      <div style="margin-top:14px"><button class="btn" data-a="nfhs">Open CPC on NFHS</button></div></div>`;
  }
  const m = S.meta || {};
  const v = S.vs;
  const gs = m.key ? gameState(m.key) : null;
  const list = gameClips();
  const head = `<div class="game"><h1>${esc(m.title || "Loading game…")}</h1><div class="meta">
      ${m.date ? `<span class="badge">${esc(new Date(m.date + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }))}</span>` : ""}
      ${m.level ? `<span class="badge">${m.level === "V" ? "Varsity" : m.level === "JV" ? "JV" : "C-Team"}</span>` : ""}
      ${gs && gs.state === "linked" ? `<span class="badge gold"><span class="dot ok"></span>In Game Film</span>` : gs && gs.state === "none" ? `<button class="badge gold" data-a="pickgame"><span class="dot warn"></span>Pick the Nest game</button>` : gs && gs.state === "double" ? `<span class="badge"><span class="dot warn"></span>Two Nest games have this film</span>` : ""}
    </div></div>`;
  if (!v) return head + `<div class="empty"><div class="art">▶︎</div><h3>Press play on the game</h3><p>As soon as the video starts, the Film Room takes over.</p><p style="margin-top:8px;color:var(--dim)">If it never connects, reload the NFHS page once.</p></div>` + clipsSection(list);
  const dur = v.d || 1;
  const marks = list.map((c) => `<i class="mk ${v.range && v.range.id === c.id ? "sel" : ""}" style="left:${(100 * c.start / dur).toFixed(2)}%" title="${esc(fmt(c.start) + " " + clipLabel(c))}"></i>`).join("");
  const deck = `<div class="deck" id="deck">
    <div class="clockrow"><div class="clock" id="clock">${fmt(v.t)}${v.d ? `<small>/ ${fmt(v.d)}</small>` : ""}</div><div class="rate">${v.rate !== 1 ? v.rate + "×" : ""}</div></div>
    <div class="scrub" id="scrub"><div class="rail"></div><div class="fill" id="fill" style="width:${(100 * v.t / dur).toFixed(2)}%"></div>${v.rec ? `<div class="rk" id="rk"></div>` : ""}${marks}</div>
    <div class="ctrls">
      <button class="ic" data-a="nudge" data-v="-15" title="Back 15s (Shift+J)">−15</button>
      <button class="ic" data-a="nudge" data-v="-5" title="Back 5s (J)">${ICON.back}</button>
      <button class="ic" data-a="step" data-v="-1" title="Previous frame (,)">${ICON.stepb}</button>
      <button class="ic big" data-a="toggle" title="Play/pause (K)">${v.paused ? ICON.play : ICON.pause}</button>
      <button class="ic" data-a="step" data-v="1" title="Next frame (.)">${ICON.stepf}</button>
      <button class="ic" data-a="nudge" data-v="5" title="Forward 5s (L)">${ICON.fwd}</button>
      <button class="ic" data-a="nudge" data-v="15" title="Forward 15s (Shift+L)">+15</button>
    </div>
    <div class="speeds">${[0.25, 0.5, 1, 1.5, 2].map((r) => `<button class="${v.rate === r ? "on" : ""}" data-a="rate" data-v="${r}">${r === 1 ? "1×" : r + "×"}</button>`).join("")}</div>
    <div class="cliprow">
      ${v.rec ? `<button class="clipbtn rec" data-a="clip"><span class="pulse"></span>Finish clip <span class="num" id="rectime">${fmt(v.t - v.rec.start)}</span><kbd>C</kbd></button><button class="sidebtn" data-a="cancel" title="Cancel (Esc)">Cancel</button>`
      : `<button class="clipbtn" data-a="clip">Start clip <kbd>C</kbd></button><button class="sidebtn ${v.drawing ? "on" : ""}" data-a="draw" title="Draw on the frame (D)">${ICON.pen}</button>`}
    </div>
    <div class="hint">${v.rec ? "Press C again when the play ends." : "C starts and finishes a clip · Shift+C saves the last few seconds"}</div>
  </div>`;
  return head + deck + clipsSection(list);
}

function renderDeck() {
  const box = document.createElement("div"); box.innerHTML = viewGame();
  const nd = box.querySelector("#deck"), od = $("#deck"); if (nd && od) od.replaceWith(nd);
  document.querySelectorAll(".cc").forEach((el) => el.classList.toggle("playing", !!(S.vs && S.vs.range && S.vs.range.id === el.dataset.id)));
  liveUpdate();
}
function clipsSection(list) {
  return `<div class="sh"><h2>This game · ${list.length}</h2><div class="acts">${list.length ? `<button class="pillbtn gold" data-a="reelgame">▶ Play all</button><button class="pillbtn" data-a="csvgame">CSV</button>` : ""}</div></div>
  <div class="list">${list.length ? list.map(card).join("") : `<div class="empty" style="padding:22px"><p>No clips yet. Press <kbd>C</kbd> when a play starts and again when it ends.</p></div>`}</div>`;
}

function card(c) {
  const ed = S.editing === c.id;
  const playing = S.vs && S.vs.range && S.vs.range.id === c.id;
  const extra = `<span class="len">${Math.round(clipLen(c))}s</span>${c.drawing && c.drawing.strokes && c.drawing.strokes.length ? '<span class="pen">✎</span>' : ""}<span class="playov">▶</span>`;
  const t = S.thumbs.get(c.id);
  const title = c.title || (c.play || c.note ? clipLabel(c) : "");
  return `<div class="cc ${playing ? "playing" : ""} ${c.fresh ? "fresh" : ""}" data-id="${esc(c.id)}">
    <div class="ccm" data-a="play" data-id="${esc(c.id)}">
      <div class="th" data-th="${esc(c.id)}" data-extra='${extra.replace(/'/g, "&#39;")}'>${t ? `<img src="${t}" alt="">` : `<span class="tc">${fmt(c.start)}</span>`}${extra}</div>
      <div class="cb">
        <div class="ct"><b>${fmt(c.start)}</b><span>${esc(matchup(c))}</span></div>
        <div class="cn ${title ? "" : "none"}">${title ? esc(title) : "Add a title"}</div>
        <div class="ca">
          <button data-a="edit" data-id="${esc(c.id)}">${ed ? "Done" : "Edit"}</button>
          <button data-a="loop" data-id="${esc(c.id)}" title="Loop this clip">Loop</button>
          <button data-a="drawclip" data-id="${esc(c.id)}" title="Draw on this clip">Draw</button>
          <button data-a="link" data-id="${esc(c.id)}" title="Copy a link that opens right at this clip">Link</button>
          ${nestBtn(c)}
          <button class="del" data-a="del" data-id="${esc(c.id)}" title="Delete">Delete</button>
        </div>
      </div>
    </div>
    ${S.pick && S.pick === c.gameKey && S.clips.filter((x) => x.gameKey === c.gameKey && x.send && x.seen == null).sort((a, b) => a.start - b.start)[0] === c ? gamePick(c.gameKey) : ""}
    ${ed ? editor(c) : ""}
  </div>`;
}
function nestBtn(c) {
  const gs = gameState(c.gameKey);
  if (c.seen != null && !c.dirty) return `<button class="nest on" data-a="sendnest" data-id="${esc(c.id)}" title="This clip is in Game Film in The Nest">In Nest ✓</button>`;
  if (c.send && gs && gs.state === "none") return `<button class="nest" data-a="sendnest" data-id="${esc(c.id)}">Pick the game</button>`;
  if (c.send) return `<button class="nest" data-a="sendnest" data-id="${esc(c.id)}">Sending…</button>`;
  return `<button class="nest" data-a="sendnest" data-id="${esc(c.id)}" title="Add this clip to this game in The Nest's Game Film">Send to Nest</button>`;
}
// The NFHS game isn't tied to a game in The Nest yet: the coach picks it once, and every clip from it follows.
function gamePick(key) {
  const gs = gameState(key) || {}; const ch = gs.choices || [];
  return `<div class="ed" style="padding-top:10px"><div class="lbl" style="margin-bottom:5px">Which game in The Nest is this film?</div>
    ${ch.length ? `<select id="sendgame" data-key="${esc(key)}"><option value="">Choose…</option>${ch.map((g, i) => `<option value="${i}">${esc(g.label)}${g.watch ? " (replaces its film link)" : ""}</option>`).join("")}</select>`
      : `<p style="margin:0;color:var(--dim)">No game in The Nest matches this film's date. Add the game to The Nest's schedule, then tap Send to Nest again.</p>`}</div>`;
}
async function sendAll(c) {
  if (!c.send) await patch(c.id, { send: true }, true);
  toast("Sending to The Nest…");
  const r = await send({ type: "film:sync", open: true });
  const out = r && r.result; S.film = out || S.film;
  const gs = out && out.games && out.games[c.gameKey];
  if (!out || out.error === "nest_closed") toast("Sign in to The Nest in this browser, then try again");
  else if (out.error) toast("Couldn't reach The Nest. It'll try again.");
  else if (gs && gs.state === "none") { S.pick = c.gameKey; toast("Pick the game in The Nest once"); }
  else if (gs && gs.state === "double") toast("Two games in The Nest have this film link. Remove it from one.");
  else toast("Sent to Game Film in The Nest");
  render();
}
async function pickGame(key, i) {
  const gs = gameState(key); const g = gs && gs.choices && gs.choices[i]; const c = S.clips.find((x) => x.gameKey === key && x.url);
  if (!g || !c) return;
  toast("Linking…");
  const r = await send({ type: "film:link", url: c.url, ref: { kind: g.kind, id: g.id }, replace: g.watch || "" });
  if (r && r.ok) { S.pick = null; if (r.result) S.film = r.result; toast("Linked · clips are going to " + g.label.split(" · ").pop()); }
  else toast(r && r.changed ? "That game changed in The Nest. Try again." : "Couldn't link it. Try again.");
  render();
}

function editor(c) {
  return `<div class="ed" data-ed="${esc(c.id)}">
    <div><div class="lbl" style="margin-bottom:5px">Title</div><input id="ed-title" data-id="${esc(c.id)}" value="${esc(c.title || "")}" placeholder="Corner trap off the 2-3" maxlength="120" autocomplete="off"></div>
    <div class="lbl">Trim</div>
    <div class="trim"><button class="ic" data-a="trim" data-k="start" data-v="-1" data-id="${esc(c.id)}">−1</button><input id="ed-start" data-id="${esc(c.id)}" value="${fmt(c.start)}"><button class="ic" data-a="trim" data-k="start" data-v="1" data-id="${esc(c.id)}">+1</button>
      <span>to</span><button class="ic" data-a="trim" data-k="end" data-v="-1" data-id="${esc(c.id)}">−1</button><input id="ed-end" data-id="${esc(c.id)}" value="${fmt(c.end)}"><button class="ic" data-a="trim" data-k="end" data-v="1" data-id="${esc(c.id)}">+1</button></div>
    <div style="display:flex;justify-content:space-between;align-items:center"><button class="pillbtn" data-a="setnow" data-id="${esc(c.id)}" title="Set the end to where the video is now">Set end to now</button><span class="saved" id="saved"></span></div>
  </div>`;
}
function viewLibrary() {
  const q = norm(S.q);
  let list = S.clips.slice();
  if (S.fopp) list = list.filter((c) => oppOf(c) === S.fopp);
  if (q) list = list.filter((c) => norm([clipLabel(c), c.gameTitle, (c.teams || []).join(" "), (c.tags || []).join(" ")].join(" ")).includes(q));
  const groups = new Map();
  list.sort((a, b) => (b.gameDate || "").localeCompare(a.gameDate || "") || a.start - b.start).forEach((c) => {
    const g = oppOf(c);
    if (!groups.has(g)) groups.set(g, new Map());
    const gm = groups.get(g); const k = c.gameKey || c.url;
    if (!gm.has(k)) gm.set(k, []); gm.get(k).push(c);
  });
  const oppKeys = [...new Set(S.clips.map(oppOf))];
  const filters = `${oppKeys.length > 1 ? `<div class="filters">${[["", "Every team"], ...oppKeys.map((k) => [k, k])].map(([k, l]) => `<button class="chip ${S.fopp === k ? "on" : ""}" data-a="fopp" data-v="${esc(k)}">${esc(l)}</button>`).join("")}</div>` : ""}`;
  const body = list.length ? [...groups].map(([g, games]) => `<div class="group"><div class="gh"><b>${esc(g)}</b><span>${[...games.values()].reduce((a, x) => a + x.length, 0)} clips</span></div>
      ${[...games].map(([k, cl]) => `<div class="gsub"><span>${esc((cl[0].gameTitle || "").replace(/\s*-\s*Boys.*$/, ""))} ${cl[0].gameDate ? "· " + esc(cl[0].gameDate.slice(5).replace("-", "/")) : ""}</span><a data-a="reel" data-v="${esc(k)}">▶ Play ${cl.length}</a></div>
        <div class="list">${cl.map(card).join("")}</div>`).join("")}</div>`).join("")
    : `<div class="empty"><div class="art">🗂</div><h3>${S.clips.length ? "No clips match" : "Your library is empty"}</h3><p>${S.clips.length ? "Try a different search or filter." : "Clips you save on any NFHS game land here, grouped by opponent."}</p></div>`;
  return `<div class="search">${ICON.search}<input id="q" type="search" placeholder="Search titles, opponents…" value="${esc(S.q)}" autocomplete="off"></div>${filters}
    ${list.length ? `<div class="sh" style="margin-top:8px"><h2>${list.length} clip${list.length === 1 ? "" : "s"}</h2><div class="acts"><button class="pillbtn gold" data-a="reelall">▶ Play these</button><button class="pillbtn" data-a="csvall">CSV</button></div></div>` : ""}${body}`;
}

function viewSettings() {
  const s = S.settings || {};
  const f = S.film || {};
  const nest = `<div class="card"><h3>The Nest</h3><p>Tap <b>Send to Nest</b> on a clip to add it to that game in The Nest's Game Film (coaches only). After that, its edits and deletes follow it there, and bookmarks other coaches make show up in your Library.</p>
      <p style="color:var(--dim)">There's nothing to sign in to here: the Film Room uses The Nest in this browser. If you're signed out of The Nest, sign in there once.</p>
      <div class="sw"><span>${f.at ? "Last sync " + new Date(f.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Not synced yet"}</span><button class="pillbtn" data-a="syncnow">Sync now</button></div></div>`;
  return nest + `<div class="card"><h3>Clip timing</h3>
      <div class="sw"><span>Start clips this many seconds early</span><span class="stepper"><button data-a="lead" data-v="-1">−</button><b class="num">${s.lead}s</b><button data-a="lead" data-v="1">+</button></span></div>
      <div class="sw"><span>Shift+C clip length after the moment</span><span class="stepper"><button data-a="tail" data-v="-1">−</button><b class="num">${s.tail}s</b><button data-a="tail" data-v="1">+</button></span></div></div>
    <div class="card"><h3>Keyboard</h3><p>Works on the NFHS page and in this panel.</p><div class="keys">
      <span><kbd>C</kbd></span><span>Start / finish a clip</span><span><kbd>Shift</kbd> <kbd>C</kbd></span><span>Save the last few seconds as a clip</span>
      <span><kbd>K</kbd></span><span>Play / pause</span>
      <span><kbd>J</kbd> <kbd>L</kbd></span><span>Back / forward 5s (Shift: 15s)</span><span><kbd>,</kbd> <kbd>.</kbd></span><span>Step one frame</span>
      <span><kbd>[</kbd> <kbd>]</kbd></span><span>Slower / faster</span><span><kbd>D</kbd></span><span>Draw on the frame</span><span><kbd>Esc</kbd></span><span>Cancel / stop</span></div></div>
    <div class="card"><h3>Library</h3><p>${S.clips.length} clips saved in this browser.</p><button class="btn sec" data-a="csvall2">Export everything (CSV)</button></div>`;
}

function reelBar() {
  if (!S.reel) return "";
  const c = S.clips.find((x) => x.id === S.reel.ids[S.reel.i]);
  return `<div class="reelbar"><button class="ic" data-a="reelprev" title="Previous">${ICON.stepb}</button><div class="rt"><b>${esc(S.reel.title || "Reel")} · ${S.reel.i + 1} of ${S.reel.ids.length}</b><span>${c ? esc(clipLabel(c)) : ""}</span><div class="prog"><i style="width:${(100 * (S.reel.i + 1)) / S.reel.ids.length}%"></i></div></div><button class="ic" data-a="reelnext" title="Next">${ICON.stepf}</button><button class="ic" data-a="reelstop" title="Stop">✕</button></div>`;
}

/* ============================ events ============================ */
document.querySelector(".tabs").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) { S.tab = b.dataset.tab; S.editing = S.tab === "settings" ? null : S.editing; render(); } });

app.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-a]"); if (!el) return;
  const a = el.dataset.a, id = el.dataset.id, v = el.dataset.v;
  const c = id && S.clips.find((x) => x.id === id);
  if (["edit", "loop", "drawclip", "link", "del"].includes(a)) e.stopPropagation();
  switch (a) {
    case "nfhs": chrome.tabs.create({ url: "https://www.nfhsnetwork.com/schools/cedar-park-christian-school-bothell-wa/basketball/boys/varsity" }); break;
    case "gosettings": S.tab = "settings"; render(); break;
    case "toggle": post({ op: "toggle" }); break;
    case "nudge": post({ op: "nudge", d: +v }); break;
    case "step": post({ op: "step", d: +v }); break;
    case "rate": post({ op: "rate", rate: +v }); break;
    case "clip": post({ op: "clip" }); break;
    case "cancel": post({ op: "cancel" }); break;
    case "draw": post({ op: "draw" }); break;
    case "play": if (c) { if (e.target.closest(".ed")) return; S.reel = null; playClip(c); } break;
    case "loop": if (c) { S.reel = null; playClip(c, { loop: true }); toast("Looping · Esc on the video to stop"); } break;
    case "drawclip": if (c) { if (S.meta && S.meta.key === c.gameKey) { post({ op: "seek", t: c.start }); setTimeout(() => post({ op: "draw", clipId: c.id }), 250); } else playClip(c); } break;
    case "link": if (c) copyLink(c); break;
    case "sendnest": {
      if (!c) break;
      if (c.seen != null && !c.dirty) { toast("Already in Game Film in The Nest"); break; }
      if (!c.gameKey) { toast("This clip isn't from an NFHS game page"); break; }
      await sendAll(c); break;
    }
    case "del": if (c) removeClip(c.id); break;
    case "edit": S.editing = S.editing === id ? null : id; render(); break;
    case "pickgame": if (S.meta && S.meta.key) { S.pick = S.pick ? null : S.meta.key; if (S.pick && !gameClips().some((x) => x.send && x.seen == null)) { toast("Send a clip to The Nest first"); S.pick = null; } render(); } break;
    case "trim": if (c) { const k = el.dataset.k; const nv = Math.max(0, (c[k] ?? c.start) + +v); if (k === "end" && nv <= c.start) return; if (k === "start" && nv >= c.end) return; await patch(id, { [k]: nv }); post({ op: "seek", t: nv }); render(); } break;
    case "setnow": {
      if (!c) break;
      if (!S.vs || !S.meta || S.meta.key !== c.gameKey) { toast("Open this game's video first"); break; }
      const now = S.vs.t;
      if (now <= c.start + 0.5) { toast("Play past " + fmt(c.start) + " first, then tap this"); break; }
      await patch(id, { end: now }); render(); toast("Clip now ends at " + fmt(now)); break;
    }
    case "reelgame": startReel(gameClips(), "This game"); break;
    case "csvgame": exportCSV(gameClips(), (S.meta && S.meta.title) || "game"); break;
    case "fopp": S.fopp = v; render(); break;
    case "reel": { const l = S.clips.filter((x) => (x.gameKey || x.url) === v).sort((a, b) => a.start - b.start); startReel(l, (l[0] && (l[0].gameTitle || "").split(" - ")[0]) || "Game"); break; }
    case "reelall": case "csvall": {
      const box = document.createElement("div"); box.innerHTML = viewLibrary();
      const ids = [...box.querySelectorAll(".cc")].map((n) => n.dataset.id); const l = ids.map((i) => S.clips.find((x) => x.id === i)).filter(Boolean);
      a === "reelall" ? startReel(l, S.q || "Library") : exportCSV(l, "film-room-clips"); break;
    }
    case "csvall2": exportCSV(S.clips, "film-room-all-clips"); break;
    case "reelprev": reelStep(-1); break;
    case "reelnext": reelStep(1); break;
    case "reelstop": S.reel = null; post({ op: "stopRange" }); render(); break;
    case "syncnow": { toast("Syncing…"); const r = await send({ type: "film:sync", open: true }); const o = r && r.result; if (o) S.film = o; toast(o && !o.error ? `Synced · ${o.sent || 0} sent, ${o.got || 0} from The Nest` : o && o.error === "nest_closed" ? "Sign in to The Nest in this browser, then try again" : "Sync failed. It'll try again."); render(); break; }
    case "lead": case "tail": { const s = S.settings; const nv = Math.max(0, Math.min(30, (s[a] || 0) + +v)); await setSettings({ [a]: nv }); S.settings = await getSettings(); render(); break; }
  }
});

app.addEventListener("change", (e) => {
  if (e.target.id === "sendgame" && e.target.value !== "") pickGame(e.target.dataset.key, +e.target.value);
});
app.addEventListener("input", (e) => {
  const t = e.target, id = t.dataset.id;
  if (t.id === "q") { S.q = t.value; render(); return; }
  if (!id) return;
  const val = t.value;
  queueSave(async () => {
    if (t.id === "ed-title") await patch(id, { title: val.trim() });
    else if (t.id === "ed-start" || t.id === "ed-end") { const n = parseT(val); if (n != null) await patch(id, { [t.id === "ed-start" ? "start" : "end"]: n }); }
  });
});
app.addEventListener("pointerdown", (e) => {
  const sc = e.target.closest("#scrub"); if (!sc || !S.vs || !S.vs.d) return;
  const go = (ev) => { const r = sc.getBoundingClientRect(); post({ op: "seek", t: Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * S.vs.d }); };
  go(e); const mv = (ev) => go(ev); window.addEventListener("pointermove", mv); window.addEventListener("pointerup", () => window.removeEventListener("pointermove", mv), { once: true });
});

// Keyboard in the panel mirrors the page.
document.addEventListener("keydown", (e) => {
  const t = e.target; const typing = t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
  if (typing) {
    if (e.key === "Escape") t.blur();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  const map = { c: e.shiftKey ? { op: "quick" } : { op: "clip" }, k: { op: "toggle" }, " ": { op: "toggle" }, j: { op: "nudge", d: e.shiftKey ? -15 : -5 }, l: { op: "nudge", d: e.shiftKey ? 15 : 5 }, ",": { op: "step", d: -1 }, ".": { op: "step", d: 1 }, "[": { op: "rateStep", d: -1 }, "]": { op: "rateStep", d: 1 }, d: { op: "draw" }, escape: { op: "cancel" } };
  if (map[k] && S.port) { e.preventDefault(); post(map[k]); if (k === "escape") post({ op: "stopRange" }); }
});

/* ============================ live data ============================ */
chrome.storage.onChanged.addListener(async (ch, area) => {
  if (area !== "local") return;
  if (ch.clips) {
    const before = new Set(S.clips.map((c) => c.id));
    S.clips = await allClips();
    const fresh = S.clips.find((c) => !before.has(c.id) && c.fresh && S.meta && c.gameKey === S.meta.key);
    if (fresh) { S.tab = "game"; setTimeout(() => patch(fresh.id, { fresh: false }, true), 1500); }
    S.clips.forEach((c) => { if (ch["thumb:" + c.id]) S.thumbs.delete(c.id); });
    const ae = document.activeElement;
    if (ae && ae.closest && ae.closest(".ed") && !fresh) return; // don't yank focus while typing
    renderSoon();
  }
  Object.keys(ch).filter((k) => k.startsWith("thumb:")).forEach((k) => { S.thumbs.delete(k.slice(6)); renderSoon(); });
  if (ch.settings) { S.settings = await getSettings(); renderSoon(); }
  if (ch.filmSync) { S.film = ch.filmSync.newValue || {}; renderSoon(); }
});

(async () => { await loadData(); render(); await attach(); })();
