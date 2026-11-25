const US = /^(cpc|cedar park( christian)?|eagles)$/i;

// Mirrors lvGameInfo in the app: "vs Blaine", "@ Blaine", "CPC @ Blaine" and
// "Blaine @ CPC" all name Blaine, with or without a level prefix.
export function opponentFromTitle(title) {
  const text = String(title ?? "").replace(/^(JV|C-?Team|C)\b\s*:?\s*/i, "").trim();
  const leading = text.match(/^(?:@\s*|(?:vs\.?|at)\s+)(.+)$/i);
  if (leading) return leading[1].trim();
  const at = text.match(/^(.+?)\s+@\s+(.+)$/);
  if (!at) return "";
  const left = at[1].trim();
  const right = at[2].trim();
  if (US.test(right)) return left;
  if (US.test(left)) return right;
  return "";
}

export function eventLevel(teams) {
  if (!Array.isArray(teams)) return null;
  const levels = ["V", "JV", "C"].filter(level => teams.includes(level));
  return levels.length === 1 && levels[0] !== "V" ? levels[0] : null;
}

export const isDeleted = data => "deleted" in data && data.deleted !== false && data.deleted !== null;

export function feedSnapshot(event) {
  if (event.level === "V") return { date: event.date, time: event.time, cancelled: event.cancelled };
  return { date: event.date, start: event.time, end: event.endTime, cancelled: event.cancelled };
}

export function matchFields(level, snapshot, opponent) {
  if (level === "V") return { date: snapshot.date, time: snapshot.time, opponent, cancelled: snapshot.cancelled };
  return { date: snapshot.date, time: snapshot.start, end: snapshot.end, opponent, cancelled: snapshot.cancelled };
}

// Mirrors arbiter_managed_value in the database: a missing cancelled flag is false,
// any other missing or non-string field makes the document unusable for sync.
export function managedFields(collection, data) {
  if (!data || typeof data !== "object" || isDeleted(data)) return null;
  const names = collection === "games" ? ["date", "time"] : ["date", "start", "end"];
  const snapshot = {};
  for (const name of names) {
    if (typeof data[name] !== "string") return null;
    snapshot[name] = data[name];
  }
  const cancelled = data.cancelled ?? false;
  if (typeof cancelled !== "boolean") return null;
  snapshot.cancelled = cancelled;
  return snapshot;
}

// Only documents a first-run match may link: visible games for varsity, and
// JV/C game events visible to all with exactly one level. Anything else is ignored.
export function localCandidate(collection, id, data, opponentName) {
  if (!data || typeof data !== "object" || isDeleted(data)) return null;
  let level;
  if (collection === "games") {
    level = "V";
  } else if (collection === "events") {
    if (data.kind !== "game" || data.who !== "all") return null;
    level = eventLevel(data.teams);
    if (!level) return null;
  } else {
    return null;
  }
  const snapshot = managedFields(collection, data);
  if (!snapshot) return null;
  return { collection, id, level, ...matchFields(level, snapshot, opponentName ?? "") };
}

export function assertSingleDayEvents(events) {
  for (const event of events) {
    if (event.endDate !== event.date) throw new Error("Multi-day event in feed");
  }
}
