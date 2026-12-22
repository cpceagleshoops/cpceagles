/* Eagles Film Room: in-page controller for NFHS Network.
   - The frame that holds the <video> ("video frame") runs the player controls, clip capture,
     the on-video HUD and the telestrator.
   - The top frame talks to the side panel (port) and relays to the video frame when the
     player lives in an iframe. */
(() => {
  if (window.__efcRoom) return;
  window.__efcRoom = true;
  const TOP = window === window.top;
  const NS = "efc-room";
  const STEP = 1 / 30;
  const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];

  /* ---------------- small helpers ---------------- */
  const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(x).padStart(2, "0"); };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const uid = () => "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const norm = (s) => String(s || "").toLowerCase().replace(/\b(the|school|high|hs|academy|preparatory|prep\.?)\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
  const TAGS = [["off", "Offense"], ["def", "Defense"], ["trans", "Transition"], ["blob", "BLOB"], ["slob", "SLOB"], ["press", "Press"], ["other", "Other"]];
  const typingIn = (e) => { const t = (e.composedPath && e.composedPath()[0]) || e.target; return !!(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))); };
  const alive = () => { try { return !!chrome.runtime.id; } catch { return false; } };
  const store = (op, ...args) => chrome.runtime.sendMessage({ type: "store", op, args }).then((r) => { if (!r || !r.ok) throw new Error((r && r.error) || "save failed"); return r.value; });
  const NFHS = /^https:\/\/([a-z0-9-]+\.)*nfhsnetwork\.com$/;

  function findVideo() {
    let best = null;
    const walk = (r) => {
      r.querySelectorAll("video").forEach((v) => {
        const a = v.getBoundingClientRect(); const area = a.width * a.height;
        if (!best || area > best._a) { best = v; v._a = area; }
      });
      r.querySelectorAll("*").forEach((el) => el.shadowRoot && el.id !== "efc-hud" && walk(el.shadowRoot));
    };
    walk(document);
    return best;
  }

  /* ---------------- game metadata (top frame knows it) ---------------- */
  function parseTitle(t) {
    const title = String(t || "").split("|")[0].trim();
    const m = title.match(/^(.+?)\s+vs\.?\s+(.+?)\s+-\s+(.*?)(\d{1,2}\/\d{1,2}\/\d{4})?\s*$/i);
    if (!m) return { title, teams: [], level: "", date: "" };
    const level = /junior varsity|\bjv\b/i.test(m[3]) ? "JV" : /freshman|c-?team/i.test(m[3]) ? "C" : /varsity/i.test(m[3]) ? "V" : "";
    let date = ""; if (m[4]) { const [mm, dd, yy] = m[4].split("/"); date = `${yy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`; }
    return { title, teams: [m[1].trim(), m[2].trim()], level, date };
  }
  const topMeta = () => {
    const p = parseTitle(document.title);
    const km = location.pathname.match(/\/events\/[^/]+\/([^/?#]+)/);
    return { ...p, url: location.origin + location.pathname.replace(/\/$/, ""), key: km ? km[1] : null };
  };
  let META = TOP ? topMeta() : null;

  /* ================= VIDEO FRAME ================= */
  const VF = {
    v: null, rec: null, range: null, lastClipId: null, tagWindow: 0, drawing: false,
    get video() { return this.v && this.v.isConnected ? this.v : null; },
    state() {
      const v = this.video; if (!v) return null;
      return { t: v.currentTime || 0, d: isFinite(v.duration) ? v.duration : 0, paused: v.paused, rate: v.playbackRate, rec: this.rec ? { start: this.rec.start } : null, tagOpen: !!this.lastClipId && Date.now() < this.tagWindow, range: this.range ? { id: this.range.id, start: this.range.start, end: this.range.end, loop: this.range.loop } : null, drawing: this.drawing, lastClipId: this.lastClipId, meta: META };
    },
    cmd(c) {
      const v = this.video; if (!v) return;
      switch (c.op) {
        case "toggle": v.paused ? v.play().catch(() => {}) : v.pause(); break;
        case "play": v.play().catch(() => {}); break;
        case "pause": v.pause(); break;
        case "seek": if (Number.isFinite(+c.t)) { v.currentTime = Math.max(0, +c.t); if (c.play) v.play().catch(() => {}); } break;
        case "nudge": v.currentTime = Math.max(0, v.currentTime + (+c.d || 0)); break;
        case "step": v.pause(); v.currentTime = Math.max(0, v.currentTime + (+c.d || 0) * STEP); break;
        case "rate": { const r = Number(c.rate); if (r > 0 && r <= 4) { v.playbackRate = r; HUD.flash(r + "×"); } break; }
        case "rateStep": { const i = RATES.indexOf(v.playbackRate); const n = RATES[Math.max(0, Math.min(RATES.length - 1, (i < 0 ? 3 : i) + c.d))]; v.playbackRate = n; HUD.flash(n + "× speed"); break; }
        case "playRange": this.playRange(c); break;
        case "stopRange": this.range = null; HUD.render(); Draw.hide(); break;
        case "clip": this.clipKey(); break;
        case "cancel": if (this.rec) { this.rec = null; HUD.flash("Clip cancelled"); } HUD.render(); break;
        case "draw": Draw.toggle(c.clipId); break;
        case "showDrawing": Draw.show(c.drawing, true); break;
        case "meta": META = c.meta; HUD.render(); break;
      }
      pushState();
    },
    async playRange(c) {
      const v = this.video; if (!v) return;
      const start = +c.start, end = +c.end; if (!Number.isFinite(start) || !Number.isFinite(end)) return;
      const reel = c.reel && Number.isInteger(c.reel.i) && Number.isInteger(c.reel.n) ? { i: c.reel.i, n: c.reel.n } : null;
      this.range = { id: String(c.id || ""), start, end, loop: !!c.loop, label: String(c.label || ""), reel, drawing: c.drawing || null, settleUntil: Date.now() + 4000 };
      v.currentTime = Math.max(0, start);
      if (c.drawing && c.drawing.strokes && c.drawing.strokes.length) {
        v.pause(); Draw.show(c.drawing, false);
        HUD.render();
        setTimeout(() => { if (this.range && this.range.id === c.id) { Draw.hide(); v.play().catch(() => {}); } }, 2600);
      } else { Draw.hide(); v.play().catch(() => {}); }
      HUD.render();
    },
    onTime() {
      const v = this.video, r = this.range; if (!v || !r || v.seeking) return;
      const t = v.currentTime;
      // Streaming players report the old position for a moment after a jump; wait until we've landed in the clip.
      if (!r.landed) { if (t >= r.start - 1 && t <= r.end + 1) r.landed = true; else if (Date.now() < r.settleUntil) return; else { this.range = null; HUD.render(); return; } }
      if (t >= r.end - 0.05) {
        if (r.loop) { v.currentTime = r.start; return; }
        const ended = r; this.range = null; v.pause(); HUD.render();
        send({ op: "rangeEnded", id: ended.id, reel: ended.reel });
      } else if (t < r.start - 2) { this.range = null; HUD.render(); } // you scrubbed away: stop managing the clip
    },
    async clipKey() {
      if (!alive()) { HUD.flash("Film Room was updated", "Reload this page to keep clipping"); return; }
      const v = this.video;
      if (!v) { HUD.flash("Start the video first"); return; }
      const { settings = {} } = await chrome.storage.local.get("settings");
      const lead = settings.lead ?? 4;
      if (!this.rec) {
        this.rec = { start: Math.max(0, v.currentTime - lead), at: Date.now(), thumb: grabFrame(v) };
        HUD.render(); pushState();
        return;
      }
      const start = this.rec.start, end = Math.max(start + 2, v.currentTime + 0.5), th = this.rec.thumb;
      this.rec = null;
      await this.saveClip(start, end, th);
    },
    async quickMark() { // Shift+C: one tap, fixed length around now
      const v = this.video; if (!v) return;
      const { settings = {} } = await chrome.storage.local.get("settings");
      const lead = settings.lead ?? 4, tail = settings.tail ?? 8;
      await this.saveClip(Math.max(0, v.currentTime - lead), v.currentTime + tail, grabFrame(v));
    },
    async saveClip(start, end, thumb) {
      if (!alive()) { HUD.flash("Reload the page to keep clipping"); return; }
      const m = META || {};
      if (!m.key) { HUD.flash("Still loading the game", "Try again in a second"); return; }
      const c = await store("create", { url: m.url, gameKey: m.key, gameTitle: m.title, gameDate: m.date, teams: m.teams || [], level: m.level, start, end, title: "", send: false, fresh: true });
      if (thumb) chrome.runtime.sendMessage({ type: "thumb", id: c.id, dataUrl: thumb }).catch(() => {});
      this.lastClipId = c.id; this.tagWindow = Date.now() + 8000;
      HUD.flash(`Clip saved ${fmt(start)}–${fmt(end)}`, "Add a title in the panel");
      pushState();
    },
    async tagLast(n) {
      if (!this.lastClipId || Date.now() > this.tagWindow) return false;
      const t = TAGS[n - 1]; if (!t) return false;
      const { clips = {} } = await chrome.storage.local.get("clips");
      const c = clips[this.lastClipId]; if (!c) return false;
      await store("patch", c.id, { tag: t[0], team: c.team || c.teamDefault || "" });
      this.tagWindow = Date.now() + 4000;
      HUD.flash("Tagged " + t[1]);
      return true;
    },
  };


  function grabFrame(v) {
    try {
      if (!v.videoWidth) return null;
      const w = 320, h = Math.round((w * v.videoHeight) / v.videoWidth) || 180;
      const c = document.createElement("canvas"); c.width = w; c.height = h;
      c.getContext("2d").drawImage(v, 0, 0, w, h);
      return c.toDataURL("image/jpeg", 0.72);
    } catch { return null; }
  }

  /* ---------------- HUD (on the video) ---------------- */
  const HUD = {
    host: null, root: null, msg: null, sub: null, t: null,
    mount() {
      if (this.host) return;
      this.host = document.createElement("div"); this.host.id = "efc-hud";
      this.host.style.cssText = "all:initial;position:fixed;z-index:2147483646;pointer-events:none;left:0;top:0;width:0;height:0";
      this.root = this.host.attachShadow({ mode: "open" });
      document.documentElement.appendChild(this.host);
      this.render();
    },
    flash(msg, sub) { this.msg = msg; this.sub = sub || ""; this.render(); clearTimeout(this.t); this.t = setTimeout(() => { this.msg = null; this.render(); }, 2600); },
    tick() { // cheap per-frame update while recording
      const el = this.root && this.root.getElementById("rt"); const v = VF.video;
      if (el && VF.rec && v) el.textContent = fmt(v.currentTime - VF.rec.start);
    },
    render() {
      if (!this.root) return;
      const v = VF.video; const r = v ? v.getBoundingClientRect() : { left: 16, top: 16, width: 400 };
      const x = Math.max(8, r.left + 14), y = Math.max(8, r.top + 14);
      const rec = VF.rec, rg = VF.range;
      const pill = rec ? `<div class="pill rec"><i></i>REC <b id="rt">${fmt((v ? v.currentTime : 0) - rec.start)}</b><span>C to finish · Esc to cancel</span></div>`
        : rg ? `<div class="pill play">▶ ${esc(rg.label || "Clip")}<span>${rg.loop ? "Looping · " : ""}${rg.reel ? `${+rg.reel.i + 1} of ${+rg.reel.n}` : fmt(rg.start) + "–" + fmt(rg.end)}</span></div>` : "";
      const toast = this.msg ? `<div class="toast"><b>${esc(this.msg)}</b>${this.sub ? `<span>${esc(this.sub)}</span>` : ""}</div>` : "";
      this.root.innerHTML = `<style>
        *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif}
        .wrap{position:fixed;left:${x}px;top:${y}px;display:flex;flex-direction:column;gap:8px;align-items:flex-start}
        .pill,.toast{background:rgba(10,20,34,.78);backdrop-filter:blur(14px) saturate(1.5);-webkit-backdrop-filter:blur(14px);color:#fff;border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:7px 13px 7px 11px;font-size:13px;font-weight:650;display:flex;align-items:center;gap:8px;box-shadow:0 8px 24px rgba(0,0,0,.35);animation:in .22s cubic-bezier(.2,.8,.2,1)}
        .pill span,.toast span{font-weight:500;color:rgba(255,255,255,.65);font-size:12px}
        .pill b{font-variant-numeric:tabular-nums}
        .rec i{width:9px;height:9px;border-radius:50%;background:#ff453a;box-shadow:0 0 0 0 rgba(255,69,58,.7);animation:pulse 1.2s infinite}
        .play{color:#f2d48c}
        .toast{border-radius:14px;flex-direction:column;align-items:flex-start;gap:2px;padding:9px 14px}
        @keyframes pulse{0%{box-shadow:0 0 0 0 rgba(255,69,58,.6)}70%{box-shadow:0 0 0 8px rgba(255,69,58,0)}100%{box-shadow:0 0 0 0 rgba(255,69,58,0)}}
        @keyframes in{from{opacity:0;transform:translateY(-4px) scale(.98)}to{opacity:1;transform:none}}
      </style><div class="wrap">${pill}${toast}</div>`;
    },
  };

  /* ---------------- Telestrator ---------------- */
  const COLORS = ["#ffd60a", "#ff453a", "#0a84ff", "#ffffff"];
  const Draw = {
    host: null, cv: null, ctx: null, strokes: [], cur: null, tool: "arrow", color: 0, editable: false, clipId: null,
    mount() {
      if (this.host) return;
      this.host = document.createElement("div"); this.host.id = "efc-draw";
      this.host.style.cssText = "all:initial;position:fixed;z-index:2147483645;display:none";
      const sr = this.host.attachShadow({ mode: "open" });
      sr.innerHTML = `<style>
        canvas{position:absolute;inset:0;width:100%;height:100%;cursor:crosshair;touch-action:none}
        .bar{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);display:flex;gap:4px;padding:5px;border-radius:14px;background:rgba(10,20,34,.82);backdrop-filter:blur(14px);border:1px solid rgba(255,255,255,.12);box-shadow:0 10px 30px rgba(0,0,0,.4);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
        button{all:unset;cursor:pointer;height:34px;min-width:34px;padding:0 10px;white-space:nowrap;border-radius:10px;color:#fff;font-size:13px;font-weight:600;display:grid;place-items:center}
        button:hover{background:rgba(255,255,255,.1)} button.on{background:rgba(255,255,255,.18)}
        .sw{width:16px;height:16px;border-radius:50%;border:2px solid rgba(255,255,255,.8)}
        .sep{width:1px;background:rgba(255,255,255,.15);margin:6px 2px}
        .save{background:#c9a24f;color:#13202f} .save:hover{background:#d8b56a}
        .ro .bar{display:none} .ro canvas{pointer-events:none}
      </style><div class="box"><canvas></canvas><div class="bar">
        <button data-t="arrow" title="Arrow (A)">↗</button><button data-t="pen" title="Pen (P)">✎</button><button data-t="circle" title="Circle (O)">◯</button>
        <div class="sep"></div><button data-c title="Color"><span class="sw"></span></button><button data-u title="Undo (Z)">↶</button><button data-x title="Clear">Clear</button>
        <div class="sep"></div><button data-done title="Done (D)">Done</button><button class="save" data-save title="Save drawing to clip (S)">Save to clip</button>
      </div></div>`;
      this.sr = sr; this.cv = sr.querySelector("canvas"); this.ctx = this.cv.getContext("2d");
      document.documentElement.appendChild(this.host);
      sr.querySelector(".bar").addEventListener("click", (e) => {
        const b = e.target.closest("button"); if (!b) return;
        if (b.dataset.t) { this.tool = b.dataset.t; this.syncBar(); }
        else if ("c" in b.dataset) { this.color = (this.color + 1) % COLORS.length; this.syncBar(); }
        else if ("u" in b.dataset) { this.strokes.pop(); this.paint(); }
        else if ("x" in b.dataset) { this.strokes = []; this.paint(); }
        else if ("done" in b.dataset) this.hide();
        else if ("save" in b.dataset) this.save();
      });
      const pt = (e) => { const r = this.cv.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; };
      this.cv.addEventListener("pointerdown", (e) => { if (!this.editable) return; this.cv.setPointerCapture(e.pointerId); this.cur = { tool: this.tool, color: COLORS[this.color], pts: [pt(e)] }; });
      this.cv.addEventListener("pointermove", (e) => { if (!this.cur) return; const p = pt(e); if (this.cur.tool === "pen") this.cur.pts.push(p); else this.cur.pts[1] = p; this.paint(); });
      this.cv.addEventListener("pointerup", () => { if (this.cur && this.cur.pts.length > 1) this.strokes.push(this.cur); this.cur = null; this.paint(); });
      window.addEventListener("resize", () => this.place());
    },
    syncBar() {
      this.sr.querySelectorAll("[data-t]").forEach((b) => b.classList.toggle("on", b.dataset.t === this.tool));
      this.sr.querySelector(".sw").style.background = COLORS[this.color];
    },
    place() {
      const v = VF.video; if (!v || !this.host || this.host.style.display === "none") return;
      const r = v.getBoundingClientRect();
      Object.assign(this.host.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
      const dpr = devicePixelRatio || 1; this.cv.width = r.width * dpr; this.cv.height = r.height * dpr; this.paint();
    },
    paint() {
      const c = this.ctx, W = this.cv.width, H = this.cv.height; if (!c) return;
      c.clearRect(0, 0, W, H);
      const lw = Math.max(3, W / 220);
      for (const s of [...this.strokes, ...(this.cur ? [this.cur] : [])]) {
        c.strokeStyle = s.color; c.fillStyle = s.color; c.lineWidth = lw; c.lineCap = "round"; c.lineJoin = "round";
        c.shadowColor = "rgba(0,0,0,.55)"; c.shadowBlur = lw * 1.5;
        const P = s.pts.map(([x, y]) => [x * W, y * H]);
        if (s.tool === "pen") { c.beginPath(); P.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y))); c.stroke(); }
        else if (s.tool === "circle" && P[1]) { const [a, b] = P; c.beginPath(); c.ellipse((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, Math.abs(b[0] - a[0]) / 2 || 1, Math.abs(b[1] - a[1]) / 2 || 1, 0, 0, Math.PI * 2); c.stroke(); }
        else if (s.tool === "arrow" && P[1]) {
          const [a, b] = P; const ang = Math.atan2(b[1] - a[1], b[0] - a[0]); const hl = lw * 5;
          c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0] - Math.cos(ang) * hl * 0.6, b[1] - Math.sin(ang) * hl * 0.6); c.stroke();
          c.beginPath(); c.moveTo(b[0], b[1]); c.lineTo(b[0] - hl * Math.cos(ang - 0.45), b[1] - hl * Math.sin(ang - 0.45)); c.lineTo(b[0] - hl * Math.cos(ang + 0.45), b[1] - hl * Math.sin(ang + 0.45)); c.closePath(); c.fill();
        }
      }
    },
    toggle(clipId) { if (this.host && this.host.style.display !== "none" && this.editable) this.hide(); else this.open(clipId); },
    async open(clipId) {
      const v = VF.video; if (!v) return;
      this.mount(); v.pause();
      this.clipId = clipId || (VF.range && VF.range.id) || VF.lastClipId || null;
      this.strokes = [];
      if (this.clipId) { const { clips = {} } = await chrome.storage.local.get("clips"); const c = clips[this.clipId]; if (c && c.drawing) this.strokes = JSON.parse(JSON.stringify(c.drawing.strokes || [])); }
      this.editable = true; this.sr.querySelector(".box").className = "box"; this.host.style.display = "block"; this.syncBar(); this.place();
      VF.drawing = true; pushState();
      HUD.flash("Draw on the frame", this.clipId ? "Save to clip keeps it with the clip" : "Clip something first to save a drawing");
    },
    show(drawing, editable) { this.mount(); this.strokes = (drawing && drawing.strokes) || []; this.editable = !!editable; this.sr.querySelector(".box").className = editable ? "box" : "box ro"; this.host.style.display = "block"; this.place(); },
    hide() { if (this.host) this.host.style.display = "none"; this.editable = false; VF.drawing = false; pushState(); },
    async save() {
      if (!this.clipId) { HUD.flash("No clip to save to", "Press C to clip first"); return; }
      const { clips = {} } = await chrome.storage.local.get("clips"); const c = clips[this.clipId];
      if (!c) { HUD.flash("That clip was deleted"); return; }
      await store("patch", c.id, { drawing: { strokes: this.strokes } });
      HUD.flash("Drawing saved", "It shows at the start of the clip");
      this.hide();
    },
  };

  /* ---------------- messaging between frames ---------------- */
  // Video frame -> top: state + events. Top -> video frame: commands.
  let videoFrameWin = null; // top: which child window has the video
  function send(evt) { if (TOP) toPanel(evt); else window.top.postMessage({ ns: NS, kind: "evt", evt }, "*"); }
  function pushState() { const s = VF.state(); if (!s) return; if (TOP) toPanel({ op: "state", state: s }); else window.top.postMessage({ ns: NS, kind: "state", state: s }, "*"); }
  function cmd(c) {
    if (VF.video) return VF.cmd(c);
    if (TOP) {
      const targets = videoFrameWin ? [videoFrameWin] : [...document.querySelectorAll("iframe")].map((f) => f.contentWindow).filter(Boolean);
      targets.forEach((w) => { try { w.postMessage({ ns: NS, kind: "cmd", cmd: c }, "*"); } catch {} });
    }
  }
  const ourChild = (w) => [...document.querySelectorAll("iframe")].some((f) => f.contentWindow === w);
  window.addEventListener("message", (e) => {
    const m = e.data; if (!m || m.ns !== NS || !NFHS.test(e.origin)) return;
    if (TOP ? !ourChild(e.source) : e.source !== window.top) return;
    if (m.kind === "cmd" && !TOP) { if (VF.video) VF.cmd(m.cmd); }
    else if (m.kind === "state" && TOP && m.state) {
      const first = videoFrameWin !== e.source;
      videoFrameWin = e.source; lastState = m.state;
      if (first) { try { e.source.postMessage({ ns: NS, kind: "cmd", cmd: { op: "meta", meta: META } }, "*"); } catch {} }
      topHashSeek(m.state);
      toPanel({ op: "state", state: { ...m.state, meta: META } });
    }
    else if (m.kind === "needMeta" && TOP) { try { e.source.postMessage({ ns: NS, kind: "cmd", cmd: { op: "meta", meta: META } }, "*"); } catch {} }
    else if (m.kind === "evt" && TOP) toPanel(m.evt);
    else if (m.kind === "key" && TOP) handleKey(String(m.key), !!m.shift);
  });
  // Video in an iframe: only the top frame can read #efc=, so it sends the jump once the player is ready.
  let hashTarget = null;
  // #nest=<bookmark id>: a Game Film link from The Nest. The bookmark comes from the clip library; a brand-new one
  // (made by another coach) may still be on its way from The Nest, so ask for a sync and wait a little.
  async function nestBookmark() {
    const hm = location.hash.match(/(?:^#|&)nest=([A-Za-z0-9][A-Za-z0-9_-]{0,63})/); if (!hm || !alive()) return null;
    const id = hm[1];
    for (let i = 0; i < 40; i++) {
      const { clips = {} } = await chrome.storage.local.get("clips"); const c = clips[id];
      if (c && !c.deleted) return { start: +c.start, end: c.moment ? null : +c.end, id, drawing: c.drawing || null };
      if (i === 0) chrome.runtime.sendMessage({ type: "film:sync" }).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }
    HUD.flash("Couldn't find that bookmark", "Open The Nest in this browser, then try the link again");
    return null;
  }
  const readHash = async () => {
    const hm = location.hash.match(/efc=(\d+(?:\.\d+)?)(?:-(\d+(?:\.\d+)?))?/); hashTarget = hm ? { t: +hm[1], end: hm[2] ? +hm[2] : null } : null;
    const nb = await nestBookmark(); if (nb) { hashTarget = { t: nb.start, end: nb.end, id: nb.id, drawing: nb.drawing }; topHashSeek(lastState); }
  };
  function topHashSeek(st) {
    if (!hashTarget || !st || !(st.d > hashTarget.t)) return;
    const h = hashTarget; hashTarget = null;
    cmd(h.end ? { op: "playRange", id: h.id || "link", start: h.t, end: h.end, label: "Linked clip", drawing: h.drawing || null } : { op: "seek", t: h.t, play: true });
  }
  if (TOP) readHash(); else window.top.postMessage({ ns: NS, kind: "needMeta" }, "*");

  /* ---------------- panel port (top frame) ---------------- */
  let ports = new Set(), lastState = null;
  function toPanel(msg) { ports.forEach((p) => { try { p.postMessage(msg); } catch { ports.delete(p); } }); }
  if (TOP && alive()) {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== "efc-room") return;
      ports.add(port);
      port.onDisconnect.addListener(() => ports.delete(port));
      port.onMessage.addListener((c) => { if (c.op === "hello") { META = topMeta(); cmd({ op: "meta", meta: META }); port.postMessage({ op: "meta", meta: META }); } else cmd(c); });
    });
  }

  /* ---------------- keyboard ---------------- */
  // C start/finish clip · Shift+C quick clip · Esc cancel · K play/pause · J/L back/forward 5s (Shift 15s)
  // , . frame step · [ ] speed · D draw · 1–7 tag the clip you just made
  async function handleKey(k, shift) {
    if (k === "c") return shift ? (VF.video ? VF.quickMark() : cmd({ op: "quick" })) : cmd({ op: "clip" });
    if (k === "escape") { cmd({ op: "cancel" }); cmd({ op: "stopRange" }); return; }
    if (k === "k") return cmd({ op: "toggle" });
    if (k === "j") return cmd({ op: "nudge", d: shift ? -15 : -5 });
    if (k === "l") return cmd({ op: "nudge", d: shift ? 15 : 5 });
    if (k === ",") return cmd({ op: "step", d: -1 });
    if (k === ".") return cmd({ op: "step", d: 1 });
    if (k === "[") return cmd({ op: "rateStep", d: -1 });
    if (k === "]") return cmd({ op: "rateStep", d: 1 });
    if (k === "d") return cmd({ op: "draw" });
  }
  const KEYS = new Set(["c", "escape", "k", "j", "l", ",", ".", "[", "]", "d"]);
  window.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || typingIn(e)) return;
    const k = e.key.toLowerCase();
    if (!KEYS.has(k)) return;
    const local = !!VF.video;
    if (!local && !(TOP && videoFrameWin) && TOP) return; // no player on this page: leave keys alone
    const st = local ? VF.state() : lastState || {};
    if (/^[1-7]$/.test(k) && !(st && st.tagOpen)) return; // numbers only right after a clip
    if (k === "escape" && !(st && (st.rec || st.range || st.drawing))) return;
    if (Draw.editable && ["a", "p", "o", "z", "s"].includes(k)) return;
    e.preventDefault(); e.stopPropagation();
    if (e.repeat) return;
    if (TOP || VF.video) handleKey(k, e.shiftKey); else window.top.postMessage({ ns: NS, kind: "key", key: k, shift: e.shiftKey }, "*");
  }, true);
  // drawing tool keys
  window.addEventListener("keydown", (e) => {
    if (!Draw.editable || typingIn(e) || e.metaKey || e.ctrlKey) return;
    const k = e.key.toLowerCase(), map = { a: "arrow", p: "pen", o: "circle" };
    if (map[k]) { Draw.tool = map[k]; Draw.syncBar(); e.preventDefault(); }
    else if (k === "z") { Draw.strokes.pop(); Draw.paint(); e.preventDefault(); }
    else if (k === "s") { Draw.save(); e.preventDefault(); }
  }, true);
  // extra commands that only exist in the video frame
  const baseCmd = VF.cmd.bind(VF);
  VF.cmd = function (c) { if (c.op === "quick") return VF.quickMark(); if (c.op === "tag") return VF.tagLast(c.n); return baseCmd(c); };

  /* ---------------- boot + loops ---------------- */
  function bootVideoFrame() {
    const v = findVideo(); if (!v || v._efc) return;
    v._efc = true; VF.v = v;
    HUD.mount();
    v.addEventListener("timeupdate", () => VF.onTime());
    ["play", "pause", "ratechange", "seeked", "loadedmetadata"].forEach((ev) => v.addEventListener(ev, pushState));
    deepLinkSeek(v);
  }
  // NFHS link with #efc=SECONDS (from The Nest or the Film Room library): jump there once the video can play.
  async function deepLinkSeek(v) {
    let target = null, end = null, id = null, drawing = null;
    const hm = (TOP ? location.hash : "").match(/efc=(\d+(?:\.\d+)?)(?:-(\d+(?:\.\d+)?))?/);
    if (hm) { target = +hm[1]; end = hm[2] ? +hm[2] : null; }
    const nb = TOP ? await nestBookmark() : null;
    if (nb) ({ start: target, end, id, drawing } = nb);
    if (alive()) {
      const { pendingSeek } = await chrome.storage.local.get("pendingSeek");
      if (pendingSeek && Date.now() - pendingSeek.at < 120000) {
        for (let i = 0; i < 20 && !(META && META.key); i++) await new Promise((r) => setTimeout(r, 250));
        if (META && META.key === pendingSeek.key) { target = pendingSeek.start; end = pendingSeek.end; id = pendingSeek.id; chrome.storage.local.remove("pendingSeek"); }
      }
    }
    if (target == null) return;
    const go = () => {
      if (!(v.duration > target)) return false;
      if (end) VF.playRange({ id: id || "link", start: target, end, label: "Linked clip", drawing }); else { v.currentTime = target; v.play().catch(() => {}); }
      HUD.flash("Jumped to " + fmt(target), v.paused ? "Press play if it doesn't start" : "");
      return true;
    };
    if (go()) return;
    const iv = setInterval(() => { if (go()) clearInterval(iv); }, 500);
    setTimeout(() => clearInterval(iv), 180000);
  }

  let scanAt = 0;
  setInterval(() => {
    if (!alive()) return;
    if ((!VF.v || !VF.v.isConnected) && Date.now() - scanAt > 1500) { scanAt = Date.now(); VF.v = null; bootVideoFrame(); }
    const v = VF.v && VF.v.isConnected ? VF.v : null;
    if (v) {
      const r = v.getBoundingClientRect(); const sig = [Math.round(r.left), Math.round(r.top), !!VF.rec, VF.range && VF.range.id].join(",");
      if (HUD.sig !== sig) { HUD.sig = sig; HUD.render(); } else HUD.tick();
      VF.onTime(); pushState(); Draw.place();
    } else if (TOP && !videoFrameWin) toPanel({ op: "state", state: null, meta: META });
  }, 250);
  document.addEventListener("fullscreenchange", () => {
    const fs = document.fullscreenElement; const parent = fs && fs.tagName !== "VIDEO" ? fs : document.documentElement;
    [HUD.host, Draw.host].forEach((h) => h && h.parentNode !== parent && parent.appendChild(h));
    HUD.render(); Draw.place();
  });

  if (TOP) {
    let last = location.href;
    setInterval(() => { if (location.href !== last) { last = location.href; META = topMeta(); cmd({ op: "meta", meta: META }); toPanel({ op: "meta", meta: META }); } }, 800);
    new MutationObserver(() => { const m = topMeta(); if (m.title !== (META && META.title)) { META = m; toPanel({ op: "meta", meta: META }); } }).observe(document.querySelector("title") || document.head, { childList: true, subtree: true, characterData: true });
    window.addEventListener("hashchange", () => { if (VF.video) deepLinkSeek(VF.video); else { readHash(); topHashSeek(lastState); } });
  }
  bootVideoFrame();
})();
