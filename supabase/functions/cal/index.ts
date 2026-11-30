// Supabase Edge Function "cal": a read-only iCalendar feed for families' phone calendars.
// GET /functions/v1/cal?t=TOKEN&lvl=all|v|jv|c
// No login (Verify JWT is OFF for this function). The unguessable token in settings/calfeed is the only key.
// Never includes coaches-only events. Reads public.docs with the service role (server side only).
// @ts-nocheck
/* The Nest calendar feed: pure RFC 5545 generator. Shared by the Edge Function (Deno) and the web app (copied inline).
   No I/O here: rows in, text out. Times are wall-clock America/Los_Angeles (TZID + VTIMEZONE). */
const TZID = "America/Los_Angeles";
const LEVEL_NAMES = { V: "Varsity", JV: "JV", C: "C-Team" };
const LEVEL_KEYS = ["V", "JV", "C"];
const VTIMEZONE = [
  "BEGIN:VTIMEZONE", "TZID:America/Los_Angeles", "X-LIC-LOCATION:America/Los_Angeles",
  "BEGIN:DAYLIGHT", "TZOFFSETFROM:-0800", "TZOFFSETTO:-0700", "TZNAME:PDT", "DTSTART:19700308T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU", "END:DAYLIGHT",
  "BEGIN:STANDARD", "TZOFFSETFROM:-0700", "TZOFFSETTO:-0800", "TZNAME:PST", "DTSTART:19701101T020000", "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU", "END:STANDARD",
  "END:VTIMEZONE"];
/* TEXT escaping (RFC 5545 3.3.11) */
function escText(s) {
  return String(s == null ? "" : s).replace(/\r\n?/g, "\n").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
}
/* Fold to 75 octets per line (UTF-8), never splitting a character; continuation lines start with one space */
function foldLine(line) {
  const enc = (c) => { const n = c.codePointAt(0); return n < 0x80 ? 1 : n < 0x800 ? 2 : n < 0x10000 ? 3 : 4; };
  const out = []; let cur = "", bytes = 0, limit = 75;
  for (const ch of line) {
    const b = enc(ch);
    if (bytes + b > limit) { out.push(cur); cur = " "; bytes = 1; limit = 75; }
    cur += ch; bytes += b;
  }
  out.push(cur);
  return out.join("\r\n");
}
const pad = (n) => String(n).padStart(2, "0");
const realDate = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ""); if (!m) return false; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]; };
const hm = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || "").trim()); return m && +m[1] < 24 && +m[2] < 60 ? [+m[1], +m[2]] : null; };
const addDays = (ymd, n) => { const [y, m, d] = ymd.split("-").map(Number); const x = new Date(Date.UTC(y, m - 1, d + n)); return x.getUTCFullYear() + "-" + pad(x.getUTCMonth() + 1) + "-" + pad(x.getUTCDate()); };
const dateVal = (ymd) => ymd.replace(/-/g, "");
/* local wall time + minutes (handles crossing midnight; DST is the calendar app's job via TZID) */
function wall(ymd, h, mi, plusMin) {
  let total = h * 60 + mi + (plusMin || 0); let day = ymd;
  while (total >= 1440) { total -= 1440; day = addDays(day, 1); }
  while (total < 0) { total += 1440; day = addDays(day, -1); }
  return dateVal(day) + "T" + pad(Math.floor(total / 60)) + pad(total % 60) + "00";
}
function utcStamp(ms) { const d = new Date(ms); return d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + "T" + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + "Z"; }
/* One VEVENT. item: {uid, summary, date, start?, end?, durationMin?, location?, description?, url?, lastModified?, cancelled?} (cancelled: STATUS:CANCELLED) */
function vevent(item, nowMs) {
  const L = ["BEGIN:VEVENT", "UID:" + item.uid, "DTSTAMP:" + utcStamp(nowMs)];
  if (item.lastModified) L.push("LAST-MODIFIED:" + utcStamp(item.lastModified));
  const s = hm(item.start);
  if (!s) { L.push("DTSTART;VALUE=DATE:" + dateVal(item.date), "DTEND;VALUE=DATE:" + dateVal(addDays(item.date, 1))); }
  else {
    const e = hm(item.end); let endMin = item.durationMin || 60;
    if (e) { const diff = (e[0] * 60 + e[1]) - (s[0] * 60 + s[1]); endMin = diff > 0 ? diff : diff + 1440; }
    L.push("DTSTART;TZID=" + TZID + ":" + wall(item.date, s[0], s[1], 0), "DTEND;TZID=" + TZID + ":" + wall(item.date, s[0], s[1], endMin));
  }
  if (item.cancelled) L.push("STATUS:CANCELLED");
  L.push("SUMMARY:" + escText((item.cancelled ? "Cancelled: " : "") + item.summary));
  if (item.location) L.push("LOCATION:" + escText(item.location));
  if (item.description) L.push("DESCRIPTION:" + escText(item.description));
  if (item.url) L.push("URL:" + String(item.url).replace(/[\r\n]/g, ""));
  L.push("END:VEVENT");
  return L;
}
/* Whole calendar */
function buildCalendar({ name, items, now }) {
  const nowMs = now == null ? Date.now() : +now;
  const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//The Nest//CPC Eagles Basketball//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:" + escText(name || "The Nest"), "X-WR-TIMEZONE:" + TZID, "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H", ...VTIMEZONE];
  for (const it of items || []) { if (it && it.uid && realDate(it.date)) L.push(...vevent(it, nowMs)); }
  L.push("END:VCALENDAR");
  return L.map(foldLine).join("\r\n") + "\r\n";
}
/* ---------- rows -> items ---------- */
const teamsOf = (e) => (Array.isArray(e.teams) ? LEVEL_KEYS.filter((k) => e.teams.includes(k)) : LEVEL_KEYS.slice());
function levelPrefix(teams) { const t = teams.length ? teams : LEVEL_KEYS; return t.length === LEVEL_KEYS.length ? "" : t.map((k) => LEVEL_NAMES[k]).join(" & "); }
/* "JV: Practice", unless the title already names the level */
function withLevel(title, teams) {
  const p = levelPrefix(teams); const t = String(title || "").trim();
  if (!p) return t;
  const names = teams.flatMap((k) => k === "C" ? ["C-Team", "C Team", "CTeam", "C:"] : k === "V" ? ["Varsity", "V:"] : ["JV"]);
  return names.some((n) => t.toLowerCase().startsWith(n.toLowerCase())) ? t : p + ": " + t;
}
function eventItem(id, e) {
  const teams = teamsOf(e);
  return { uid: "events-" + id + "@cpceagles", summary: withLevel(e.title, teams), date: e.date, start: e.start || "", end: e.end || "",
    durationMin: e.kind === "game" ? 90 : 60, description: e.note || "", lastModified: e.edited || e.ts || null, cancelled: e.cancelled === true };
}
const SITE = (g) => (["home", "away", "neutral"].includes(g.site) ? g.site : g.home ? "home" : "away");
function gameItem(id, g, opp, opts) {
  const o = opp || {}; const site = SITE(g); const vs = site === "away" ? "@" : "vs";
  const exh = g.type === "exh";
  const summary = "Varsity " + vs + " " + (o.name || "Opponent") + (exh ? " (Exhibition" + (g.event ? ", " + g.event : "") + ")" : "");
  const location = site === "home" ? (opts && opts.homeGym) || "Home" : site === "neutral" ? (g.venue || "Neutral site") : (o.city ? o.city : "Away");
  const played = g.us != null && g.them != null && g.us !== "" && g.them !== "";
  const res = played ? ((+g.us > +g.them ? "W " : "L ") + (+g.us || 0) + "–" + (+g.them || 0) + (g.ot ? " (OT)" : "")) : "";
  const watch = opts && opts.nfhs ? "Watch: " + opts.nfhs : "";
  const t = /^\d{1,2}:\d{2}$/.test(g.time || "") ? g.time : "";
  return { uid: "games-" + id + "@cpceagles", summary, date: g.date, start: t, end: "", durationMin: 120, location,
    description: [res && "Final: " + res, watch].filter(Boolean).join("\n"), url: (opts && opts.nfhs) || "", lastModified: g.edited || g.ts || null, cancelled: g.cancelled === true };
}
/* Feed rows: {coll,id,data}. lvl: all|v|jv|c. Coaches-only events are never included. */
function feedItems(rows, lvl, opts) {
  const L = String(lvl || "all").toLowerCase(); const want = { v: "V", jv: "JV", c: "C" }[L] || null;
  const opps = {}; for (const r of rows) if (r.coll === "opps" && r.data) opps[r.id] = r.data;
  const out = [];
  for (const r of rows) {
    const d = r.data || {}; if (d.deleted) continue;
    if (r.coll === "events") {
      if (d.who === "coaches" || !realDate(d.date) || !String(d.title || "").trim()) continue;
      const t = teamsOf(d); if (want && t.length && !t.includes(want)) continue;
      out.push(eventItem(r.id, d));
    } else if (r.coll === "games") {
      if (want && want !== "V") continue; if (!realDate(d.date)) continue;
      out.push(gameItem(r.id, d, opps[d.opp], opts));
    }
  }
  return out.sort((a, b) => (a.date + (a.start || "")).localeCompare(b.date + (b.start || "")));
}
const calName = (lvl) => { const k = { v: "V", jv: "JV", c: "C" }[String(lvl || "").toLowerCase()]; return k ? "The Nest · " + LEVEL_NAMES[k] : "The Nest"; };


const NFHS = "https://www.nfhsnetwork.com/schools/cedar-park-christian-school-bothell-wa/basketball";
const HOME_GYM = "CPC Bothell Gym";
const URL_ = Deno.env.get("SUPABASE_URL") ?? "";
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

type Row = { coll: string; id: string; data: Record<string, unknown> };

async function rest(path: string): Promise<Row[]> {
  const out: Row[] = [];
  const size = 1000;
  for (let from = 0; ; from += size) {
    const r = await fetch(`${URL_}/rest/v1/${path}`, {
      headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, Range: `${from}-${from + size - 1}`, "Range-Unit": "items" },
    });
    if (!r.ok) throw new Error(`db ${r.status}`);
    const page = (await r.json()) as Row[];
    out.push(...page);
    if (page.length < size) break;
  }
  return out;
}

// Constant-time compare: hash both sides to equal-length digests, then compare every byte.
async function sameToken(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

const notFound = () => new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

Deno.serve(async (req: Request) => {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, HEAD" } });
  const u = new URL(req.url);
  const t = (u.searchParams.get("t") ?? "").trim();
  const lvl = (u.searchParams.get("lvl") ?? "all").toLowerCase();
  if (!t || t.length > 128 || !["all", "v", "jv", "c"].includes(lvl)) return notFound();
  try {
    const set = await rest("docs?select=coll,id,data&coll=eq.settings&id=eq.calfeed");
    const token = String((set[0]?.data as { token?: string } | undefined)?.token ?? "");
    if (!token || !(await sameToken(t, token))) return notFound();
    const rows = await rest("docs?select=coll,id,data&coll=in.(events,games,opps)&order=coll.asc,id.asc");
    const body = buildCalendar({ name: calName(lvl), items: feedItems(rows, lvl, { nfhs: NFHS, homeGym: HOME_GYM }), now: Date.now() });
    return new Response(req.method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Cache-Control": "max-age=900",
        "Content-Disposition": `inline; filename="the-nest-${lvl}.ics"`,
      },
    });
  } catch (_e) {
    return new Response("Calendar is temporarily unavailable\n", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "300" } });
  }
});
