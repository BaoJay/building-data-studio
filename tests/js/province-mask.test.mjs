// node --test "tests/js/*.test.mjs"   (also run by tests/test_preview_js.py)
import { test } from "node:test";
import assert from "node:assert/strict";
import { bboxOf, containsFn, featureCenter, maskGeometry } from "../../app/static/province-mask.js";

const sq = (x, y, w) => [[x, y], [x + w, y], [x + w, y + w], [x, y + w], [x, y]];
// A 10x10 square with a 2x2 hole at (4,4), plus an island at (20,0).
const geom = { type: "MultiPolygon", coordinates: [[sq(0, 0, 10), sq(4, 4, 2)], [sq(20, 0, 1)]] };

test("contains: inside, hole, island, outside", () => {
  for (const rows of [1, 7, 512]) {
    const inside = containsFn(geom, rows);
    assert.equal(inside(1, 1), true);
    assert.equal(inside(9.9, 9.9), true);
    assert.equal(inside(5, 5), false, "in the hole");
    assert.equal(inside(20.5, 0.5), true, "on the island");
    assert.equal(inside(15, 5), false);
    assert.equal(inside(-1, 5), false);
    assert.equal(inside(5, 11), false);
  }
});

test("contains agrees with brute force on a jagged ring", () => {
  const ring = [];
  for (let i = 0; i < 200; i++) {
    const a = (2 * Math.PI * i) / 200;
    const r = 5 + (i % 2 ? 2 : 0);
    ring.push([r * Math.cos(a), r * Math.sin(a)]);
  }
  ring.push(ring[0]);
  const g = { type: "Polygon", coordinates: [ring] };
  const fast = containsFn(g, 64);
  const brute = (x, y) => {
    let c = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  for (let k = 0; k < 2000; k++) {
    const x = Math.sin(k * 12.9898) * 8;
    const y = Math.cos(k * 78.233) * 8;
    assert.equal(fast(x, y), brute(x, y), `${x},${y}`);
  }
});

test("mask: the world with the outer rings cut out, holes stay dimmed", () => {
  const m = maskGeometry(geom);
  assert.equal(m.type, "MultiPolygon");
  assert.equal(m.coordinates[0].length, 3); // world + 2 outer rings as holes
  assert.deepEqual(m.coordinates[0][1], sq(0, 0, 10));
  assert.deepEqual(m.coordinates[1], [sq(4, 4, 2)]);
});

test("bbox and centre", () => {
  assert.deepEqual(bboxOf(geom), [0, 0, 21, 10]);
  assert.deepEqual(featureCenter({ type: "Polygon", coordinates: [sq(2, 4, 2)] }), [3, 5]);
  assert.equal(featureCenter(null), null);
});
