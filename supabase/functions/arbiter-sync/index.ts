import { createClient } from "npm:@supabase/supabase-js@2";
import { parseArbiterFeed } from "./lib/parser.mjs";
import { isDeleted, localCandidate, managedFields, opponentFromTitle } from "./lib/mapping.mjs";
import { addOpponent, knownOpponent, planRun } from "./lib/plan.mjs";

const LEVELS = ["V", "JV", "C"];
const PAGE = 1000;
const FEED_TIMEOUT_MS = 20_000;
const FEED_MAX_BYTES = 2_000_000;
const STALE_RUN_MS = 15 * 60 * 1000;
const LIST_LIMIT = 200;

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
// The scheduler's own shared secret (function secret ARBITER_SYNC_TOKEN, the same
// value as the Vault secret arbiter_worker_token). The service role key is never
// accepted as a caller credential, so it does not have to be stored for the cron job.
const WORKER_TOKEN = Deno.env.get("ARBITER_SYNC_TOKEN") ?? "";
const WORKER_TOKEN_MIN = 32;
const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

class CodedError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const codeOf = (err: unknown) => (err instanceof CodedError ? err.code : "internal_error");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function authorized(req: Request) {
  if (WORKER_TOKEN.length < WORKER_TOKEN_MIN) return false;
  const encoder = new TextEncoder();
  const expected = encoder.encode(`Bearer ${WORKER_TOKEN}`);
  const given = encoder.encode(req.headers.get("authorization") ?? "");
  if (given.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected[i] ^ given[i];
  return difference === 0;
}

async function selectAll(make: () => any): Promise<any[]> {
  const rows: any[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await make().range(from, from + PAGE - 1);
    if (error) throw new CodedError("read_failed");
    rows.push(...data);
    if (data.length < PAGE) return rows;
  }
}

async function fetchLevel(level: string) {
  const { data: url, error } = await supabase.rpc("arbiter_feed_url", { p_level: level });
  if (error || typeof url !== "string" || !url.startsWith("https://")) {
    return { ok: false as const, code: "feed_not_configured" };
  }
  let text: string;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
    if (!response.ok) return { ok: false as const, code: "feed_http_error" };
    text = await response.text();
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return { ok: false as const, code: timedOut ? "feed_timeout" : "feed_unreachable" };
  }
  if (new TextEncoder().encode(text).length > FEED_MAX_BYTES) return { ok: false as const, code: "feed_too_large" };
  let parsed;
  try {
    parsed = parseArbiterFeed(text, level);
  } catch {
    return { ok: false as const, code: "feed_invalid" };
  }
  // One event the sync cannot use goes to review on its own; the rest of the level
  // still syncs. A game that runs past midnight is one of those.
  const events = parsed.events.filter((e: any) => e.endDate === e.date);
  const unreadable = [
    ...parsed.unreadable,
    ...parsed.events.filter((e: any) => e.endDate !== e.date)
      .map((e: any) => ({ uid: e.uid, level, title: e.title, date: e.date, time: e.time, reason: "multi-day" })),
  ];
  if (events.length + unreadable.length === 0) return { ok: false as const, code: "feed_empty" };
  return { ok: true as const, events, unreadable, skipped: parsed.skipped.length };
}

const RPC_CODES: [string, string][] = [
  ["Arbiter sync is disabled", "sync_disabled"],
  ["Stale Arbiter association revision", "stale_revision"],
  ["Document does not match", "document_mismatch"],
  ["Linked document missing", "linked_document_invalid"],
  ["Local schedule item already occupies", "occupied_day"],
  ["Invalid Arbiter", "invalid_projection"],
];

function rpcCode(error: { message?: string }) {
  const message = error.message ?? "";
  return RPC_CODES.find(([text]) => message.includes(text))?.[1] ?? "rpc_error";
}

type Tally = Record<string, number>;
const tally = (counts: Tally, code: string) => {
  counts[code] = (counts[code] ?? 0) + 1;
};

async function syncFeeds(state: any, flags: { review: unknown[]; duplicates: unknown[] }): Promise<string | null> {
  const feedEvents: any[] = [];
  const unreadable: any[] = [];
  const completedLevels: string[] = [];
  let firstFailure: string | null = null;
  for (const level of LEVELS) {
    const result = await fetchLevel(level);
    if (result.ok) {
      completedLevels.push(level);
      feedEvents.push(...result.events);
      unreadable.push(...result.unreadable);
      state.counts.skipped += result.skipped;
      state.levels[level] = "ok";
    } else {
      state.levels[level] = result.code;
      firstFailure ??= result.code;
    }
  }
  if (completedLevels.length === 0) return firstFailure;

  const docs = await selectAll(() =>
    supabase.from("docs").select("coll,id,data").in("coll", ["games", "events", "opps"]).order("coll").order("id"));
  const linkRows = await selectAll(() =>
    supabase.from("arbiter_sync_links")
      .select("source_level,source_uid,doc_coll,doc_id,source_snapshot,revision")
      .order("source_level").order("source_uid"));

  const opponents = new Map<string, string>();
  const docByKey = new Map<string, any>();
  // Arbiter spellings coaches confirmed in review, kept on the opponent (data.arbiterNames).
  const aliases: [string, string][] = [];
  for (const doc of docs) {
    docByKey.set(JSON.stringify([doc.coll, doc.id]), doc);
    if (doc.coll === "opps" && typeof doc.data?.name === "string") {
      opponents.set(doc.id, doc.data.name);
      if (Array.isArray(doc.data.arbiterNames)) {
        for (const name of doc.data.arbiterNames) if (typeof name === "string") aliases.push([name, doc.data.name]);
      }
    }
  }
  const localDocuments = docs.flatMap(doc => {
    if (doc.coll === "games") {
      const name = opponents.get(String(doc.data?.opp ?? "")) ?? "";
      const candidate = localCandidate("games", doc.id, doc.data, name);
      return candidate ? [candidate] : [];
    }
    if (doc.coll === "events") {
      const candidate = localCandidate("events", doc.id, doc.data, opponentFromTitle(doc.data?.title));
      return candidate ? [candidate] : [];
    }
    return [];
  });
  const links = linkRows.map(row => {
    const doc = docByKey.get(JSON.stringify([row.doc_coll, row.doc_id]));
    return {
      level: row.source_level, uid: row.source_uid, collection: row.doc_coll, id: row.doc_id,
      revision: Number(row.revision), sourceSnapshot: row.source_snapshot,
      gone: !doc || !doc.data || typeof doc.data !== "object" || isDeleted(doc.data),
      local: doc ? managedFields(row.doc_coll, doc.data) : null,
    };
  });

  // Nothing is added until one run has finished ok, and an item already in
  // review stays there: only items new to the feed are added.
  const { count: okRuns, error: runsError } = await supabase.from("arbiter_sync_runs")
    .select("id", { count: "exact", head: true }).eq("outcome", "ok");
  if (runsError) throw new CodedError("read_failed");
  const held = await selectAll(() =>
    supabase.from("arbiter_sync_flags").select("level:source_level,uid:source_uid").eq("kind", "review").order("id"));
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());

  const occupied = docs.flatMap(doc => {
    const date = String(doc.data?.date ?? "");
    if (doc.coll === "games") return [{ level: "V", date }];
    if (doc.coll === "events") {
      const teams = Array.isArray(doc.data?.teams) ? doc.data.teams : ["V", "JV", "C"];
      return teams.map((level: string) => ({ level, date }));
    }
    return [];
  });

  let plan;
  try {
    plan = planRun({
      feedEvents, links, localDocuments, occupied, opponents: [...opponents.values()], completedLevels,
      firstRun: !okRuns, held, today, aliases, unreadable,
    });
  } catch {
    throw new CodedError("plan_invalid");
  }
  state.counts.missing = plan.missing.length;
  state.counts.review = plan.review.length;
  state.counts.duplicates = plan.duplicates.length;
  state.counts.unreadable = unreadable.length;
  state.review = plan.review.slice(0, LIST_LIMIT);
  state.missing = plan.missing.slice(0, LIST_LIMIT).map(({ level, uid, reason }) => ({ level, uid, reason }));
  state.duplicates = plan.duplicates.slice(0, LIST_LIMIT);

  // Coaches see review items and games Arbiter no longer lists in one list. The
  // detail carries what a coach needs to settle the item: the name the game
  // would be added under (null when Arbiter has no usable opponent), and the
  // linked document when there is one.
  const feedIndex = new Map(feedEvents.map(e => [JSON.stringify([e.level, e.uid]), e]));
  const linkIndex = new Map(links.map(l => [JSON.stringify([l.level, l.uid]), l]));
  const unreadableIndex = new Map(unreadable.map(e => [JSON.stringify([e.level, e.uid]), e]));
  const opponentNames = [...opponents.values()];
  flags.review = [
    ...plan.review.map(({ level, uid, reason }) => {
      const event = feedIndex.get(JSON.stringify([level, uid]));
      const link = linkIndex.get(JSON.stringify([level, uid]));
      const odd = reason === "unreadable" ? unreadableIndex.get(JSON.stringify([level, uid])) : null;
      const detail = {
        ...(event ? {
          date: event.date, time: event.time, endTime: event.endTime, title: event.title,
          opponent: addOpponent(level, event.opponent, opponentNames), site: event.site, cancelled: event.cancelled,
          // Arbiter's own spelling: saved on the opponent as an alias when a coach links or adds this game.
          feedOpponent: event.opponent,
          // A varsity opponent the schedule does not have: the coach picks an existing one or adds it as new.
          ...(knownOpponent(level, event.opponent, opponentNames) ? {} : { newOpponent: true }),
        } : {}),
        ...(odd ? { title: odd.title, ...(odd.date ? { date: odd.date, time: odd.time } : {}) } : {}),
        ...(link && !link.gone ? { coll: link.collection, id: link.id } : {}),
      };
      return { level, uid, reason, detail };
    }),
    ...plan.missing.map(({ level, uid, reason, collection, id }) => {
      const data = docByKey.get(JSON.stringify([collection, id]))?.data ?? {};
      const title = collection === "games"
        ? `${data.site === "away" || (!data.site && !data.home) ? "@" : "vs"} ${opponents.get(String(data.opp ?? "")) ?? ""}`.trim()
        : String(data.title ?? "");
      return { level, uid, reason, detail: { date: data.date, time: data.time ?? data.start, title, coll: collection, id } };
    }),
  ];
  flags.duplicates = plan.duplicates;

  for (const update of plan.updates) {
    const { data, error } = await supabase.rpc("arbiter_apply_source", {
      p_level: update.level, p_uid: update.uid, p_revision: update.revision, p_snapshot: update.sourceSnapshot,
    });
    if (error) {
      const code = rpcCode(error);
      if (code === "sync_disabled") return code;
      tally(state.errors, code);
      continue;
    }
    if (data?.changed) state.counts.updated += 1;
    if (Object.keys(data?.conflicts ?? {}).length > 0) state.counts.conflicted += 1;
  }

  for (const create of plan.creates) {
    const { error } = await supabase.rpc("arbiter_create_link", {
      p_level: create.level, p_uid: create.uid, p_doc_coll: create.collection, p_doc_id: create.id,
      p_snapshot: create.sourceSnapshot, p_changes: create.changes,
    });
    if (error) {
      const code = rpcCode(error);
      if (code === "sync_disabled") return code;
      tally(state.errors, code);
      continue;
    }
    state.counts.created += 1;
  }

  for (const add of plan.adds) {
    const { error } = await supabase.rpc("arbiter_add_source", {
      p_level: add.level, p_uid: add.uid, p_title: add.title, p_opponent: add.opponent, p_site: add.site,
      p_snapshot: add.sourceSnapshot,
    });
    if (error) {
      const code = rpcCode(error);
      if (code === "sync_disabled") return code;
      tally(state.errors, code);
      continue;
    }
    state.counts.created += 1;
  }

  return firstFailure ?? (Object.keys(state.errors).some(code => code !== "stale_revision") ? "apply_failed" : null);
}

// Tells open coach pages to reload the sync status. A held conflict or a flag
// change writes no schedule document, so nothing else would reach them. Best
// effort: a page that misses it catches up on its next reload.
async function announceRun() {
  try {
    await fetch(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { apikey: SERVICE_KEY, authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ topic: "docs-live", event: "arbiter-sync", payload: {} }] }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // ignored
  }
}

async function runSync() {
  const { data: settings, error: settingsError } = await supabase
    .from("arbiter_sync_settings").select("enabled").maybeSingle();
  if (settingsError) throw new CodedError("settings_unreadable");
  if (!settings?.enabled) return { status: "disabled" };

  const abandoned = await supabase.from("arbiter_sync_runs")
    .update({ outcome: "failed", error_code: "abandoned", finished_at: new Date().toISOString() })
    .eq("outcome", "running").lt("started_at", new Date(Date.now() - STALE_RUN_MS).toISOString());
  if (abandoned.error) throw new CodedError("runs_unavailable");

  const { data: active, error: activeError } = await supabase
    .from("arbiter_sync_runs").select("id").eq("outcome", "running").limit(1);
  if (activeError) throw new CodedError("runs_unavailable");
  if (active.length > 0) return { status: "busy" };

  const { data: run, error: runError } = await supabase
    .from("arbiter_sync_runs").insert({ outcome: "running" }).select("id").single();
  // Another worker recorded its running row between the check above and this insert.
  if (runError?.code === "23505") return { status: "busy" };
  if (runError || !run) throw new CodedError("runs_unavailable");

  const state = {
    levels: {} as Record<string, string>,
    counts: { updated: 0, conflicted: 0, created: 0, missing: 0, review: 0, duplicates: 0, unreadable: 0, skipped: 0 },
    errors: {} as Tally,
    review: [] as unknown[],
    missing: [] as unknown[],
    duplicates: [] as unknown[],
  };
  const flags = { review: [] as unknown[], duplicates: [] as unknown[] };
  let errorCode: string | null;
  try {
    errorCode = await syncFeeds(state, flags);
  } catch (err) {
    errorCode = codeOf(err);
  }
  if (errorCode === null) {
    const { error } = await supabase.rpc("arbiter_publish_flags", {
      p_run_id: run.id, p_review: flags.review, p_duplicates: flags.duplicates,
    });
    if (error) errorCode = "flags_unavailable";
  }
  const finished = await supabase.from("arbiter_sync_runs").update({
    outcome: errorCode ? "failed" : "ok",
    error_code: errorCode,
    finished_at: new Date().toISOString(),
    summary: state,
  }).eq("id", run.id);
  if (finished.error) throw new CodedError("runs_unavailable");
  await announceRun();
  return { status: errorCode ? "failed" : "ok", runId: run.id, errorCode };
}

Deno.serve(async req => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!authorized(req)) return json({ error: "unauthorized" }, 401);
  try {
    return json(await runSync());
  } catch (err) {
    console.error("arbiter-sync run failed:", codeOf(err));
    return json({ error: codeOf(err) }, 500);
  }
});
