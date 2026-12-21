// Unit tests for precomputed per-polygon AABB shoreline pruning and allocation-free nearestShore.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'harbor-aabb-'));
try {
  let source = (await readFile('src/game.ts', 'utf8')).replace(/\r\n/g, '\n');
  const marker = '  reset();\n  render();\n  return {';
  assert.ok(source.includes(marker), 'test injection point exists');
  source = source.replace(
    marker,
    `  reset();\n  render();\n  (globalThis as any).__aabb = {level, firstShoreContact, clipSegment, insidePolygon, nearestShore, shoreContact, spawn, reset, stopSpawns:()=>{pressure={...pressure,phase:0,threshold:1e9,spawnElapsed:-999999}}, getShips:()=>ships};\n  return {`
  );
  const outfile = join(dir, 'game.cjs');
  await build({
    stdin: { contents: source, sourcefile: 'game.ts', resolveDir: resolve('src'), loader: 'ts' },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  const { createGame } = await import(pathToFileURL(outfile).href);

  const context = new Proxy({}, { get: () => () => {}, set: () => true });
  const canvas = {
    style: {},
    getContext: () => context,
    addEventListener() {},
    removeEventListener() {},
    setPointerCapture() {},
    hasPointerCapture() { return false; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1024, height: 768 }),
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const image = { complete: true, naturalWidth: 1024 };

  // Multi-island level (1024x768, origin offset: px = x + 512, py = 384 - y):
  // 1. Square island: x in [112, 212], y in [84, 184]
  // 2. Concave C-shaped island opening to the right: x in [412, 562], y in [284, 484]
  //    with a bay at x in [462, 562], y in [334, 434]
  // 3. Distant island in bottom-right corner: x in [812, 912], y in [584, 684]
  const levelText = [
    'mapSize 1024 768',
    'landElement',
    '4',
    '-400 300',
    '-300 300',
    '-300 200',
    '-400 200',
    'landElement',
    '8',
    '-100 100',
    '50 100',
    '50 50',
    '-50 50',
    '-50 -50',
    '50 -50',
    '50 -100',
    '-100 -100',
    'landElement',
    '4',
    '300 -200',
    '400 -200',
    '400 -300',
    '300 -300',
    'dockElement',
    '112 634',
    '0',
    '0',
    '1',
    '1',
    '0',
  ].join('\n') + '\n';

  const game = createGame(canvas, {
    background: image,
    sprites: image,
    music: new Blob(),
    sounds: {},
    levelText,
  });
  const t = globalThis.__aabb;

  // 1. Verify parseLevel() precomputed landBounds alongside Point[][] land.
  assert.equal(t.level.land.length, 3, 'all three land polygons parsed');
  assert.equal(t.level.landBounds.length, 3, 'one AABB precomputed per polygon');
  for (let i = 0; i < t.level.land.length; i++) {
    const poly = t.level.land[i];
    assert.ok(Array.isArray(poly) && poly.every(p => typeof p.x === 'number' && typeof p.y === 'number'), `land[${i}] remains Point[]`);
    const expected = {
      minX: Math.min(...poly.map(p => p.x)),
      maxX: Math.max(...poly.map(p => p.x)),
      minY: Math.min(...poly.map(p => p.y)),
      maxY: Math.max(...poly.map(p => p.y)),
    };
    assert.deepEqual(t.level.landBounds[i], expected, `landBounds[${i}] matches polygon extents`);
  }

  // 2. Verify nearestShore returns exact closest point (edge interior, vertex, and degenerate edge).
  const sq = t.level.land[0]; // [112..212] x [84..184]
  const nsEdge = t.nearestShore({ x: 100, y: 134 }, sq);
  assert.deepEqual(nsEdge.point, { x: 112, y: 134 }, 'nearestShore projects onto edge');
  assert.equal(nsEdge.distanceSquared, 144, 'nearestShore returns exact squared distance');
  const nsCorner = t.nearestShore({ x: 109, y: 80 }, sq);
  assert.deepEqual(nsCorner.point, { x: 112, y: 84 }, 'nearestShore clamps to vertex');
  assert.equal(nsCorner.distanceSquared, 25, 'nearestShore corner squared distance');
  const degenPoly = [{ x: 10, y: 10 }, { x: 10, y: 10 }, { x: 20, y: 10 }, { x: 20, y: 20 }];
  const nsDegen = t.nearestShore({ x: 15, y: 5 }, degenPoly);
  assert.deepEqual(nsDegen.point, { x: 15, y: 10 }, 'nearestShore skips zero-length edges');
  assert.equal(nsDegen.distanceSquared, 25);

  // 3. Exact equivalence between pruned and unpruned clipSegment and firstShoreContact.
  const savedBounds = t.level.landBounds.slice();
  const dock = t.level.docks[0]; // (112, 134) on left shore of island 0

  const queries = [
    // Open water (far from all islands and between islands)
    { name: 'open water far', start: { x: 10, y: 10 }, end: { x: 80, y: 60 } },
    { name: 'open water between islands', start: { x: 250, y: 200 }, end: { x: 380, y: 250 } },
    { name: 'open water near AABB outside pad', start: { x: 111.999, y: 84 }, end: { x: 111.999, y: 184 } },
    { name: 'open water within AABB pad', start: { x: 111.99995, y: 84 }, end: { x: 111.99995, y: 184 } },
    // Direct shoreline crossing
    { name: 'cross square island', start: { x: 50, y: 134 }, end: { x: 250, y: 134 } },
    { name: 'dock landing on shore', start: { x: 80, y: 134 }, end: { x: 112, y: 134 }, dock },
    // Boundary departures (starting on shoreline)
    { name: 'boundary depart outward', start: { x: 112, y: 134 }, end: { x: 60, y: 134 } },
    { name: 'boundary head inward', start: { x: 112, y: 134 }, end: { x: 150, y: 134 } },
    { name: 'boundary tangent along shore', start: { x: 112, y: 100 }, end: { x: 112, y: 160 } },
    // Concave shoreline (C-shaped bay: outer x=[412..562], y=[284..484]; bay x=[462..562], y=[334..434])
    { name: 'concave bay open water', start: { x: 500, y: 350 }, end: { x: 550, y: 410 } },
    { name: 'concave bay into back wall', start: { x: 540, y: 384 }, end: { x: 420, y: 384 } },
    { name: 'concave bay vertical into bottom arm', start: { x: 500, y: 384 }, end: { x: 500, y: 460 } },
    { name: 'concave exit arm and re-enter other arm', start: { x: 500, y: 310 }, end: { x: 500, y: 460 } },
    // Inside-land escape cases
    { name: 'inside land heading toward nearest shore', start: { x: 115, y: 134 }, end: { x: 80, y: 134 } },
    { name: 'inside land heading deeper inland', start: { x: 115, y: 134 }, end: { x: 180, y: 134 } },
    { name: 'inside concave arm escaping into bay then hitting opposite arm', start: { x: 510, y: 320 }, end: { x: 510, y: 460 } },
    // Negative t tolerance near shore (-1e-8)
    { name: 'just past shore moving inward', start: { x: 112 + 1e-9, y: 134 }, end: { x: 120, y: 134 } },
    { name: 'just before shore moving outward', start: { x: 112 - 1e-9, y: 134 }, end: { x: 100, y: 134 } },
    // Multi-island long segment crossing first island then second
    { name: 'long segment across islands 0 and 1', start: { x: 50, y: 134 }, end: { x: 500, y: 400 } },
  ];

  for (const q of queries) {
    const prunedClip = t.clipSegment(q.start, q.end, t.level.land, savedBounds);
    const unprunedClip = t.clipSegment(q.start, q.end, t.level.land);
    assert.deepEqual(prunedClip, unprunedClip, `clipSegment mismatch for "${q.name}"`);

    t.level.landBounds = savedBounds;
    const prunedContact = t.firstShoreContact(q.start, q.end, q.dock);
    t.level.landBounds = [];
    const unprunedContact = t.firstShoreContact(q.start, q.end, q.dock);
    assert.deepEqual(prunedContact, unprunedContact, `firstShoreContact mismatch for "${q.name}"`);
  }
  t.level.landBounds = savedBounds;

  // 4. Confirm distant polygons are skipped in firstShoreContact, clipSegment, and spawn.
  let distantReads = 0;
  let nearReads = 0;
  const wrapPolygon = (poly, onRead) => new Proxy(poly, {
    get(target, prop, receiver) {
      onRead();
      return Reflect.get(target, prop, receiver);
    },
  });
  const originalNear = t.level.land[0];
  const originalDistant = t.level.land[2];
  t.level.land[0] = wrapPolygon(originalNear, () => { nearReads++; });
  t.level.land[2] = wrapPolygon(originalDistant, () => { distantReads++; });

  // Query near island 0: island 0 must be tested, distant island 2 must be skipped.
  const hit = t.firstShoreContact({ x: 80, y: 134 }, { x: 150, y: 134 });
  assert.ok(hit !== null, 'near island still detects shore contact');
  assert.ok(nearReads > 0, 'near polygon was inspected by firstShoreContact');
  assert.equal(distantReads, 0, 'distant polygon was skipped by firstShoreContact');

  nearReads = 0;
  distantReads = 0;
  const clipped = t.clipSegment({ x: 80, y: 134 }, { x: 150, y: 134 }, t.level.land, t.level.landBounds);
  assert.ok(clipped !== null, 'near island still clips segment');
  assert.ok(nearReads > 0, 'near polygon was inspected by clipSegment');
  assert.equal(distantReads, 0, 'distant polygon was skipped by clipSegment');

  // Query in open water far from all islands: both near and distant polygons must be skipped.
  nearReads = 0;
  distantReads = 0;
  assert.equal(t.firstShoreContact({ x: 10, y: 700 }, { x: 50, y: 720 }), null);
  assert.equal(t.clipSegment({ x: 10, y: 700 }, { x: 50, y: 720 }, t.level.land, t.level.landBounds), null);
  assert.equal(nearReads, 0, 'open water query skips island 0');
  assert.equal(distantReads, 0, 'open water query skips island 2');

  // Spawn on the left edge (y ~ 384): far from island 0 (y=84..184) and island 2 (x=812..912, y=584..684).
  const originalRandom = Math.random;
  try {
    t.reset();
    t.stopSpawns();
    nearReads = 0;
    distantReads = 0;
    const vals = [0.1, 0.05, 0.5, 0.1]; // small boat, left edge, mid-height
    let idx = 0;
    Math.random = () => vals[Math.min(idx++, vals.length - 1)];
    assert.equal(t.spawn(), true, 'spawn succeeds in open water on left edge');
    assert.equal(distantReads, 0, 'spawn skips distant polygon AABB');
  } finally {
    Math.random = originalRandom;
    t.level.land[0] = originalNear;
    t.level.land[2] = originalDistant;
  }

  game.destroy();
  console.log('PASS: precomputed polygon AABBs, pruned/unpruned equivalence, distant polygon skipping, and allocation-free nearestShore');
} finally {
  await rm(dir, { recursive: true, force: true });
}
