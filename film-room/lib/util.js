// Shared helpers for the panel and the service worker.
export const fmt = (s, tenths = false) => {
  s = Math.max(0, s || 0);
  const whole = Math.floor(s);
  const h = Math.floor(whole / 3600), m = Math.floor((whole % 3600) / 60), x = whole % 60;
  const base = (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(x).padStart(2, "0");
  return tenths ? base + "." + Math.floor((s - whole) * 10) : base;
};
export const parseT = (str) => {
  const p = String(str ?? "").trim().split(":").map((n) => n.trim());
  if (!p.length || p.length > 3 || p.some((n) => !/^\d{1,3}(\.\d+)?$/.test(n))) return null;
  return p.reduce((a, n) => a * 60 + +n, 0);
};
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const uid = (p = "c") => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
export const norm = (s) => String(s || "").toLowerCase().replace(/\b(the|school|high|hs|academy|preparatory|prep\.?)\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim();

// NFHS game identity from a URL like /events/<school>/<gamXXXX>
export const gameKeyFromUrl = (u) => {
  try { const m = new URL(u).pathname.match(/\/events\/[^/]+\/([^/?#]+)/); return m ? m[1] : null; } catch { return null; }
};
export const gameUrl = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/$/, ""); } catch { return u; } };
export const deepLink = (url, start) => gameUrl(url) + "#efc=" + Math.floor(start || 0);

// "Bush vs Northwest - Boys Varsity Basketball 12/08/2026 | Live & On Demand"
export function parseTitle(t) {
  const title = String(t || "").split("|")[0].trim();
  const m = title.match(/^(.+?)\s+vs\.?\s+(.+?)\s+-\s+(.*?)(\d{1,2}\/\d{1,2}\/\d{4})?\s*$/i);
  if (!m) return { title, teams: [], level: "", date: "" };
  const level = /junior varsity|\bjv\b/i.test(m[3]) ? "JV" : /freshman|c-?team/i.test(m[3]) ? "C" : /varsity/i.test(m[3]) ? "V" : "";
  let date = "";
  if (m[4]) { const [mm, dd, yy] = m[4].split("/"); date = `${yy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`; }
  return { title, teams: [m[1].trim(), m[2].trim()], level, date };
}
export const OUR_NAMES = ["cedar park christian", "cedar park chr", "cpc", "cedar park"];
export const isUs = (name) => { const n = String(name || "").toLowerCase(); return OUR_NAMES.some((o) => n.startsWith(o)) && !/lynnwood|cpcl/.test(n); };

export const TAGS = [
  { k: "off", label: "Offense", key: "1" },
  { k: "def", label: "Defense", key: "2" },
  { k: "trans", label: "Transition", key: "3" },
  { k: "blob", label: "BLOB", key: "4" },
  { k: "slob", label: "SLOB", key: "5" },
  { k: "press", label: "Press", key: "6" },
  { k: "other", label: "Other", key: "7" },
];
export const OUTCOMES = ["Score", "Miss", "Turnover", "Foul", "Stop", "And-1"];
export const tagLabel = (k) => (TAGS.find((t) => t.k === k) || { label: k || "" }).label;

export const matchup = (c) => (c.teams || []).length > 1 ? c.teams.slice(0, 2).join(" vs ") : (c.gameTitle || "").replace(/\s*-\s*Boys.*$/, "");
export function clipLabel(c) {
  if (c.title) return c.title;
  const head = [c.team, tagLabel(c.tag), c.play, c.outcome].filter(Boolean).join(" · ");
  const who = (c.players || []).length ? " (" + c.players.map((n) => "#" + n).join(", ") + ")" : "";
  return (head || "Clip") + who + (c.note ? ": " + c.note : "");
}
export const clipLen = (c) => Math.max(1, (c.end ?? c.start + 10) - c.start);
