// Times compare in one representation: "7:00 PM" and "19:00" are the same time.
export function comparable(key, value) {
  if (!["time", "start", "end"].includes(key) || typeof value !== "string") return value;
  const time = value.trim();
  if (/^(tba|tbd)$/i.test(time)) return "TBA";
  const match = time.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?\s*m?\.?$/i) ||
    time.match(/^(\d{1,2})[:.](\d{2})$/);
  if (!match) return time;
  let hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  if (minute > 59 || (match[3] ? hour < 1 || hour > 12 : hour > 23)) return time;
  if (match[3]) hour = hour % 12 + (/p/i.test(match[3]) ? 12 : 0);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const LEVELS = ["V", "JV", "C"];
const MATCH_FIELDS = ["date", "time", "opponent"];

// Case, spacing, punctuation and accents never tell two opponents apart, and
// neither do the words Arbiter adds around a school's name: a leading "The",
// a trailing "School", "Academy", "High School" or "HS", a " - Bothell" or
// " - C-Team" suffix, or "Preparatory" for "Prep". Known short names and the
// aliases coaches confirmed in review (opps data.arbiterNames, see
// setOpponentAliases) map Arbiter's name onto the schedule's name.
// Short forms Arbiter or our schedule use for the same school (keys and values are normalized).
const BUILT_IN_ALIASES = new Map([["universityprep", "uprep"], ["cedarparkchristianlynnwood", "cpclynnwood"],
  ["eprep", "eastsideprep"], ["ejefferson", "eastjefferson"], ["heritage", "heritagechristian"]]);
let confirmedAliases = new Map();
const flat = text => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
function baseName(name) {
  let s = String(name ?? "").normalize("NFKD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim();
  s = s.replace(/\s+[-\u2013\u2014]\s+\S.*$/, "");
  s = s.replace(/^the\s+/i, "").replace(/\bpreparatory\b/gi, "Prep");
  for (;;) {
    const t = s.replace(/[\s.,-]*\b(?:high[\s-]*school|school|academy|hs)[\s.,]*$/i, "");
    if (t === s || !t.trim()) break;
    s = t;
  }
  const key = flat(s) || flat(String(name ?? ""));
  return BUILT_IN_ALIASES.get(key) ?? key;
}
export function normalizeOpponent(name) {
  const key = baseName(name);
  return confirmedAliases.get(key) ?? key;
}
// aliases: [[arbiterName, scheduleName], ...] from the opponents' arbiterNames.
export function setOpponentAliases(aliases) {
  confirmedAliases = new Map();
  for (const [from, to] of aliases ?? []) {
    const a = baseName(from), b = baseName(to);
    if (a && b && a !== b) confirmedAliases.set(a, b);
  }
}

const isLevel = level => LEVELS.includes(level);
const isId = value => typeof value === "string" && value.trim() !== "";
const keyOf = (...parts) => JSON.stringify(parts);

function requireMatchFields(object, label) {
  for (const field of MATCH_FIELDS) {
    if (!object || typeof object[field] !== "string") throw new TypeError(`${label} needs ${field}`);
  }
}

// Fields the schedule left empty (an event with no end time): filled from Arbiter
// when the link is made, never a reason for review.
const FILLABLE = ["end"];
function changesOutsideMatch(local, fields) {
  const changes = {};
  for (const [key, value] of Object.entries(fields)) {
    if (MATCH_FIELDS.includes(key)) continue;
    if (!Object.hasOwn(local, key)) throw new Error(`Missing local field: ${key}`);
    if (!Object.is(comparable(key, local[key]), comparable(key, value))) changes[key] = value;
  }
  return changes;
}

function reviewReason({ exact, claims }) {
  if (exact.length === 0) return "no-exact-match";
  if (claims.get(keyOf(exact[0].collection, exact[0].id)) > 1) return "shared-local-match";
  return null;
}

const byDocumentKey = (a, b) => {
  const left = keyOf(a.collection, a.id), right = keyOf(b.collection, b.id);
  return left < right ? -1 : left > right ? 1 : 0;
};

// Links only exact date, time and normalized-opponent matches to unlinked local
// documents. Several identical copies link to the lowest-keyed one; planRun flags
// the rest as duplicates. Everything else is a review item: nothing is deleted or added.
export function planFirstRun({ events, localDocuments, completedLevels }) {
  if (!Array.isArray(events) || !Array.isArray(localDocuments) || !Array.isArray(completedLevels)) {
    throw new TypeError("Events, local documents and completed levels must be arrays");
  }
  if (completedLevels.some(level => !isLevel(level)) || new Set(completedLevels).size !== completedLevels.length) {
    throw new Error("Invalid completed levels");
  }
  const completed = new Set(completedLevels);
  const sourceKeys = new Set();
  for (const event of events) {
    if (!isLevel(event?.level) || !isId(event.uid)) throw new Error("Each event needs a valid level and UID");
    if (!completed.has(event.level)) throw new Error("Event belongs to an incomplete feed");
    const key = keyOf(event.level, event.uid);
    if (sourceKeys.has(key)) throw new Error("Duplicate source event");
    sourceKeys.add(key);
    requireMatchFields(event.fields, "Event");
  }
  const documentKeys = new Set();
  for (const doc of localDocuments) {
    const collectionMatchesLevel = (doc?.level === "V") === (doc?.collection === "games");
    if (!isLevel(doc?.level) || !["games", "events"].includes(doc.collection) ||
        !collectionMatchesLevel || !isId(doc.id)) {
      throw new Error("Invalid local document");
    }
    const key = keyOf(doc.collection, doc.id);
    if (documentKeys.has(key)) throw new Error("Duplicate local document");
    documentKeys.add(key);
    requireMatchFields(doc, "Local document");
  }

  const plans = events.map(event => {
    const sameDay = localDocuments.filter(doc => doc.level === event.level && doc.date === event.fields.date);
    const time = comparable("time", event.fields.time);
    const opponent = normalizeOpponent(event.fields.opponent);
    // An event with no opponent yet never matches: it stays in review.
    const sameOpponent = sameDay.filter(doc => opponent !== "" && normalizeOpponent(doc.opponent) === opponent);
    let exact = sameOpponent.filter(doc => comparable("time", doc.time) === time).sort(byDocumentKey);
    // The schedule has the game but no tip-off yet (TBA or blank): the one same-day
    // game against this opponent is the match, and Arbiter's time fills it in.
    let timeFill = false;
    if (exact.length === 0 && sameOpponent.length === 1 && /^(TBA|)$/.test(String(comparable("time", sameOpponent[0].time) ?? "").trim())) {
      exact = sameOpponent;
      timeFill = true;
    }
    return { event, sameDay, exact, timeFill };
  });

  const claims = new Map();
  for (const { exact } of plans) {
    if (exact.length === 1) {
      const key = keyOf(exact[0].collection, exact[0].id);
      claims.set(key, (claims.get(key) ?? 0) + 1);
    }
  }

  const links = [], review = [];
  for (const { event, sameDay, exact, timeFill } of plans) {
    const reason = reviewReason({ exact, claims });
    if (reason) {
      const candidates = sameDay.map(doc => ({ collection: doc.collection, id: doc.id }));
      review.push({ level: event.level, uid: event.uid, reason, candidates });
      continue;
    }
    const doc = exact[0];
    const changes = changesOutsideMatch(doc, event.fields);
    const fills = Object.keys(changes).filter(key => FILLABLE.includes(key) && String(doc[key] ?? "").trim() === "");
    // Varsity games keep tip-off in "time", JV/C events in "start".
    if (timeFill) { const key = doc.collection === "games" ? "time" : "start"; changes[key] = event.fields.time; fills.push(key); }
    links.push({
      level: event.level, uid: event.uid, collection: doc.collection, id: doc.id,
      sourceSnapshot: { ...event.fields }, changes, fills,
    });
  }
  return { links, review };
}
