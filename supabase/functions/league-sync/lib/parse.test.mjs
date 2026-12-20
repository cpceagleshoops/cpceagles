import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseStandings, parseMaxpreps, mergeSched, matchOpp, teamDirectory, findUrl, norm, pacific, sameJson } from "./parse.mjs";

const fx = (f) => readFileSync(new URL("./fixtures/" + f, import.meta.url), "utf8");

test("standings: boys only, both divisions, entities decoded", () => {
  const rows = parseStandings(fx("standings_widget.js"));
  assert.equal(rows.length, 5);
  assert.deepEqual(rows[1], { div: "Chinook", name: "King's", lw: 3, ll: 0, w: 5, l: 1 });
  assert.deepEqual(rows[3], { div: "Coho", name: "Cedar Park Christian (Bothell)", lw: 2, ll: 0, w: 3, l: 4 });
  assert.ok(!rows.some((r) => r.name === "Overlake"), "girls rows must not leak in");
});

test("standings: missing sport throws so we never wipe data", () => {
  assert.throws(() => parseStandings("document.write(\"nothing\")"));
});

test("maxpreps: scores from the scouted team's side, both sentence shapes", () => {
  const s = parseMaxpreps(fx("maxpreps_ej.html"));
  const by = Object.fromEntries(s.games.map((g) => [g.date, g]));
  assert.deepEqual([by["2026-12-02"].us, by["2026-12-02"].them, by["2026-12-02"].site], [54, 56, "home"]); // other team is subject, won
  assert.deepEqual([by["2026-12-04"].us, by["2026-12-04"].them, by["2026-12-04"].site], [74, 57, "away"]); // we are subject, won
  assert.deepEqual([by["2026-12-11"].us, by["2026-12-11"].them], [76, 28]); // other team is subject, lost
  assert.deepEqual([by["2026-12-18"].us, by["2026-12-18"].them], [60, 83]); // we are subject, lost
  assert.equal(by["2026-12-22"].us, null); // upcoming
  assert.equal(by["2026-12-15"].us, null); // "No result has been reported"
  assert.equal(by["2026-12-11"].time, "17:30");
  assert.equal(by["2026-12-22"].opp, "Cedar Park Christian");
  assert.equal(by["2026-12-02"].conf, false);
  assert.equal(by["2026-12-18"].conf, true);
});

test("pacific: UTC evening game lands on the local date", () => {
  assert.deepEqual(pacific("2026-12-19T03:00:00+00:00"), { date: "2026-12-18", time: "19:00" });
});

test("merge: manual rows win, stale non-manual rows on same date are replaced, vanished auto rows drop", () => {
  const existing = [
    { id: "m1", manual: true, date: "2026-12-02", opp: "Port Angeles", us: null, them: null },
    { id: "old", date: "2026-12-04", opp: "N Kitsap", us: 1, them: 2 },
    { id: "keep", date: "2026-11-20", opp: "Scrimmage" },
    { id: "mp-2026-12-30-x", auto: true, date: "2026-12-30", opp: "Gone" },
  ];
  const games = parseMaxpreps(fx("maxpreps_ej.html")).games;
  const out = mergeSched(existing, games);
  const by = Object.fromEntries(out.map((r) => [r.date, r]));
  assert.equal(by["2026-12-02"].id, "m1");
  assert.deepEqual([by["2026-12-02"].us, by["2026-12-02"].them], [54, 56]); // score filled into manual row
  assert.equal(by["2026-12-04"].us, 74);
  assert.ok(by["2026-12-04"].auto);
  assert.ok(by["2026-11-20"]);
  assert.ok(!by["2026-12-30"]);
  assert.ok(sameJson(mergeSched(out, games), out), "idempotent");
});

test("matching names across sources", () => {
  const opps = [
    { id: "a", data: { name: "UPrep", lname: "University Prep." } },
    { id: "b", data: { name: "King's" } },
    { id: "c", data: { name: "East Jefferson" } },
  ];
  assert.equal(matchOpp(opps, "University Prep.").id, "a");
  assert.equal(matchOpp(opps, "King’s").id, "b");
  assert.equal(matchOpp(opps, "Nobody"), null);
  const dir = teamDirectory([parseMaxpreps(fx("maxpreps_ej.html"))]);
  assert.match(findUrl(dir, "Life Christian"), /life-christian-academy/);
  assert.match(findUrl(dir, "East Jefferson"), /east-jefferson/);
  assert.equal(norm("Granite Falls High School"), "granite falls");
});
