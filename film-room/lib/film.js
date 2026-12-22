// Sync with The Nest's Game Film, through an open Nest tab.
// The Nest page documents the protocol (index.html, "Browser add-on link"): the add-on never signs in;
// bridge.js on the Nest page passes messages, and the page saves with the coach's own session.
// A clip's id is its bookmark id. `seen` is the bookmark ts we last got from The Nest (null: never sent).
// A clip goes to The Nest only after the coach taps "Send to Nest" (send:true); after that, edits and deletes follow.
import { fmt, gameUrl } from "./util.js";

const NEST = "https://cpceagleshoops.github.io/cpceagles/";
const KEY = /^[A-Za-z0-9]{6,64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(Math.min(1, Math.max(0, x)) * 1e4) / 1e4;
const secs = (t) => (/^\d{1,2}(:[0-5]\d){1,2}$/.test(String(t || "")) ? String(t).split(":").reduce((a, x) => a * 60 + +x, 0) : null);

// NFHS page address exactly as The Nest stores a film link: https://www.nfhsnetwork.com/events/<school>/<key>
export const canonical = (url) => { const u = gameUrl(url); const m = /^https:\/\/(?:www\.)?nfhsnetwork\.com\/events\/([A-Za-z0-9_-]+)\/([A-Za-z0-9]+)$/.exec(u); return m ? `https://www.nfhsnetwork.com/events/${m[1]}/${m[2]}` : null; };

// --- drawings: ours keep tools (arrow, circle, pen); The Nest keeps polylines {c, w, p, a?} ---
function toStrokes(strokes, at) {
  const out = [];
  for (const s of strokes || []) {
    const c = /^#[0-9a-f]{6}$/i.test(s.color) ? s.color.toLowerCase() : "#ffd34d", w = 4, P = s.pts || [];
    if (P.length < 2) continue;
    const add = (p) => out.push({ c, w, p: p.map(([x, y]) => [r4(x), r4(y)]), a: at });
    if (s.tool === "circle") {
      const [a, b] = P, cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2, rx = Math.abs(b[0] - a[0]) / 2, ry = Math.abs(b[1] - a[1]) / 2;
      add(Array.from({ length: 33 }, (_, i) => [cx + rx * Math.cos((i / 32) * 2 * Math.PI), cy + ry * Math.sin((i / 32) * 2 * Math.PI)]));
    } else if (s.tool === "arrow") {
      const [a, b] = P, ang = Math.atan2(b[1] - a[1], b[0] - a[0]), hl = 0.035;
      add([a, b]);
      add([[b[0] - hl * Math.cos(ang - 0.45), b[1] - hl * Math.sin(ang - 0.45)], b, [b[0] - hl * Math.cos(ang + 0.45), b[1] - hl * Math.sin(ang + 0.45)]]);
    } else add(P.slice(0, 4000));
  }
  return out.slice(0, 200);
}
const fromStrokes = (d) => ({ strokes: (d || []).map((k) => ({ tool: "pen", color: k.c, pts: k.p })) });

// A clip as a Game Film bookmark row (the fields The Nest's form allows; title -> note)
export function toRow(c) {
  const start = Math.max(0, +c.start || 0), t = fmt(start);
  const row = { id: c.id, ts: Math.floor(c.updatedAt || Date.now()), t, ts0: Math.floor(r2(start)) === Math.floor(start) ? r2(start) : Math.floor(start) };
  if (c.end != null && !c.moment) { const e = Math.max(Math.floor(start) + 1, Math.ceil(+c.end)); row.end = fmt(e); }
  const note = String(c.title || "").trim().slice(0, 600); if (note) row.note = note;
  if (Array.isArray(c.tags) && c.tags.length) row.tags = c.tags.slice(0, 8);
  for (const k of ["period", "clock", "us", "them", "clip"]) if (c.nest && c.nest[k] != null && c.nest[k] !== "") row[k] = c.nest[k];
  if (c.drawing && c.drawing.strokes && c.drawing.strokes.length) {
    const d = c.drawing.nest && c.drawing.src === JSON.stringify(c.drawing.strokes) ? c.drawing.nest : toStrokes(c.drawing.strokes, r2(start));
    if (d.length) row.draw = d;
  }
  return row;
}

// A bookmark row from The Nest, as fields on a clip
export function fromRow(row, key, prev = {}) {
  const start = typeof row.ts0 === "number" ? row.ts0 : secs(row.t) ?? 0;
  const end = secs(row.end);
  const c = {
    id: row.id, gameKey: key, start, end: end ?? start + 8, moment: end == null, title: row.note || "",
    tags: row.tags || [], seen: row.ts, send: true,
    nest: { period: row.period, clock: row.clock, us: row.us, them: row.them, clip: row.clip },
  };
  if (row.draw && row.draw.length) {
    const same = prev.drawing && prev.drawing.nest && JSON.stringify(prev.drawing.nest) === JSON.stringify(row.draw);
    c.drawing = same ? prev.drawing : { ...fromStrokes(row.draw), nest: row.draw, src: JSON.stringify(fromStrokes(row.draw).strokes) };
  } else c.drawing = null;
  return c;
}

/**
 * One sync pass. call(msg) sends a request to the Nest page and resolves with its reply.
 * store: { all() -> every clip incl. deleted, merge(list), purge(ids) }.
 */
export async function sync(call, store, tell) {
  const clips = await store.all();
  const report = { at: 0, sent: 0, got: 0, removed: 0, bad: [], double: [], games: {} };
  const keyed = clips.filter((c) => KEY.test(c.gameKey || "") && ID.test(c.id));
  const want = new Set(keyed.filter((c) => c.send || c.seen != null).map((c) => c.gameKey));
  const pages = {};
  for (const c of keyed) if (want.has(c.gameKey) && c.gameTitle) pages[c.gameKey] = c.gameTitle;
  const p = await call({ type: "pull", keys: [...want], pages });
  if (!p || !p.ok || !p.games) throw new Error("pull_failed");

  for (const [key, g] of Object.entries(p.games)) {
    if (!KEY.test(key) || !g) continue;
    report.games[key] = g.state === "none" ? { state: "none", choices: (g.choices || []).slice(0, 8) } : { state: g.state, ref: g.ref || "" };
    if (g.state === "double") { report.double.push(key); continue; }
    if (g.state !== "linked" || !Array.isArray(g.rows)) continue;
    const rows = new Map(g.rows.filter((r) => r && ID.test(r.id)).map((r) => [r.id, r]));
    const mine = new Map(keyed.filter((c) => c.gameKey === key).map((c) => [c.id, c]));
    const merges = [], purges = [];
    const url = (keyed.find((c) => c.gameKey === key && c.url) || {}).url || null;
    const meta = keyed.find((c) => c.gameKey === key && c.gameTitle) || {};
    let bad = 0;

    // The Nest's rows: new ones come in, changed ones update, and our edits and deletes go out.
    for (const [id, row] of rows) {
      const c = mine.get(id);
      if (!c) { merges.push({ ...fromRow(row, key), url, gameTitle: meta.gameTitle, gameDate: meta.gameDate, teams: meta.teams || [], level: meta.level, createdAt: Date.now(), updatedAt: Date.now(), dirty: false }); report.got++; continue; }
      if (c.deleted) {
        const r = await call({ type: "remove", key, id, seen: c.seen ?? null });
        if (r && r.ok) { purges.push(id); report.removed++; }
        else if (r && r.changed) merges.push({ ...fromRow(row, key, c), deleted: false, dirty: false }); // edited in The Nest meanwhile: it stays
        continue;
      }
      if (c.dirty && c.send) {
        let r = await call({ type: "save", key, row: toRow(c), seen: c.seen ?? null });
        if (r && r.changed) r = await call({ type: "save", key, row: toRow(c), seen: row.ts }); // both changed: this edit is the newest
        if (r && r.ok) { merges.push({ id, seen: r.ts, dirty: false, _ifUpdatedAt: c.updatedAt }); report.sent++; }
        else if (r && r.refused) bad++;
        continue;
      }
      if (row.ts !== c.seen) { merges.push({ ...fromRow(row, key, c), dirty: false, _ifClean: true }); report.got++; }
    }
    // Ours that The Nest doesn't have: new ones are sent; ones it had before were deleted there.
    for (const [id, c] of mine) {
      if (rows.has(id)) continue;
      if (c.seen != null) { purges.push(id); report.removed++; continue; }
      if (!c.send || c.deleted) continue;
      const r = await call({ type: "save", key, row: toRow(c), seen: null });
      if (r && r.ok) { merges.push({ id, seen: r.ts, dirty: false, _ifUpdatedAt: c.updatedAt }); report.sent++; }
      else if (r && r.refused) bad++;
    }
    if (bad) report.bad.push({ key, n: bad });
    if (merges.length) await store.merge(merges);
    if (purges.length) await store.purge(purges);
  }
  report.at = Date.now();
  tell && tell({ type: "status", at: report.at, bad: report.bad, double: report.double });
  return report;
}

/** Link the NFHS game to a Nest game, so its bookmarks have a home. */
export async function link(call, url, ref, replace) {
  const u = canonical(url); if (!u) throw new Error("not_nfhs");
  const key = u.split("/").pop();
  return call({ type: "link", key, url: u, ref, ...(replace ? { replace } : {}) });
}

export { NEST };
