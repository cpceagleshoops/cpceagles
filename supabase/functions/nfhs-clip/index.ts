// Supabase Edge Function "nfhs-clip": turns NFHS clip ids into their public video files, for the Film reel.
// GET /functions/v1/nfhs-clip?ids=ucl...,ucl...  ->  { "ucl...": {src, thumb, dur, title} | {error} }
// No login (Verify JWT is OFF). Read-only: only asks NFHS's public clip API, only for well-formed clip ids.
// @ts-nocheck
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" };
const ID = /^ucl[a-z0-9]{6,40}$/i;
const OK_HOST = /^https:\/\/(?:[a-z0-9-]+\.)*nfhsnetwork\.com\//i;

async function one(id) {
  try {
    const r = await fetch("https://profile.nfhsnetwork.com/api/v1/clips/" + id, { headers: { accept: "application/json" } });
    if (!r.ok) return { error: "NFHS " + r.status };
    const j = await r.json();
    if (j.is_deleted) return { error: "deleted" };
    if (j.post_processing_status && j.post_processing_status !== "processing_completed") return { error: "processing" };
    const src = String(j.clip_location || "");
    if (!OK_HOST.test(src)) return { error: "no video" };
    let title = "";
    try {
      const p = await fetch("https://www.nfhsnetwork.com/clips/" + id);
      if (p.ok) { const m = /<meta[^>]+property="og:image:alt"[^>]+content="([^"]*)"/i.exec(await p.text()); if (m) title = m[1].replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').slice(0, 120); }
    } catch (_) { /* title is optional */ }
    const thumb = OK_HOST.test(String(j.thumbnail_url || "")) ? j.thumbnail_url : "";
    return { src, thumb, dur: Math.round((j.output_duration_ms || 0) / 100) / 10, title };
  } catch (e) { return { error: "unreachable" }; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const ids = [...new Set((new URL(req.url).searchParams.get("ids") || "").split(",").map((s) => s.trim()).filter((s) => ID.test(s)))].slice(0, 40);
  if (!ids.length) return new Response(JSON.stringify({ error: "no clip ids" }), { status: 400, headers: CORS });
  const out = {};
  await Promise.all(ids.map(async (id) => { out[id] = await one(id); }));
  const anyErr = Object.values(out).some((v) => v.error);
  return new Response(JSON.stringify(out), { headers: { ...CORS, "Cache-Control": anyErr ? "no-store" : "public, max-age=3600" } });
});
