import test from "node:test";
import assert from "node:assert/strict";
import { opponentFromTitle } from "./mapping.mjs";

test("titles name the opponent: vs, @, CPC @ X, X @ CPC and CPC vs X", () => {
  const cases = [["vs Blaine", "Blaine"], ["@ Blaine", "Blaine"], ["CPC @ Blaine", "Blaine"], ["Blaine @ CPC", "Blaine"],
    ["CPC vs Blaine", "Blaine"], ["JV: CPC vs. Blaine", "Blaine"], ["Blaine vs CPC", "Blaine"], ["C-Team: Eagles v. Kings", "Kings"],
    ["Cedar Park Christian vs Lynden Christian", "Lynden Christian"]];
  for (const [title, name] of cases) assert.equal(opponentFromTitle(title), name, title);
  assert.equal(opponentFromTitle("Blaine vs Kings"), "");
  assert.equal(opponentFromTitle("Practice"), "");
});
