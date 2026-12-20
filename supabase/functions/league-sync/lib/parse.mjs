// Pure parsers and planners for the league + opponent tracker. No I/O here, so it runs
// the same under Node tests and the Deno Edge Function.

const decode = (s) => String(s)
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#0?39;|&#8217;|&rsquo;/g, "'")
  .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const text = (html) => decode(String(html).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

/** Normalized team name used for matching across sources. */
export function norm(name) {
  return String(name || "").toLowerCase()
    .replace(/\[.*?\]|\(.*?\)/g, " ")
    .replace(/[’']/g, "")
    .replace(/\b(high school|hs|secondary school|school|academy)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Emerald Sound / wpanetwork seasonal standings widget -> rows for one sport.
 * The widget is a document.write("...") script; we only need the HTML inside.
 */
export function parseStandings(widget, sport = "Boys Basketball") {
  const src = String(widget).replace(/\\(["'\/])/g, "$1");
  const start = src.indexOf(`>${sport}<`);
  if (start < 0) throw new Error("sport_not_found");
  const next = src.indexOf("standings_sport_container", start);
  const block = src.slice(start, next < 0 ? undefined : next);
  const rows = [];
  const parts = block.split(/<div class='standings_division_header'>/).slice(1);
  for (const part of parts) {
    const div = text(part.slice(0, part.indexOf("<")));
    for (const tr of part.match(/<tr class='table1_row\d'[\s\S]*?<\/tr>/g) || []) {
      const cell = (k) => { const m = tr.match(new RegExp(`standings_${k}'[^>]*>([\\s\\S]*?)</td>`)); return m ? text(m[1]) : ""; };
      const n = (k) => { const v = parseInt(cell(k), 10); return Number.isFinite(v) ? v : 0; };
      const name = cell("TM");
      if (name) rows.push({ div, name, lw: n("LW"), ll: n("LL"), w: n("W"), l: n("L") });
    }
  }
  if (!rows.length) throw new Error("no_rows");
  return rows;
}

const pad = (n) => String(n).padStart(2, "0");
/** UTC ISO -> {date:"YYYY-MM-DD", time:"HH:MM"} in Pacific time. */
export function pacific(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${pad(p.hour)}:${p.minute}` };
}

const sameUrl = (a, b) => String(a || "").replace(/\/+$/, "").toLowerCase() === String(b || "").replace(/\/+$/, "").toLowerCase();
const cleanName = (s) => String(s || "").replace(/\s+High School$/i, "").replace(/\s+Secondary School$/i, "").trim();

/**
 * MaxPreps team schedule page -> this team's games, from the page's schema.org JSON-LD.
 * us/them are from the scouted team's side. Scores only when a result is reported.
 */
export function parseMaxpreps(html) {
  const blocks = [...String(html).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  let team = null;
  for (const b of blocks) {
    try { const j = JSON.parse(b[1]); if (j && j.mainEntity && j.mainEntity["@type"] === "SportsTeam") { team = j.mainEntity; break; } } catch { /* skip */ }
  }
  if (!team) throw new Error("no_team_block");
  const me = team.url;
  const games = [];
  for (const e of team.event || []) {
    if (!e || !e.homeTeam || !e.awayTeam || !e.startDate) continue;
    const home = sameUrl(e.homeTeam.url, me);
    if (!home && !sameUrl(e.awayTeam.url, me)) continue;
    const other = home ? e.awayTeam : e.homeTeam;
    const when = pacific(e.startDate);
    if (!when) continue;
    const desc = String(e.description || "");
    let us = null, them = null;
    const m = desc.match(/^On \d+\/\d+, the (.+?) varsity basketball team (won|lost|tied) their .*? by a score of (\d+)-(\d+)\./);
    if (m) {
      const hi = Math.max(+m[3], +m[4]), lo = Math.min(+m[3], +m[4]);
      const subjectIsOther = norm(m[1]) !== norm(team.name);
      const subjectWon = m[2] === "won";
      const weWon = m[2] === "tied" ? null : subjectIsOther ? !subjectWon : subjectWon;
      if (weWon === null) { us = +m[3]; them = +m[4]; } else { us = weWon ? hi : lo; them = weWon ? lo : hi; }
    }
    const conf = /\bnon-conference\b/.test(desc) ? false : /\bconference\b/.test(desc) ? true : null;
    games.push({ date: when.date, time: when.time, opp: cleanName(other.name), oppUrl: other.url, site: home ? "home" : "away", us, them, conf, src: e.url || me });
  }
  return { name: team.name, url: me, games };
}

/** Every team (name -> MaxPreps url) seen on any parsed schedule. */
export function teamDirectory(schedules) {
  const dir = new Map();
  for (const s of schedules) {
    if (s.url) dir.set(norm(s.name), s.url);
    for (const g of s.games) if (g.oppUrl) dir.set(norm(g.opp), g.oppUrl);
  }
  return dir;
}

/** Find an opponent's url by name in the directory (exact normalized name, then prefix). */
export function findUrl(dir, name, aliases = []) {
  for (const n of [name, ...aliases].map(norm).filter(Boolean)) {
    if (dir.has(n)) return dir.get(n);
  }
  const n = norm(name);
  if (!n) return null;
  const hits = [...dir.entries()].filter(([k]) => k.startsWith(n + " ") || n.startsWith(k + " "));
  return hits.length === 1 ? hits[0][1] : null;
}

/** Match a standings row name to an opponent doc. */
export function matchOpp(opps, name) {
  const n = norm(name);
  const hit = opps.filter((o) => [o.data.name, o.data.lname, ...(o.data.aliases || [])].some((x) => x && norm(x) === n));
  return hit.length === 1 ? hit[0] : null;
}

const rowId = (g) => "mp-" + g.date + "-" + norm(g.opp).replace(/ /g, "-").slice(0, 30);

/**
 * Merge fresh MaxPreps games into an opponent's saved schedule.
 * - Rows a coach typed (manual:true) always win; we only fill in a missing score.
 * - Other rows on the same date are replaced by the fresh row.
 * - Auto rows that MaxPreps no longer lists are dropped.
 */
export function mergeSched(existing, games) {
  const old = Array.isArray(existing) ? existing.filter(Boolean) : [];
  const dates = new Set(games.map((g) => g.date));
  const manual = old.filter((r) => r.manual);
  const keep = old.filter((r) => !r.manual && !r.auto && !dates.has(r.date));
  const out = [...manual.map((r) => ({ ...r })), ...keep];
  for (const g of games) {
    const m = out.find((r) => r.manual && r.date === g.date);
    if (m) {
      if ((m.us == null || m.us === "") && g.us != null) { m.us = g.us; m.them = g.them; }
      continue;
    }
    out.push({ id: rowId(g), auto: true, date: g.date, time: g.time, opp: g.opp, site: g.site, us: g.us, them: g.them, exh: false, src: g.src, ...(g.conf != null ? { lg: g.conf } : {}) });
  }
  return out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

/** Stable compare so we only write docs that actually changed. */
export function sameJson(a, b) {
  const s = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
  return s(a) === s(b);
}
