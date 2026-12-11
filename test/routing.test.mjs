// Geometry tests for obstacle-avoiding edge routing and AABB overlap resolution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeEdge, resolveOverlaps, roundedPolylinePath, spaceLongLabels } from '../src/client/flow/routing.ts';

test('spaceLongLabels widens just the target gap and respects the next card', () => {
  const source = { id: 'find', x: 0, y: 0, width: 224, height: 120 };
  const target = { ...source, id: 'done', x: 314 };
  const long = { source: 'find', target: 'done', width: 100 };
  assert.deepEqual(spaceLongLabels([source, target], [long]), { done: { x: 362, y: 0 } });
  assert.deepEqual(spaceLongLabels([source, target], [{ ...long, width: 38 }]), {});
  const neighbor = { ...target, id: 'other', x: 570 };
  assert.deepEqual(spaceLongLabels([source, target, neighbor], [long]), { done: { x: 322, y: 0 } });
  assert.equal(target.x, 314, 'saved coordinates stay intact');
});

test('routeEdge: keeps a clean direct path when no intermediate card is in the way', () => {
  const rects = [
    { id: 'a', x: 0, y: 0, width: 224, height: 120 },
    { id: 'b', x: 320, y: 0, width: 224, height: 120 },
  ];
  const res = routeEdge({ sourceId: 'a', targetId: 'b', sourceX: 224, sourceY: 60, targetX: 320, targetY: 60, rects });
  assert.equal(res.detoured, false);
  assert.match(res.path, /^M /);
});

test('routeEdge: short sibling branches keep labels on their own stems and turn in port order', () => {
  const sourceX = 224;
  const targetX = 320;
  for (const targetY of [20, 160]) {
    const turns = [60, 78, 96].map((sourceY, index) => {
      const route = routeEdge({ sourceId: 'find', targetId: 'done', sourceX, sourceY, targetX, targetY,
        rects: [], lane: index + 4, siblings: { index, count: 3 } });
      const bend = route.points[1];
      assert.equal(route.labelY, sourceY);
      assert.ok(sourceX < route.labelX && route.labelX < bend.x);
      assert.deepEqual(route.points.at(-1), { x: targetX, y: targetY });
      return bend.x;
    });
    if (targetY < 60) assert.ok(turns[0] < turns[1] && turns[1] < turns[2]);
    else assert.ok(turns[0] > turns[1] && turns[1] > turns[2]);
  }
});

test('routeEdge: detours around an intermediate card blocking a cross-column edge', () => {
  const rects = [
    { id: 'a', x: 0, y: 0, width: 224, height: 120 },
    { id: 'mid', x: 320, y: 0, width: 224, height: 120 },
    { id: 'b', x: 640, y: 0, width: 224, height: 120 },
  ];
  const res = routeEdge({ sourceId: 'a', targetId: 'b', sourceX: 224, sourceY: 60, targetX: 640, targetY: 60, rects });
  assert.equal(res.detoured, true);
  // Every horizontal corridor segment must clear `mid` (y in [0, 120]).
  const corridor = res.points.find((p, i) => i > 0 && i < res.points.length - 1 && (p.y < 0 || p.y > 120));
  assert.ok(corridor, 'corridor routed outside the blocking card');
});

test('routeEdge: routes back-edges around the outside of cards rather than cutting through them', () => {
  const rects = [
    { id: 'a', x: 0, y: 0, width: 224, height: 120 },
    { id: 'b', x: 320, y: 0, width: 224, height: 120 },
  ];
  const res = routeEdge({ sourceId: 'b', targetId: 'a', sourceX: 544, sourceY: 60, targetX: 0, targetY: 60, rects });
  assert.equal(res.detoured, true);
  assert.ok(res.points.some(p => p.y > 130 || p.y < -10), 'return leg clears both cards');
});

test('resolveOverlaps: pushes overlapping cards apart while keeping the dropped card pinned', () => {
  const rects = [
    { id: 'dropped', x: 100, y: 100, width: 224, height: 140 },
    { id: 'other', x: 120, y: 120, width: 224, height: 140 },
  ];
  const moves = resolveOverlaps(rects, ['dropped'], 24);
  assert.equal(moves.dropped, undefined, 'pinned dropped card stays put');
  assert.ok(moves.other, 'overlapping neighbor was pushed away');
  const a = rects[0];
  const b = { ...rects[1], ...moves.other };
  const sepX = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width));
  const sepY = Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height));
  assert.ok(sepX >= 20 || sepY >= 20, `cards separated cleanly (sepX=${sepX}, sepY=${sepY})`);
});

test('roundedPolylinePath produces valid SVG path commands', () => {
  const d = roundedPolylinePath([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 200, y: 100 }]);
  assert.match(d, /^M 0\.0 0\.0 L 90\.0 0\.0 Q 100\.0 0\.0 100\.0 10\.0/);
});
