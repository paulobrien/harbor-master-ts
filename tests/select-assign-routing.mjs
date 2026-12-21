// Unit and integration tests for player-specified keyboard and single-pointer waypoint routing.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'harbor-waypoint-routing-'));
try {
  let source = (await readFile(resolve('src/game.ts'), 'utf8')).replace(/\r\n/g, '\n');
  const marker = '  reset();\n  render();\n  return {';
  assert.ok(source.includes(marker));
  source = source.replace(
    marker,
    `  reset();\n  render();\n  (globalThis as any).__sel = {level, update, render, reset, stopSpawns: () => { pressure = {...pressure, phase: 0, threshold: 1e9, spawnElapsed: -999999}; }, push: (s: any) => { ships.push(s); nextId = Math.max(nextId, s.id + 1); }, get: () => ships, selected: () => selectedShipId, cursor: () => routeCursor};\n  return {`,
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

  // Two docks: dock 1 (cargo 0) on left shore of central island (x: 512..612, y: 284..384), dock 2 (cargo 1) in open water right.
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
  const key = (k, opts = {}) => {
    let prevented = false;
    handlers.keydown({
      key: k,
      shiftKey: Boolean(opts.shiftKey),
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault() { prevented = true; },
    });
    return prevented;
  };
  const ptr = (name, id, x, y) => handlers[name]?.({ pointerId: id, clientX: x, clientY: y, preventDefault() {} });
  const tap = (id, x, y) => {
    ptr('pointerdown', id, x, y);
    ptr('pointerup', id, x, y);
  };

  // 1. Keyboard selection, Enter does NOT auto-choose destination, direct dock across island is blocked (no auto-pathfinding).
  api.reset();
  api.stopSpawns();
  const s1 = makeShip(1, 700, 334, 0, 1);
  const s2 = makeShip(2, 200, 200, 1, 1);
  s2.path = [{ x: 300, y: 200 }];
  api.push(s1);
  api.push(s2);

  assert.equal(key('Tab'), false, 'Tab is never intercepted by canvas keydown');
  assert.equal(key('ArrowRight'), true, 'ArrowRight selects first boat when none selected');
  assert.equal(api.selected(), 1, 'selects first boat');
  assert.match(statuses.at(-1), /Selected small boat with yellow cargo/i, 'announces selected boat and cargo');

  // Cycling past a boat with an existing route does not erase its route.
  key('n');
  assert.equal(api.selected(), 2, 'n advances to second boat');
  assert.equal(s2.path.length, 1, 'cycling to a boat preserves its existing route');
  key('p');
  assert.equal(api.selected(), 1, 'p cycles back to first boat');

  // Pressing Enter without moving the cursor never auto-picks a destination.
  key('Enter');
  assert.equal(s1.targetDock, null, 'Enter does not auto-assign a destination');
  assert.equal(s1.path.length, 0, 'Enter without cursor does not plot a route');
  assert.match(statuses.at(-1), /arrow keys to aim/i, 'prompts player to aim a waypoint');

  // Wrong cargo dock is rejected.
  key('2');
  assert.equal(s1.targetDock, null, 'wrong-cargo dock is rejected');
  assert.match(statuses.at(-1), /does not accept/i, 'announces cargo mismatch');

  // Direct dock 1 across the central island is rejected rather than auto-pathfinding around it.
  key('1');
  assert.equal(s1.targetDock, null, 'direct dock across island is rejected without auto-pathfinding');
  assert.equal(s1.path.length, 0, 'no auto-path is generated around the island');
  assert.match(statuses.at(-1), /blocked by land/i, 'announces land obstruction');
  assert.equal(api.selected(), 1, 'keeps boat selected so player can plot waypoints');

  // Escape cancels selection.
  key('Escape');
  assert.equal(api.selected(), null, 'Escape clears selection');
  assert.match(statuses.at(-1), /Selection cancelled/i, 'announces cancellation');

  // 2. Keyboard-only multi-waypoint route around island to dock 1, then Backspace undo, then dock & unload, then sea exit.
  key('n');
  // Move cursor up past the island: (700, 334) -> 2x ArrowUp -> (700, 238)
  key('ArrowUp');
  key('ArrowUp');
  assert.deepEqual(api.cursor(), { x: 700, y: 238 }, 'Arrow keys move route cursor by 48 units');
  key('Enter');
  assert.equal(s1.path.length, 1, 'Enter appends player-specified waypoint');
  assert.deepEqual(s1.path[0], { x: 700, y: 238 });

  // Test Shift+Arrow fine step and Backspace undo.
  key('ArrowUp', { shiftKey: true });
  assert.deepEqual(api.cursor(), { x: 700, y: 222 }, 'Shift+Arrow moves cursor by 16 units');
  key('Enter');
  assert.equal(s1.path.length, 2, 'second waypoint added');
  key('Backspace');
  assert.equal(s1.path.length, 1, 'Backspace removes last waypoint');
  assert.match(statuses.at(-1), /Removed last waypoint/i);

  // Move cursor left past the island to (460, 238) and commit waypoint.
  for (let i = 0; i < 5; i++) key('ArrowLeft');
  assert.deepEqual(api.cursor(), { x: 460, y: 238 });
  key('Enter');
  assert.equal(s1.path.length, 2, 'second waypoint around island added');

  // Now clear line of sight to dock 1: pressing 1 curves into dock 1.
  key('1');
  assert.equal(s1.targetDock, api.level.docks[0], 'pressing 1 finishes clear direct leg into dock 1');
  assert.equal(api.selected(), null, 'clears selection after docking assignment');
  assert.deepEqual(s1.path.at(-1), { x: 512, y: 334 }, 'route finishes at dock center');
  assert.deepEqual(s1.path.at(-2), { x: 510, y: 334 }, 'route uses size-specific approach offset');

  api.render();
  for (let i = 0; i < 600 && s1.state !== 'waiting'; i++) api.update(0.05);
  assert.equal(s1.state, 'waiting', 'boat sails player-plotted waypoints around island and finishes unloading');
  assert.equal(score, 1, 'cargo is scored after docking');
  assert.equal(api.level.docks[0].occupant, s1.id, 'boat occupies dock while waiting');

  // Keyboard sea-exit: select waiting empty boat, aim cursor to left sea edge, press Enter.
  key('n');
  assert.equal(api.selected(), 1, 'waiting empty boat is selectable');
  assert.match(statuses.at(-1), /empty/i);
  for (let i = 0; i < 11; i++) key('ArrowLeft');
  key('Enter');
  assert.equal(s1.state, 'sailing', 'sea-exit calls departDock cleanly');
  assert.equal(api.level.docks[0].occupant, null, 'berth occupant is cleared on departure');
  assert.ok(s1.path.at(-1).x <= 15, 'sea-exit ends beyond 15-unit edge threshold');
  for (let i = 0; i < 500 && api.get().some(s => s.id === 1); i++) api.update(0.05);
  assert.equal(api.get().some(s => s.id === 1), false, 'empty boat sails safely out of harbor');

  // 3. Single-pointer tap-only multi-waypoint routing around island to dock + sea exit.
  api.reset();
  api.stopSpawns();
  const s3 = makeShip(3, 700, 334, 0, 1);
  api.push(s3);
  tap(10, 700, 334);
  assert.equal(api.selected(), 3, 'single tap on boat selects it');

  // Tapping dock 1 directly through island is rejected.
  tap(11, 512, 334);
  assert.equal(s3.targetDock, null, 'tap on dock blocked by island is rejected');
  assert.match(statuses.at(-1), /blocked by land/i);

  // Tapping on land is rejected.
  tap(12, 580, 334);
  assert.match(statuses.at(-1), /Cannot place a waypoint on land/i);

  // Tap two waypoints around island, then tap dock 1.
  tap(13, 700, 230);
  tap(14, 460, 230);
  assert.equal(s3.path.length, 2, 'taps append open-water waypoints');
  tap(15, 512, 334);
  assert.equal(s3.targetDock, api.level.docks[0], 'tapping dock finishes player-plotted route');
  assert.equal(api.selected(), null);

  // Single-pointer sea-exit for empty boat.
  api.reset();
  api.stopSpawns();
  const s4 = makeShip(4, 300, 300, 0, 0);
  api.push(s4);
  tap(20, 300, 300);
  tap(21, 12, 300);
  assert.ok(s4.path.length >= 1 && s4.path.at(-1).x <= 15, 'tapping left sea edge routes empty boat out left edge');

  // 4. Mixed pointer and keyboard input:
  // 4a. Tap boat with pointer -> plot waypoint with keyboard -> finish dock with keyboard.
  api.reset();
  api.stopSpawns();
  const s5 = makeShip(5, 700, 334, 0, 1);
  api.push(s5);
  tap(30, 700, 334);
  assert.equal(api.selected(), 5);
  key('ArrowUp');
  key('ArrowUp');
  key('Enter');
  for (let i = 0; i < 5; i++) key('ArrowLeft');
  key('Enter');
  key('1');
  assert.equal(s5.targetDock, api.level.docks[0], 'tap-select + keyboard waypoints + keyboard dock works');

  // 4b. Select with keyboard -> tap waypoints with pointer -> finish dock with keyboard.
  api.reset();
  api.stopSpawns();
  const s6 = makeShip(6, 700, 334, 0, 1);
  api.push(s6);
  key('n');
  assert.equal(api.selected(), 6);
  tap(31, 700, 230);
  tap(32, 460, 230);
  assert.equal(s6.path.length, 2);
  key('1');
  assert.equal(s6.targetDock, api.level.docks[0], 'keyboard-select + pointer waypoints + keyboard dock works');

  // 4c. Select with keyboard -> keyboard waypoint -> tap dock with pointer.
  api.reset();
  api.stopSpawns();
  const s7 = makeShip(7, 300, 230, 0, 1);
  api.push(s7);
  key('n');
  key('ArrowRight');
  key('Enter');
  assert.equal(s7.path.length, 1);
  tap(33, 512, 334);
  assert.equal(s7.targetDock, api.level.docks[0], 'keyboard-select + keyboard waypoint + tap dock works');

  // 4d. Select with keyboard -> freehand pointer drag cleanly overrides and clears selection.
  api.reset();
  api.stopSpawns();
  const s8 = makeShip(8, 300, 300, 0, 1);
  api.push(s8);
  key('n');
  assert.equal(api.selected(), 8);
  ptr('pointerdown', 40, 300, 300);
  ptr('pointermove', 40, 380, 300);
  ptr('pointerup', 40, 380, 300);
  assert.equal(api.selected(), null, 'freehand drag clears keyboard selection');
  assert.equal(api.cursor(), null, 'freehand drag clears keyboard cursor');
  assert.ok(s8.path.length > 0, 'freehand drag path is preserved');

  game.destroy();

  // 5. Large/unchecked imported map dimensions start cleanly with zero grid allocation.
  const hugeLevelText = [
    'mapSize 1000000 1000000',
    'dockElement', '512 434', '0', '0', '1', '1', '0',
  ].join('\n');
  const startMs = Date.now();
  const hugeGame = createGame(canvas, { background: image, sprites: image, music: new Blob(), sounds: {}, levelText: hugeLevelText });
  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 500, `huge map initializes without grid work (${elapsedMs}ms)`);
  hugeGame.destroy();

  console.log('PASS: player-specified keyboard & tap waypoint routing, mixed pointer+keyboard input, drag preservation, and zero-grid startup');
} finally {
  await rm(dir, { recursive: true, force: true });
}
