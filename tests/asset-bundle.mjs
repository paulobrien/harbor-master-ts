import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const temp = await mkdtemp(join(tmpdir(), 'harbor-assets-'));
try {
  const outfile = join(temp, 'assets.mjs');
  await build({
    stdin: {
      contents: "export * from './asset-store'; export * from './importer';",
      resolveDir: join(process.cwd(), 'src'),
    },
    outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
  });
  const { ASSET_BUNDLE_VERSION, isValidStoredAssetBundle, hydrateAssetBundle } = await import(pathToFileURL(outfile).href);
  const pixel = { width: 1, height: 1, rgba: new Uint8ClampedArray([2, 3, 4, 255]) };
  const bundle = {
    version: ASSET_BUNDLE_VERSION,
    levelText: 'mapSize 1024 768',
    background: pixel,
    sprites: new Blob(['ordinary image'], { type: 'image/png' }),
    music: new Blob(['music'], { type: 'audio/mpeg' }),
    sounds: { horn: new Blob(['horn'], { type: 'audio/wav' }) },
  };
  assert.ok(isValidStoredAssetBundle(structuredClone(bundle)));
  assert.equal(isValidStoredAssetBundle(null), false);
  for (const change of [
    { version: ASSET_BUNDLE_VERSION + 1 }, { levelText: '' }, { background: new Blob([]) },
    { background: { ...pixel, width: 2 } }, { sprites: { ...pixel, height: -1 } },
    { sprites: { ...pixel, rgba: new Uint8Array(4) } }, { music: null },
    { sounds: [] }, { sounds: { horn: 'bad' } }, { sounds: new Blob(['invalid']) },
  ]) assert.equal(isValidStoredAssetBundle({ ...bundle, ...change }), false);

  let painted;
  globalThis.ImageData = class { constructor(data) { this.data = data; } };
  globalThis.document = { createElement: () => ({
    getContext: () => ({ putImageData(image) { painted = image.data; } }),
  }) };
  globalThis.Image = class { set src(value) { queueMicrotask(() => this.onload()); } };
  const game = await hydrateAssetBundle(structuredClone(bundle));
  assert.deepEqual(painted, pixel.rgba);
  assert.equal(game.background.width, 1);
  assert.ok(game.sprites instanceof Image);
  assert.equal(await game.sounds.horn.text(), 'horn');
  console.log('PASS: versioned asset validation and direct hydration of cached pixels, PNGs and audio');
} finally {
  await rm(temp, { recursive: true, force: true });
}
