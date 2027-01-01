import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCells, parseCells, toCsv } from "../../app/static/h3check.js";

const [A, B, C, D] = ["88415cb4d1fffff", "88415cb4dbfffff", "88415cb4d5fffff", "88415cb4d3fffff"];
const FILE = [
  { cell: A, count: 830, versions: [["old", 820], ["new", 10]] },
  { cell: B, count: 13, versions: [["old", 13]] },
  { cell: C, count: 8, versions: [["new", 8]] },
];

test("a pasted list is split, deduplicated, and non-r8 codes are reported", () => {
  // The last two: an r9 cell and a truncated code.
  assert.deepEqual(parseCells(`"${A}", ${A.toUpperCase()}\n${B};89415cb4d13ffff 88415cb4d1`),
    { cells: [A, B], bad: ["89415cb4d13ffff", "88415cb4d1"] });
});

test("missing, not built and built cells, worst first; the rest is outside the list", () => {
  const r = checkCells(FILE, [A, B, D], "new");
  assert.deepEqual(r.rows.map((x) => [x.cell, x.status, x.hit]), [[D, "missing", 0], [B, "old", 0], [A, "built", 10]]);
  assert.deepEqual(r.todo, [D, B]);
  assert.deepEqual(r.outside.map((x) => x.cell), [C]);
  assert.equal(toCsv(r, "new").trim().split("\r\n").length, 5);
});

test("without a list the cells of the file are checked", () => {
  const r = checkCells(FILE, [], "new");
  assert.deepEqual(r.counts, { missing: 0, old: 1, built: 2 });
  assert.deepEqual(r.outside, []);
});
