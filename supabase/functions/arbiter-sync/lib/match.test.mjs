import test from "node:test";
import assert from "node:assert/strict";
import { comparable, normalizeOpponent, planFirstRun } from "./match.mjs";

const fields = (overrides = {}) => ({
  date: "2026-12-03", time: "19:00", opponent: "Mountain High", cancelled: false, ...overrides,
});
const doc = (overrides = {}) => ({
  collection: "games", id: "g1", level: "V", date: "2026-12-03", time: "7:00 PM",
  opponent: "Mountain High", cancelled: false, ...overrides,
});
const event = (uid, overrides = {}, level = "V") => ({ level, uid, fields: fields(overrides) });
const plan = (events, localDocuments, completedLevels = ["V", "JV", "C"]) =>
  planFirstRun({ events, localDocuments, completedLevels });

test("links an exact date, time and normalized-opponent match with the source snapshot", () => {
  assert.deepEqual(plan([event("u1")], [doc()]), {
    links: [{ level: "V", uid: "u1", collection: "games", id: "g1", sourceSnapshot: fields(), changes: {}, fills: [] }],
    review: [],
  });
});

test("normalizes opponent case, accents, punctuation and Arbiter's school words", () => {
  assert.equal(normalizeOpponent("École Saint-Jean"), normalizeOpponent("ecole saint jean"));
  assert.notEqual(normalizeOpponent("Northwest"), normalizeOpponent("Northshore"));
  assert.equal(normalizeOpponent("Issaquah High School"), normalizeOpponent("issaquah"));
  assert.equal(normalizeOpponent("La Conner High-School."), normalizeOpponent("La Conner"));
  assert.notEqual(normalizeOpponent("Issaquah Middle School"), normalizeOpponent("Issaquah"));
  assert.notEqual(normalizeOpponent("High School"), "");
  const result = plan([event("u1", { opponent: "Mountain Vista" })], [doc({ opponent: "Mountain View" })]);
  assert.deepEqual(result.links, []);
  assert.equal(result.review[0].reason, "no-exact-match");
});

test("real-feed names: The, School, Academy, HS, dash suffixes, Preparatory and known short forms", () => {
  const same = [["The Northwest School", "Northwest"], ["Eastside Preparatory School", "Eastside Prep"], ["The Bear Creek School", "Bear Creek"],
    ["Overlake School", "Overlake"], ["Cascade Christian School", "Cascade Christian"], ["Granite Falls HS", "Granite Falls"],
    ["Heritage Christian Academy - Bothell", "Heritage Christian"], ["East Jefferson - C-Team", "East Jefferson"],
    ["University Prep", "UPrep"], ["Cedar Park Christian Lynnwood", "CPC Lynnwood"], ["Eastside Preparatory School", "E. Prep"],
    ["King's High School", "Kings"], ["Heritage Christian Academy - Bothell", "Heritage"]];
  for (const [a, b] of same) assert.equal(normalizeOpponent(a), normalizeOpponent(b), `${a} = ${b}`);
  assert.notEqual(normalizeOpponent("Bear Creek"), normalizeOpponent("Bear Valley"));
  assert.notEqual(normalizeOpponent("School"), "");
});

test("aliases confirmed by coaches map Arbiter's name onto ours", async () => {
  const { setOpponentAliases } = await import("./match.mjs");
  setOpponentAliases([["Shoreline Christian School", "SCS"]]);
  assert.equal(normalizeOpponent("Shoreline Christian School"), normalizeOpponent("SCS"));
  setOpponentAliases([]);
  assert.notEqual(normalizeOpponent("Shoreline Christian School"), normalizeOpponent("SCS"));
});

test("a TBA or blank tip-off on the one same-day game is filled from Arbiter, not reviewed", () => {
  const tba = plan([event("u1")], [doc({ time: "TBA" })]);
  assert.equal(tba.links.length, 1);
  assert.deepEqual(tba.links[0].changes, { time: "19:00" });
  assert.deepEqual(tba.links[0].fills, ["time"]);
  const ev = plan([event("u2", { end: "20:30" }, "JV")], [doc({ collection: "events", id: "e1", level: "JV", time: "", end: "" })]);
  assert.deepEqual(ev.links[0].changes, { start: "19:00", end: "20:30" });
  // two same-day games against the opponent: never guessed
  const two = plan([event("u3")], [doc({ time: "TBA" }), doc({ id: "g2", time: "TBA" })]);
  assert.equal(two.links.length, 0);
});

test("an empty end time is filled from Arbiter, not a reason for review", () => {
  const r = plan([event("u1", { end: "20:30" }, "JV")], [doc({ collection: "events", id: "e1", level: "JV", time: "19:00", end: "" })]);
  assert.equal(r.links.length, 1);
  assert.deepEqual(r.links[0].fills, ["end"]);
});

test("compares times in the same representation as reconciliation", () => {
  assert.equal(plan([event("u1", { time: "19:00" })], [doc({ time: "7:00 PM" })]).links.length, 1);
  assert.equal(plan([event("u1", { time: "19:30" })], [doc({ time: "7:00 PM" })]).links.length, 0);
});

test("12-hour and 24-hour times compare equal; unreadable text is left as written", () => {
  assert.equal(comparable("time", "7:00 PM"), "19:00");
  assert.equal(comparable("start", "12:00 AM"), "00:00");
  assert.equal(comparable("time", "TBD"), "TBA");
  assert.equal(comparable("time", "noon"), "noon");
  assert.equal(comparable("date", "7:00 PM"), "7:00 PM");
});

test("unmatched events are review items with same-day candidates and no deletions", () => {
  const result = plan([event("u1", { time: "20:00" })], [doc()]);
  assert.deepEqual(Object.keys(result).sort(), ["links", "review"]);
  assert.deepEqual(result.links, []);
  assert.deepEqual(result.review, [{
    level: "V", uid: "u1", reason: "no-exact-match", candidates: [{ collection: "games", id: "g1" }],
  }]);
});

test("several identical local copies link the lowest-keyed one, never review", () => {
  const result = plan([event("u1")], [doc(), doc({ id: "g2" })]);
  assert.deepEqual(result.links.map(link => [link.collection, link.id]), [["games", "g1"]]);
  assert.deepEqual(result.review, []);
});

test("two feed events cannot claim the same local document", () => {
  const result = plan([event("u1"), event("u2")], [doc()]);
  assert.deepEqual(result.links, []);
  assert.deepEqual(result.review.map(item => item.reason), ["shared-local-match", "shared-local-match"]);
});

test("matches only documents in the collection for the event's level", () => {
  assert.deepEqual(plan([event("u1", {}, "JV")], [doc()], ["V", "JV"]).links, []);
  const linked = plan([event("u1", {}, "JV")], [doc({ collection: "events", id: "e1", level: "JV" })], ["JV"]);
  assert.equal(linked.links[0].collection, "events");
});

test("cancelled matches link with the cancelled flag and unmatched cancelled events are not added", () => {
  const linked = plan([event("u1", { cancelled: true })], [doc()]);
  assert.deepEqual(linked.links[0].changes, { cancelled: true });
  assert.equal(linked.links[0].sourceSnapshot.cancelled, true);
  const unmatched = plan([event("u2", { cancelled: true, time: "20:00" })], [doc()]);
  assert.deepEqual(unmatched.links, []);
  assert.equal(unmatched.review[0].uid, "u2");
});

test("rejects incomplete feeds, malformed input and local documents without a required field", () => {
  assert.throws(() => plan([event("u1", {}, "JV")], [], ["V"]), /incomplete feed/);
  assert.throws(() => plan(null, [], []), TypeError);
  assert.throws(() => plan([event("u1")], [doc({ collection: "events" })]), /Invalid local document/);
  assert.throws(() => plan([event("u1"), event("u1")], [], ["V"]), /Duplicate source event/);
  assert.throws(() => plan([event("u1")], [doc({ id: "g1" }), doc({ id: "g1" })]), /Duplicate local document/);
  assert.throws(() => plan([{ level: "V", uid: "u1", fields: { date: "2026-12-03", time: "19:00" } }], []), /needs opponent/);
  const { cancelled, ...withoutFlag } = doc();
  assert.throws(() => plan([event("u1", { cancelled: true })], [withoutFlag]), /Missing local field/);
});
