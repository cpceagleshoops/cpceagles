// node --test supabase/functions/cal/parity.test.mjs
// The deployed "cal" feed (index.ts, one file) and the app's copy in index.html must generate the same calendar.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const here = new URL(".", import.meta.url);
const fn = fs.readFileSync(new URL("index.ts", here), "utf8");
const html = fs.readFileSync(new URL("../../../index.html", here), "utf8");
const app = html.match(/\/\* ICS-BEGIN \*\/([\s\S]*?)\/\* ICS-END \*\//)[1].trim();
const generator = fn.slice(fn.indexOf("/* The Nest calendar feed"), fn.indexOf("const calName"));

test("the cal function and the app share one generator", () => {
  assert.ok(generator.length > 1000);
  assert.ok(app.includes(generator.trim()), "index.ts generator differs from the index.html copy");
});

test("no secrets in the function source", () => {
  assert.doesNotMatch(fn, /eyJ[A-Za-z0-9_-]{20,}|sb_secret_|service_role_key\s*=\s*["']/i);
});

test("cancelled games and events: STATUS:CANCELLED and a Cancelled: title", () => {
  const ICS = new Function(app + "\nreturn {buildCalendar,feedItems};")();
  const rows = [
    { coll: "opps", id: "o1", data: { name: "Blaine" } },
    { coll: "games", id: "g1", data: { date: "2026-12-09", time: "19:00", opp: "o1", site: "home", cancelled: true } },
    { coll: "games", id: "g2", data: { date: "2026-12-10", time: "19:00", opp: "o1", site: "away" } },
    { coll: "events", id: "e1", data: { date: "2026-12-04", start: "16:00", title: "JV: vs Concrete", kind: "game", who: "all", teams: ["JV"], cancelled: true } },
  ];
  const ics = ICS.buildCalendar({ items: ICS.feedItems(rows, "all", {}), now: 0 }).replace(/\r\n /g, "");
  const ev = uid => ics.split("BEGIN:VEVENT").find(b => b.includes("UID:" + uid));
  assert.match(ev("games-g1@cpceagles"), /STATUS:CANCELLED\r\nSUMMARY:Cancelled: Varsity vs Blaine/);
  assert.match(ev("events-e1@cpceagles"), /STATUS:CANCELLED\r\nSUMMARY:Cancelled: JV: vs Concrete/);
  assert.doesNotMatch(ev("games-g2@cpceagles"), /STATUS|Cancelled/);
});
