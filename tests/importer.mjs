// Verify streaming decompression limits, entry caps, deduplication, and valid
// minimal IPA loading in importIpa.
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { strToU8, zipSync } from 'fflate';

const root = 'Payload/HarborMasterHD.app/';

function makePcmCaf(samples = [0, 1000, -1000, 0]) {
  const pcmBytes = samples.length * 2;
  const total = 8 + (12 + 32) + (12 + 4 + pcmBytes);
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  const putTag = (offset, tag) => {
    for (let i = 0; i < 4; i++) buf[offset + i] = tag.charCodeAt(i);
  };
  putTag(0, 'caff');
  view.setUint16(4, 1); // version
  view.setUint16(6, 0); // flags

  // desc chunk
  putTag(8, 'desc');
  view.setBigInt64(12, 32n);
  view.setFloat64(20, 22050); // sampleRate
  putTag(28, 'lpcm');
  view.setUint32(32, 2); // little-endian integer PCM
  view.setUint32(36, 2); // bytesPerPacket
  view.setUint32(40, 1); // framesPerPacket
  view.setUint32(44, 1); // channelsPerFrame
  view.setUint32(48, 16); // bitsPerChannel

  // data chunk
  const dataOffset = 52;
  putTag(dataOffset, 'data');
  view.setBigInt64(dataOffset + 4, BigInt(4 + pcmBytes));
  view.setUint32(dataOffset + 12, 0); // editCount
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(dataOffset + 16 + i * 2, samples[i], true);
  }
  return buf;
}

function spoofLocalHeaderOriginalSize(zipBytes, fakeSize) {
  const copy = new Uint8Array(zipBytes);
  const view = new DataView(copy.buffer);
  // Local file header starts with PK\x03\x04; uncompressed size is at offset 22.
  assert.equal(view.getUint32(0, true), 0x04034b50, 'expected local file header at offset 0');
  view.setUint32(22, fakeSize, true);
  return copy;
}

const temp = await mkdtemp(join(tmpdir(), 'harbor-importer-'));
try {
  const outfile = join(temp, 'importer.cjs');
  await build({
    entryPoints: [resolve('src/importer.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  const { importIpa } = await import(pathToFileURL(outfile).href);

  // Mock minimal browser image loader for ordinary PNGs used by decodeApplePng.
  const origImage = globalThis.Image;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  globalThis.Image = class {
    set src(value) {
      this._src = value;
      queueMicrotask(() => this.onload?.());
    }
  };
  URL.createObjectURL = () => 'blob:mock';
  URL.revokeObjectURL = () => {};

  try {
    // 1. High-ratio 64 MiB .lvl zip bomb must be rejected before reaching TextDecoder.decode.
    let decodeCalled = false;
    const origDecode = TextDecoder.prototype.decode;
    TextDecoder.prototype.decode = function (...args) {
      decodeCalled = true;
      return origDecode.apply(this, args);
    };
    try {
      const payload = new Uint8Array(64 * 1024 * 1024).fill(0x41);
      const bombZip = zipSync({ [`${root}hmhd0001.lvl`]: payload }, { level: 9 });
      assert.ok(bombZip.byteLength < 100 * 1024, 'crafted bomb archive is highly compressed');
      await assert.rejects(
        () => importIpa(new File([bombZip], 'bomb.ipa', { type: 'application/zip' })),
        /exceeds the maximum allowed size/,
        'oversized .lvl entry is rejected by header check before inflating',
      );
      assert.equal(decodeCalled, false, 'TextDecoder.decode must not be reached for oversized .lvl');

      // 2. Spoofed originalSize header must still be caught during streaming decompression.
      const spoofedBomb = spoofLocalHeaderOriginalSize(bombZip, 16);
      await assert.rejects(
        () => importIpa(new File([spoofedBomb], 'spoofed-bomb.ipa', { type: 'application/zip' })),
        /exceeds the maximum allowed size/,
        'spoofed originalSize header cannot bypass streaming byte limit',
      );
      assert.equal(decodeCalled, false, 'TextDecoder.decode must not be reached for spoofed bomb');
    } finally {
      TextDecoder.prototype.decode = origDecode;
    }

    // 3. Archive with 250 .caf entries must be rejected before missing-level check.
    const manyCafs = {};
    for (let i = 0; i < 250; i++) {
      manyCafs[`${root}sfx-${i}.caf`] = new Uint8Array([1, 2, 3, 4]);
    }
    const cafFloodZip = zipSync(manyCafs, { level: 9 });
    await assert.rejects(
      () => importIpa(new File([cafFloodZip], 'caf-flood.ipa', { type: 'application/zip' })),
      /too many sound files/,
      '250-entry .caf archive is rejected by entry cap before missing-level check',
    );

    // 4. Duplicate required single-file asset must be rejected.
    const duplicateZip = zipSync({
      [`${root}hmhd0001.lvl`]: strToU8('mapSize 1024 768\n'),
      'Payload/Other.app/HMHD0001.LVL': strToU8('mapSize 1024 768\n'),
    });
    await assert.rejects(
      () => importIpa(new File([duplicateZip], 'duplicate.ipa', { type: 'application/zip' })),
      /duplicate hmhd0001\.lvl/,
      'duplicate required single-file asset is rejected',
    );

    // 5. Cumulative uncompressed budget (>64 MiB across entries each under per-entry cap) must be rejected.
    const bigChunk = new Uint8Array(3 * 1024 * 1024).fill(0x42); // 3 MiB each (< 4 MiB per-.caf cap)
    const budgetEntries = {};
    for (let i = 0; i < 22; i++) { // 66 MiB total (> 64 MiB budget), 22 <= 64 count cap
      budgetEntries[`${root}big-${i}.caf`] = bigChunk;
    }
    const overBudgetZip = zipSync(budgetEntries, { level: 9 });
    await assert.rejects(
      () => importIpa(new File([overBudgetZip], 'over-budget.ipa', { type: 'application/zip' })),
      /maximum allowed uncompressed size/,
      'cumulative uncompressed byte budget is enforced across entries',
    );

    // 6. Non-ZIP input still produces the user-facing open error.
    await assert.rejects(
      () => importIpa(new File([strToU8('not a zip')], 'broken.ipa', { type: 'application/zip' })),
      /Could not open this IPA/,
      'non-ZIP input fails with Could not open this IPA',
    );

    // 7. Valid minimal IPA (including unrelated ignored files and a valid PCM .caf) succeeds.
    const pngBytes = new Uint8Array(await readFile(resolve('public/icon-512.png')));
    const validZip = zipSync({
      [`${root}HarborMasterHD`]: new Uint8Array(1024).fill(0xff), // unrelated executable, ignored
      [`${root}hmhd0001-texture.png`]: pngBytes,
      [`${root}spritesTexture.png`]: pngBytes,
      [`${root}hmhd0001.lvl`]: strToU8('mapSize 1024 768\n'),
      [`${root}HarborMasterSeagulls.mp3`]: new Uint8Array([0x49, 0x44, 0x33]),
      [`${root}horn.caf`]: makePcmCaf(),
    });
    const assets = await importIpa(new File([validZip], 'valid.ipa', { type: 'application/zip' }));
    assert.equal(assets.levelText, 'mapSize 1024 768\n');
    assert.ok(assets.background instanceof globalThis.Image);
    assert.ok(assets.sprites instanceof globalThis.Image);
    assert.equal(assets.music.type, 'audio/mpeg');
    assert.ok(assets.sounds.horn instanceof Blob);
    assert.equal(assets.sounds.horn.type, 'audio/wav');

    console.log('PASS: streaming IPA decompression limits, deduplication, .caf cap and valid import');
  } finally {
    globalThis.Image = origImage;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
