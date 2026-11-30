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
// neither does a trailing "High School": Arbiter writes "Issaquah High School"
// where the schedule says "Issaquah".
export function normalizeOpponent(name) {
  const flat = text => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return flat(name.replace(/\bhigh\W*school\W*$/i, "")) || flat(name);
}

const isLevel = level => LEVELS.includes(level);
const isId = value => typeof value === "string" && value.trim() !== "";
const keyOf = (...parts) => JSON.stringify(parts);

function requireMatchFields(object, label) {
  for (const field of MATCH_FIELDS) {
    if (!object || typeof object[field] !== "string") throw new TypeError(`${label} needs ${field}`);
  }
}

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
    const exact = sameDay.filter(doc => opponent !== "" && comparable("time", doc.time) === time &&
      normalizeOpponent(doc.opponent) === opponent).sort(byDocumentKey);
    return { event, sameDay, exact };
  });

  const claims = new Map();
  for (const { exact } of plans) {
    if (exact.length === 1) {
      const key = keyOf(exact[0].collection, exact[0].id);
      claims.set(key, (claims.get(key) ?? 0) + 1);
    }
  }

  const links = [], review = [];
  for (const { event, sameDay, exact } of plans) {
    const reason = reviewReason({ exact, claims });
    if (reason) {
      const candidates = sameDay.map(doc => ({ collection: doc.collection, id: doc.id }));
      review.push({ level: event.level, uid: event.uid, reason, candidates });
      continue;
    }
    const doc = exact[0];
    links.push({
      level: event.level, uid: event.uid, collection: doc.collection, id: doc.id,
      sourceSnapshot: { ...event.fields }, changes: changesOutsideMatch(doc, event.fields),
    });
  }
  return { links, review };
}
