import { comparable, normalizeOpponent, planFirstRun, setOpponentAliases } from "./match.mjs";
import { feedSnapshot, matchFields } from "./mapping.mjs";

const keyOf = (...parts) => JSON.stringify(parts);
const exactName = name => String(name).replace(/\s+/g, " ").trim().toLowerCase();
const sameSnapshot = (a, b) => {
  const keys = Object.keys(a);
  return !!b && keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
};

// Plans every write for one run without touching the database. The merge itself
// happens in the database (arbiter_apply_source); this only decides which links
// need it. Feed events from failed levels must be excluded by the caller.
//   links      every link row. `gone` marks a link with no document. A game a coach
//              deleted is not brought back and not reported. A game a coach dropped
//              from review (id "ignored-…") comes back for review, never as an add,
//              once Arbiter changes it. `local` is null when the document's managed
//              fields are unusable.
//   occupied   every local document's level and date, so an add never lands on an
//              occupied day.
//   firstRun   true until one run has finished ok. Nothing is added on the first run.
//   held       level and UID of items already in review. They stay there until a
//              coach makes the schedule match; only items new to the feed are added.
//   today      Los Angeles date. Past games missing from the feed are not reported.
//   unreadable feed events the parser could not read ({ level, uid }). They go to
//              review. One that is linked is still in the feed, so it is never
//              reported missing, and its game is left as it is.
export function planRun({
  feedEvents, links, localDocuments, occupied, opponents, completedLevels,
  firstRun, held, today, unreadable = [], aliases = [],
}) {
  // aliases: [[arbiterName, scheduleName]] coaches confirmed in review; every name comparison below uses them.
  setOpponentAliases(aliases);
  const completed = new Set(completedLevels);
  const feedByKey = new Map();
  for (const event of feedEvents) {
    if (completed.has(event.level)) feedByKey.set(keyOf(event.level, event.uid), event);
  }

  const unreadableKeys = new Set(unreadable.filter(item => completed.has(item.level))
    .map(item => keyOf(item.level, item.uid)));
  const settledUnreadable = new Set();

  const linkedSources = new Set();
  const linkedDocuments = new Set();
  const goneSources = new Set();
  const changedDrops = new Set();
  const updates = [], missing = [], review = [];
  for (const link of links) {
    const sourceKey = keyOf(link.level, link.uid);
    if (link.gone) {
      // A game a coach deleted or dropped stays settled while Arbiter's entry is unreadable.
      settledUnreadable.add(sourceKey);
      const event = feedByKey.get(sourceKey);
      if (String(link.id).startsWith("ignored-") && event &&
          !sameSnapshot(feedSnapshot(event), link.sourceSnapshot)) changedDrops.add(sourceKey);
      else goneSources.add(sourceKey);
      continue;
    }
    linkedSources.add(sourceKey);
    linkedDocuments.add(keyOf(link.collection, link.id));
    if (!link.local) {
      review.push({ level: link.level, uid: link.uid, reason: "linked-document-invalid" });
      continue;
    }
    if (!completed.has(link.level) || unreadableKeys.has(sourceKey)) continue;
    const event = feedByKey.get(sourceKey);
    if (!event) {
      if (link.local.date >= (today ?? "")) {
        missing.push({
          level: link.level, uid: link.uid, collection: link.collection, id: link.id,
          reason: "missing-from-feed",
        });
      }
      continue;
    }
    const sourceSnapshot = feedSnapshot(event);
    if (!sameSnapshot(sourceSnapshot, link.sourceSnapshot)) {
      updates.push({ level: link.level, uid: link.uid, revision: link.revision, sourceSnapshot });
    }
  }

  for (const key of unreadableKeys) {
    if (settledUnreadable.has(key)) continue;
    const [level, uid] = JSON.parse(key);
    review.push({ level, uid, reason: "unreadable" });
  }

  const unlinked = [...feedByKey.values()].filter(event => !linkedSources.has(keyOf(event.level, event.uid)));
  const matched = planFirstRun({
    events: unlinked.map(event => ({
      level: event.level, uid: event.uid,
      fields: matchFields(event.level, feedSnapshot(event), event.opponent),
    })),
    localDocuments: localDocuments.filter(doc => !linkedDocuments.has(keyOf(doc.collection, doc.id))),
    completedLevels,
  });

  const creates = [];
  const adds = [];
  for (const link of matched.links) {
    const extra = Object.keys(link.changes).filter(key => key !== "cancelled" && !(link.fills ?? []).includes(key));
    if (extra.length) {
      review.push({ level: link.level, uid: link.uid, reason: "field-differs" });
      continue;
    }
    creates.push({
      level: link.level, uid: link.uid, collection: link.collection, id: link.id,
      sourceSnapshot: feedSnapshot(feedByKey.get(keyOf(link.level, link.uid))),
      changes: link.changes,
    });
  }
  const occupiedDays = new Set(occupied.map(day => keyOf(day.level, day.date)));
  const heldKeys = new Set((held ?? []).map(item => keyOf(item.level, item.uid)));
  for (const item of matched.review) {
    const key = keyOf(item.level, item.uid);
    if (goneSources.has(key)) continue;
    const event = feedByKey.get(key);
    const opponent = !firstRun && !heldKeys.has(key) && !changedDrops.has(key) && canAdd(item, event, occupiedDays) &&
      knownOpponent(item.level, event.opponent, opponents)
      ? addOpponent(item.level, event.opponent, opponents) : null;
    if (opponent !== null) {
      adds.push({
        level: item.level, uid: item.uid, opponent, site: event.site,
        title: item.level === "V" ? "" : `${event.site === "away" ? "@" : "vs"} ${opponent}`,
        sourceSnapshot: feedSnapshot(event),
      });
    } else {
      review.push({ level: item.level, uid: item.uid, reason: item.reason });
    }
  }

  const linkedNow = new Set([...linkedDocuments, ...creates.map(create => keyOf(create.collection, create.id))]);
  const gameKey = doc => keyOf(doc.level, doc.date, comparable("time", doc.time), normalizeOpponent(doc.opponent));
  const linkedKeys = new Set(localDocuments.filter(doc => linkedNow.has(keyOf(doc.collection, doc.id)))
    .map(gameKey));
  const duplicates = localDocuments
    .filter(doc => !linkedNow.has(keyOf(doc.collection, doc.id)) && linkedKeys.has(gameKey(doc)))
    .map(doc => ({ level: doc.level, collection: doc.collection, id: doc.id, reason: "duplicate-local" }));

  return { updates, creates, adds, missing, review, duplicates };
}

// A feed event is added when no local document of its level is on its day and it
// is not cancelled. Anything that might be the same game stays in review.
function canAdd(item, event, occupiedDays) {
  return item.reason === "no-exact-match" && item.candidates.length === 0 && !event.cancelled &&
    !occupiedDays.has(keyOf(item.level, event.date));
}

// A varsity game is added on its own only against an opponent the schedule already
// has (after normalization). A new name might be a new team or another spelling of
// an existing one, so a coach decides. JV and C games carry only a title.
export function knownOpponent(level, opponent, opponents) {
  if (level !== "V") return true;
  const name = normalizeOpponent(String(opponent ?? ""));
  return name !== "" && opponents.some(other => normalizeOpponent(other) === name);
}

// Returns the opponent name to add under, or null, meaning review, when the name
// is unusable. Varsity reuses the existing opponent whose name matches after
// normalization (case, spacing, punctuation): an exact name is preferred, then the
// first match in the opponents' order.
export function addOpponent(level, opponent, opponents) {
  const name = exactName(opponent);
  if (name.length < 1 || name.length > 60 || !/[a-z]/i.test(name)) return null;
  if (level !== "V") return String(opponent).replace(/\s+/g, " ").trim();
  const similar = opponents.filter(other => normalizeOpponent(other) === normalizeOpponent(opponent));
  const preferred = similar.filter(other => exactName(other) === name);
  return preferred[0] ?? similar[0] ?? opponent;
}
