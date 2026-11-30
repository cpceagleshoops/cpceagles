# Real Arbiter feeds

`arbiter-2026-11-30-{v,jv,c}.ics` are the three Arbiter calendar feeds (varsity, JV, C-Team) exactly as
Arbiter served them on 2026-11-30. `parser.test.mjs` parses them, so the parser is checked against what
Arbiter really sends and not only against hand-written samples.

They hold the feed **contents** only: game dates, opponents and gym addresses, which Arbiter marks
`CLASS:PUBLIC`. The subscription links the feeds are fetched from are secrets and are not in this
repository; they live in the database vault.

To refresh them, fetch each feed and save the response body unchanged under a new date, then update the
counts in the test.
