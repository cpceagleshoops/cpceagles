// League + opponent tracker. Runs on a schedule (see scheduling/league_sync_schedule.sql).
//  1. League standings from the Emerald Sound site's standings feed -> `stand` docs.
//  2. Every opponent on our varsity schedule (and every league team): their own season
//     schedule and scores from MaxPreps -> `sched` on the `opps` doc.
// Coach-typed schedule rows (manual:true) are never overwritten; we only fill a missing score.
// Writes go through public.league_sync_write, which only updates a doc if nobody changed it
// since we read it, so a coach's edit is never lost.
import { createClient } from "npm:@supabase/supabase-js@2";
import { findUrl, matchOpp, mergeSched, norm, parseMaxpreps, parseStandings, sameJson, teamDirectory } from "./lib/parse.mjs";

const STANDINGS_URL = "https://www.wpanetwork.com/widgets/widget-standings-seasonal.php?league_id=10";
const OUR_MAXPREPS = "https://www.maxpreps.com/wa/bothell/cedar-park-christian-eagles/basketball/";
const OUR_NAMES = ["cedar park christian", "cedar park christian bothell"];
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 3_000_000;
const PARALLEL = 4;

const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const TOKEN = Deno.env.get("ARBITER_SYNC_TOKEN") ?? "";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function authorized(req: Request) {
  if (TOKEN.length < 32) return false;
  const e = new TextEncoder();
  const want = e.encode(`Bearer ${TOKEN}`), got = e.encode(req.headers.get("authorization") ?? "");
  if (want.length !== got.length) return false;
  let d = 0;
  for (let i = 0; i < want.length; i++) d |= want[i] ^ got[i];
  return d === 0;
}

async function get(url: string) {
  const r = await fetch(url, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      accept: "text/html,application/xhtml+xml,*/*",
      "accept-language": "en-US,en;q=0.9",
    },
  });
  if (!r.ok) throw new Error(`http_${r.status}`);
  const t = await r.text();
  if (t.length > MAX_BYTES) throw new Error("too_large");
  return t;
}

async function pool<T, R>(items: T[], fn: (x: T) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

const schedUrl = (teamUrl: string) => teamUrl.replace(/\/+$/, "") + "/schedule/";

async function run(dry: boolean) {
  const { data: rows, error } = await supabase.from("docs").select("coll,id,data,updated_at").in("coll", ["opps", "stand", "games", "meta"]);
  if (error) throw new Error("read_failed");
  const of = (c: string) => rows!.filter((r) => r.coll === c);
  const opps = of("opps");
  const stand = new Map(of("stand").map((r) => [r.id, r]));
  const writes: { coll: string; id: string; data: unknown; expected: string | null }[] = [];
  const report: Record<string, unknown> = { at: new Date().toISOString(), errors: [] as string[] };
  const errors = report.errors as string[];

  // 1. Standings
  try {
    const table = parseStandings(await get(STANDINGS_URL));
    const unmatched: string[] = [];
    let changed = 0;
    for (const t of table) {
      if (OUR_NAMES.includes(norm(t.name))) { report.ourLeague = { lw: t.lw, ll: t.ll, w: t.w, l: t.l }; continue; }
      const o = matchOpp(opps, t.name);
      if (!o) { unmatched.push(t.name); continue; }
      const cur = stand.get(o.id);
      const next = { ...(cur?.data ?? {}), div: t.div, lw: t.lw, ll: t.ll, w: t.w, l: t.l };
      if (!cur || !sameJson(cur.data, next)) { writes.push({ coll: "stand", id: o.id, data: next, expected: cur?.updated_at ?? null }); changed++; }
    }
    report.standings = { teams: table.length, changed, unmatched };
  } catch (e) {
    errors.push("standings: " + (e as Error).message);
  }

  // 2. Opponents: everyone on our varsity schedule plus every league team.
  // Varsity games only live in `games`; skip jamboree/scrimmage-only opponents.
  const games = of("games").filter((g) => g.data.type !== "exh" && g.data.cancelled !== true);
  const wanted = new Set([...games.map((g) => g.data.opp), ...opps.filter((o) => o.data.league).map((o) => o.id)]);
  const targets = opps.filter((o) => wanted.has(o.id) && o.data.status !== "archived");

  // Directory of MaxPreps team pages, built from our own page and every page we know.
  const known = targets.map((o) => o.data.mp).filter(Boolean) as string[];
  const pages = new Map<string, ReturnType<typeof parseMaxpreps> | null>();
  const load = async (u: string) => {
    if (pages.has(u)) return pages.get(u);
    try { pages.set(u, parseMaxpreps(await get(schedUrl(u)))); } catch (e) { pages.set(u, null); errors.push(`maxpreps ${u}: ${(e as Error).message}`); }
    return pages.get(u);
  };
  await pool([OUR_MAXPREPS, ...known], load);
  // Teams still without a page: look them up in what we've loaded, then load those.
  let dir = teamDirectory([...pages.values()].filter(Boolean) as any);
  const found = new Map<string, string>();
  for (const o of targets) {
    if (o.data.mp) continue;
    const u = findUrl(dir, o.data.name, [o.data.lname, ...(o.data.aliases || [])].filter(Boolean));
    if (u) found.set(o.id, u);
  }
  await pool([...found.values()], load);

  let teams = 0, schedChanged = 0;
  const missing: string[] = [];
  for (const o of targets) {
    const url = o.data.mp || found.get(o.id);
    const page = url ? pages.get(url) : null;
    if (!page) { missing.push(o.data.name); continue; }
    if (!page.games.length) continue; // never wipe a schedule because a page came back empty
    teams++;
    const next = { ...o.data, mp: url, sched: mergeSched(o.data.sched, page.games) };
    if (!sameJson(o.data, next)) { writes.push({ coll: "opps", id: o.id, data: next, expected: o.updated_at }); schedChanged++; }
  }
  report.opponents = { tracked: teams, changed: schedChanged, missing };

  const meta = rows!.find((r) => r.coll === "meta" && r.id === "league-sync");
  report.ok = errors.length === 0;
  writes.push({ coll: "meta", id: "league-sync", data: report, expected: meta?.updated_at ?? null });

  if (dry) return { dry: true, writes: writes.map((w) => `${w.coll}/${w.id}`), report };
  const { data: n, error: we } = await supabase.rpc("league_sync_write", { p_docs: writes });
  if (we) throw new Error("write_failed: " + we.message);
  return { written: n, report };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!authorized(req)) return json({ error: "unauthorized" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { /* empty body is fine */ }
  try {
    return json(await run(body?.dry === true));
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
