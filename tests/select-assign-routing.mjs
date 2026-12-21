// Unit and integration tests for select-and-assign dock and sea-exit routing.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'harbor-select-assign-'));
try {
  // 1. Direct tests of src/routing.ts
  const routingOut = join(dir, 'routing.cjs');
  await build({
    entryPoints: [resolve('src/routing.ts')],
    outfile: routingOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  const routing = await import(pathToFileURL(routingOut).href);

  // Island blocking direct horizontal line between (700, 334) and dock at (512, 334) facing left (angle 0 -> approach at x=510)
  const island = [
    { x: 512, y: 284 },
    { x: 612, y: 284 },
    { x: 612, y: 384 },
    { x: 512, y: 384 },
  ];
  const grid = routing.createNavigationGrid(1024, 768, [island]);
  const dock = { x: 512, y: 334, angle: 0 };

  const aroundRoute = routing.buildDockRoute(grid, { x: 700, y: 334 }, Math.PI, 0, dock);
  assert.ok(aroundRoute && aroundRoute.length >= 10, 'computes a multi-segment route around the island');
  assert.deepEqual(aroundRoute.at(-1), { x: 512, y: 334 }, 'auto-route finishes at the dock center');
  assert.deepEqual(aroundRoute.at(-2), { x: 510, y: 334 }, 'auto-route finishes through size-specific approach offset');
  let prev = { x: 700, y: 334 };
  for (let i = 0; i < aroundRoute.length; i++) {
    const pt = aroundRoute[i];
    const clipped = routing.clipSegment(prev, pt, [island]);
    if (clipped) {
      assert.equal(i, aroundRoute.length - 1, `segment ${i} must not cross island`);
      assert.ok(Math.hypot(clipped.x - dock.x, clipped.y - dock.y) < 1e-6, 'only final dock endpoint may touch shore');
    }
    prev = pt;
  }

  // Detour waypoint routing
  const detour = { x: 400, y: 150 };
  const detourRoute = routing.buildDockRoute(grid, { x: 200, y: 334 }, 0, 1, dock, detour);
  assert.ok(detourRoute && detourRoute.some(pt => Math.hypot(pt.x - detour.x, pt.y - detour.y) < 1), 'route visits the open-water detour waypoint');
  assert.deepEqual(detourRoute.at(-2), { x: 507, y: 334 }, 'medium ship uses 5-unit approach offset via sampleNativeCurve');

  // Sea-exit routing from waiting berth on shoreline
  const seaRoute = routing.buildSeaExitRoute(grid, { x: 512, y: 334 }, null, null, dock);
  assert.ok(seaRoute && seaRoute.length >= 2, 'computes sea-exit route from dock');
  const seaEnd = seaRoute.at(-1);
  assert.ok(
    seaEnd.x <= 15 || seaEnd.x >= 1024 - 15 || seaEnd.y <= 15 || seaEnd.y >= 768 - 15,
    'sea-exit route ends beyond the 15-unit edge threshold',
  );
  prev = { x: 512, y: 334 };
  for (const pt of seaRoute) {
    assert.equal(routing.clipSegment(prev, pt, [island]), null, 'sea-exit segments never cross land');
    prev = pt;
  }

  // 2. Full game.ts integration tests (keyboard + single-pointer + simulation)
  let source = (await readFile(resolve('src/game.ts'), 'utf8')).replace(/\r\n/g, '\n');
  const marker = '  reset();\n  render();\n  return {';
  assert.ok(source.includes(marker));
  source = source.replace(
    marker,
    `  reset();\n  render();\n  (globalThis as any).__sel = {level, update, render, reset, stopSpawns: () => { pressure = {...pressure, phase: 0, threshold: 1e9, spawnElapsed: -999999}; }, push: (s: any) => { ships.push(s); nextId = Math.max(nextId, s.id + 1); }, get: () => ships, selected: () => selectedShipId, detour: () => detourPoint};\n  return {`,
  );
  const gameOut = join(dir, 'game.cjs');
  await build({
    stdin: { contents: source, sourcefile: 'game.ts', resolveDir: resolve('src'), loader: 'ts' },
    outfile: gameOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  const { createGame } = await import(pathToFileURL(gameOut).href);

  const handlers = {};
  const statuses = [];
  let score = 0;
  const context = new Proxy({}, { get: () => () => {}, set: () => true });
  const canvas = {
    style: {},
    getContext: () => context,
    addEventListener(name, fn) { handlers[name] = fn; },
    removeEventListener() {},
    setPointerCapture() {},
    hasPointerCapture() { return false; },
    releasePointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1024, height: 768 }),
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const image = { complete: true, naturalWidth: 1024, naturalHeight: 768 };

  // Two docks: dock 1 (cargo 0) on left shore of central island, dock 2 (cargo 1) in open water right
  const levelText = [
    'mapSize 1024 768',
    'dockElement', '512 434', '0', '0', '1', '1', '0',
    'dockElement', '850 434', '0', '0', '1', '1', '1',
    'landElement', '4', '0 100', '100 100', '100 0', '0 0',
  ].join('\n');

  const game = createGame(canvas, { background: image, sprites: image, music: new Blob(), sounds: {}, levelText }, {
    onScore: n => { score = n; },
    onStatus: msg => { statuses.push(msg); },
  });
  game.setAutoDock(false);
  game.start();
  const api = globalThis.__sel;

  const makeShip = (id, x, y, cargoType = 0, cargo = 1) => ({
    id, x, y, angle: Math.PI, speed: 40, size: 0,
    cargoType, cargo, state: 'sailing', path: [], dock: null, targetDock: null, unloadTime: 0, entered: true,
  });
  const key = (k) => {
    let prevented = false;
    handlers.keydown({ key: k, ctrlKey: false, metaKey: false, altKey: false, preventDefault() { prevented = true; } });
    return prevented;
  };
  const ptr = (name, id, x, y) => handlers[name]?.({ pointerId: id, clientX: x, clientY: y, preventDefault() {} });

  // Keyboard: cycle ships, cancel with Escape, reject wrong dock, assign matching dock around island & unload
  api.reset();
  api.stopSpawns();
  const s1 = makeShip(1, 700, 334, 0, 1);
  const s2 = makeShip(2, 200, 200, 1, 1);
  api.push(s1);
  api.push(s2);

  assert.equal(key('Tab'), false, 'Tab is never intercepted by canvas keydown');
  assert.equal(key('ArrowRight'), true, 'ArrowRight cycles selection');
  assert.equal(api.selected(), 1, 'selects first boat');
  assert.match(statuses.at(-1), /Selected small boat with yellow cargo/i, 'announces selected boat and cargo');

  key('ArrowRight');
  assert.equal(api.selected(), 2, 'ArrowRight advances to second boat');
  key('ArrowLeft');
  assert.equal(api.selected(), 1, 'ArrowLeft cycles back to first boat');

  key('Escape');
  assert.equal(api.selected(), null, 'Escape clears selection');
  assert.match(statuses.at(-1), /Selection cancelled/i, 'announces cancellation');

  key('ArrowRight');
  key('2');
  assert.equal(s1.targetDock, null, 'wrong-cargo dock is rejected');
  assert.match(statuses.at(-1), /does not accept/i, 'announces cargo mismatch');
  assert.equal(api.selected(), 1, 'keeps boat selected after invalid dock choice');

  key('1');
  assert.equal(s1.targetDock, api.level.docks[0], 'pressing 1 assigns boat to matching dock 1');
  assert.equal(api.selected(), null, 'clears selection after assignment');
  assert.match(statuses.at(-1), /Assigned small boat to dock 1/i, 'announces route assignment');

  // Simulate ship sailing around the island to dock 1 and unloading
  api.render();
  for (let i = 0; i < 600 && s1.state !== 'waiting'; i++) api.update(0.05);
  assert.equal(s1.state, 'waiting', 'auto-routed boat navigates around island and finishes unloading');
  assert.equal(score, 1, 'cargo is scored after auto-routed docking');
  assert.equal(api.level.docks[0].occupant, s1.id, 'boat occupies dock while waiting');

  // Keyboard sea-exit for waiting empty boat
  key('ArrowRight');
  assert.equal(api.selected(), 1, 'waiting empty boat is selectable');
  assert.match(statuses.at(-1), /empty/i, 'announces empty boat status');
  key('s');
  assert.equal(s1.state, 'sailing', 'sea-exit calls departDock cleanly');
  assert.equal(api.level.docks[0].occupant, null, 'berth occupant is cleared on departure');
  assert.ok(s1.path.length >= 2, 'sea-exit path is populated');
  for (let i = 0; i < 500 && api.get().some(s => s.id === 1); i++) api.update(0.05);
  assert.equal(api.get().some(s => s.id === 1), false, 'empty boat sails safely out of the harbor');

  // Single-pointer: click boat -> click open-water detour -> click matching dock
  api.reset();
  api.stopSpawns();
  const s3 = makeShip(3, 250, 334, 0, 1);
  api.push(s3);
  ptr('pointerdown', 10, 250, 334);
  ptr('pointerup', 10, 250, 334);
  assert.equal(api.selected(), 3, 'single tap on boat selects it');

  ptr('pointerdown', 11, 360, 180);
  ptr('pointerup', 11, 360, 180);
  assert.deepEqual(api.detour(), { x: 360, y: 180 }, 'clicking open water sets detour waypoint');
  assert.match(statuses.at(-1), /Detour waypoint set/i, 'announces detour placement');

  ptr('pointerdown', 12, 512, 334);
  ptr('pointerup', 12, 512, 334);
  assert.equal(s3.targetDock, api.level.docks[0], 'clicking matching dock assigns route through detour');
  assert.ok(s3.path.some(pt => Math.hypot(pt.x - 360, pt.y - 180) < 1), 'assigned path includes detour point');
  assert.equal(api.selected(), null);
  assert.equal(api.detour(), null);

  // Single-pointer sea-exit: click empty boat -> click left sea edge
  api.reset();
  api.stopSpawns();
  const s4 = makeShip(4, 300, 300, 0, 0);
  api.push(s4);
  ptr('pointerdown', 20, 300, 300);
  ptr('pointerup', 20, 300, 300);
  assert.equal(api.selected(), 4);
  ptr('pointerdown', 21, 12, 300);
  ptr('pointerup', 21, 12, 300);
  assert.ok(s4.path.length >= 2 && s4.path.at(-1).x <= 15, 'clicking left sea edge routes empty boat out left edge');

  // Preserved drag behavior: moving past tap threshold draws freehand route without selecting
  api.reset();
  api.stopSpawns();
  const s5 = makeShip(5, 300, 300, 0, 1);
  api.push(s5);
  ptr('pointerdown', 30, 300, 300);
  ptr('pointermove', 30, 380, 300);
  ptr('pointerup', 30, 380, 300);
  assert.equal(api.selected(), null, 'dragging a boat does not leave it selected');
  assert.ok(s5.path.length > 0, 'freehand drag path is preserved');

  game.destroy();
  console.log('PASS: select-and-assign pathfinding, keyboard routing, single-pointer detours, sea-exit departure and drag preservation');
} finally {
  await rm(dir, { recursive: true, force: true });
}
