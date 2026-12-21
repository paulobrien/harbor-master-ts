// Synthetic checks that HTMLCanvasElement-shaped texture assets render across all 7 draw paths.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'harbor-canvas-textures-'));
try {
  let source = (await readFile('src/game.ts', 'utf8')).replace(/\r\n/g, '\n');
  const marker = '  reset();\n  render();\n  return {';
  assert.ok(source.includes(marker));
  source = source.replace(marker, `  reset();\n  render();\n  (globalThis as any).__canvasRenderTest = {level, update, render, pushShip:(s:any)=>ships.push(s)};\n  return {`);
  const output = join(dir, 'game.cjs');
  await build({
    stdin: { contents: source, sourcefile: 'game.ts', resolveDir: resolve('src'), loader: 'ts' },
    outfile: output,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  const { createGame } = await import(pathToFileURL(output).href);

  const draws = [];
  const context = new Proxy(
    { drawImage(...args) { draws.push(args); } },
    { get: (target, name) => (name in target ? target[name] : () => {}), set: () => true },
  );
  const events = {};
  const canvas = {
    style: {},
    getContext: () => context,
    addEventListener(name, handler) { events[name] = handler; },
    removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1024, height: 768 }),
    setPointerCapture() {},
    hasPointerCapture() { return false; },
    releasePointerCapture() {},
  };
  const background = { width: 1024, height: 768 };
  const sprites = { width: 512, height: 512 };
  const levelText = 'mapSize 1024 768\ndockElement\n900 700\n0\n0\n1\n1\n0\n';
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  const game = createGame(canvas, { background, sprites, music: new Blob(), sounds: {}, levelText }, {});
  const test = globalThis.__canvasRenderTest;

  const moving = {
    id: 1, x: 200, y: 200, angle: 0, speed: 40, size: 0, cargoType: 0, cargo: 1,
    state: 'sailing', path: [], dock: null, unloadTime: 0, entered: true, warning: true,
  };
  const arriving = {
    id: 2, x: 400, y: 400, angle: 0, speed: 30, size: 0, cargoType: 0, cargo: 1,
    state: 'sailing', path: [], dock: null, unloadTime: 0, entered: false, spawnElapsed: 0.5,
  };
  test.pushShip(moving);
  test.pushShip(arriving);

  // Trigger wake segment and route flash before rendering.
  game.start();
  test.update(0.16);
  events.pointerdown({ pointerId: 1, clientX: 200, clientY: 200, preventDefault() {} });
  moving.warning = true;

  draws.length = 0;
  test.render();

  assert.ok(draws.some(args => args[0] === background && args[3] === 1024 && args[4] === 768), 'background canvas draws');
  assert.ok(draws.some(args => args[0] === sprites && args[1] === 146 && args[2] === 22 && args[3] === 29 && args[4] === 22), 'wake sprite draws from canvas');
  assert.ok(draws.some(args => args[0] === sprites && args[1] === 0 && args[2] === 96 && args[3] === 32 && args[4] === 32), 'route flash sprite draws from canvas');
  assert.ok(draws.some(args => args[0] === sprites && args[1] === 0 && args[2] === 64 && args[3] === 37 && args[4] === 32), 'warning sprite draws from canvas');
  assert.ok(draws.some(args => args[0] === sprites && args[1] === 34 && args[2] === 36 && args[3] === 37 && args[4] === 27), 'arrival arrow sprite draws from canvas');
  assert.ok(draws.some(args => args[0] === sprites && args[1] === 0 && args[3] === 32 && args[4] === 16), 'hull sprite draws from canvas');
  assert.ok(draws.some(args => args[0] === sprites && args[1] === 0 && args[2] === 32 && args[3] === 16 && args[4] === 16), 'cargo sprite draws from canvas');

  // Verify zero-sized canvas assets fall back cleanly without calling drawImage.
  background.width = 0;
  sprites.width = 0;
  sprites.height = 0;
  draws.length = 0;
  test.render();
  assert.equal(draws.length, 0, 'zero-sized canvas textures use vector fallbacks instead of drawImage');

  game.destroy();
  console.log('PASS: HTMLCanvasElement-shaped textures render across all draw paths and respect dimension guards');
} finally {
  await rm(dir, { recursive: true, force: true });
}
