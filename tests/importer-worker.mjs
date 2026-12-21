import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { deflateSync, strToU8, zipSync } from 'fflate';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function pngChunk(type, data = new Uint8Array()) {
  const bytes = new Uint8Array(data.length + 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) bytes[4 + i] = type.charCodeAt(i);
  bytes.set(data, 8);
  let crc = 0xffffffff;
  for (const byte of bytes.subarray(4, data.length + 8)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  view.setUint32(data.length + 8, (crc ^ 0xffffffff) >>> 0);
  return bytes;
}

function makePng(width, height, pixels, { apple = true, interlace = 0, colour = 6 } = {}) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colour;
  ihdr[12] = interlace;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  if (apple) parts.push(pngChunk('CgBI'));
  parts.push(pngChunk('IHDR', ihdr));
  parts.push(pngChunk('IDAT', deflateSync(new Uint8Array(pixels))));
  parts.push(pngChunk('IEND'));
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function makeCaf(samplesBigEndian) {
  const desc = new Uint8Array(32);
  const dv = new DataView(desc.buffer);
  dv.setFloat64(0, 22050);
  desc.set(strToU8('lpcm'), 8);
  dv.setUint32(12, 0); // big-endian 16-bit integer PCM
  dv.setUint32(24, 1); // channels
  dv.setUint32(28, 16); // bits per channel
  const dataBody = new Uint8Array(4 + samplesBigEndian.length);
  dataBody.set(samplesBigEndian, 4);

  const chunk = (tag, body) => {
    const out = new Uint8Array(12 + body.length);
    out.set(strToU8(tag), 0);
    new DataView(out.buffer).setBigInt64(4, BigInt(body.length));
    out.set(body, 12);
    return out;
  };
  const header = new Uint8Array([99, 97, 102, 102, 0, 1, 0, 0]); // caff v1
  const c1 = chunk('desc', desc);
  const c2 = chunk('data', dataBody);
  const out = new Uint8Array(header.length + c1.length + c2.length);
  out.set(header, 0);
  out.set(c1, header.length);
  out.set(c2, header.length + c1.length);
  return out;
}

function makeSyntheticIpa({ omit } = {}) {
  const root = 'Payload/HarborMasterHD.app/';
  const cgbi = makePng(2, 1, [0, 32, 64, 128, 128, 0, 0, 0, 0], { apple: true });
  const standard = makePng(1, 1, [0, 255, 0, 0, 255], { apple: false });
  const entries = {
    [`${root}hmhd0001-texture.png`]: cgbi,
    [`${root}spritesTexture.png`]: [standard, { level: 0 }],
    [`${root}hmhd0001.lvl`]: strToU8('mapSize 1024 768\n'),
    [`${root}HarborMasterSeagulls.mp3`]: [new Uint8Array([1, 2, 3, 4]), { level: 0 }],
    [`${root}horn.caf`]: makeCaf(new Uint8Array([0x12, 0x34, 0x56, 0x78])),
    [`${root}unsupported.caf`]: strToU8('not a caf'),
    [`${root}ignored.bin`]: new Uint8Array(1024),
  };
  if (omit) delete entries[`${root}${omit}`];
  return zipSync(entries);
}

const temp = await mkdtemp(join(tmpdir(), 'harbor-importer-worker-'));
try {
  const coreOut = join(temp, 'importer-core.mjs');
  const pngOut = join(temp, 'png.mjs');
  const importerOut = join(temp, 'importer.mjs');
  await Promise.all([
    build({ entryPoints: [resolve('src/importer-core.ts')], outfile: coreOut, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' }),
    build({ entryPoints: [resolve('src/png.ts')], outfile: pngOut, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' }),
    build({ entryPoints: [resolve('src/importer.ts')], outfile: importerOut, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' }),
  ]);

  const { extractIpaArchive, collectTransferables, pcmCafToWavBytes } = await import(pathToFileURL(coreOut).href);
  const { decodeApplePngData } = await import(pathToFileURL(pngOut).href);
  const { importIpa } = await import(pathToFileURL(importerOut).href);

  // 1. Pure decodeApplePngData tests
  const cgbiDecoded = decodeApplePngData(makePng(2, 1, [0, 32, 64, 128, 128, 0, 0, 0, 0], { apple: true }));
  assert.equal(cgbiDecoded.kind, 'rgba');
  assert.equal(cgbiDecoded.width, 2);
  assert.equal(cgbiDecoded.height, 1);
  assert.deepEqual([...cgbiDecoded.rgba], [255, 128, 64, 128, 0, 0, 0, 0]);

  const stdPng = makePng(1, 1, [0, 255, 0, 0, 255], { apple: false });
  const padded = new Uint8Array(stdPng.length + 10);
  padded.set(stdPng, 5);
  const sliced = padded.subarray(5, 5 + stdPng.length);
  const stdDecoded = decodeApplePngData(sliced);
  assert.equal(stdDecoded.kind, 'png');
  assert.equal(stdDecoded.bytes.byteOffset, 0, 'passthrough PNG owns its own ArrayBuffer');
  assert.equal(stdDecoded.bytes.byteLength, stdDecoded.bytes.buffer.byteLength);
  assert.notEqual(stdDecoded.bytes.buffer, padded.buffer);

  // 2. extractIpaArchive & collectTransferables tests
  const ipaBytes = makeSyntheticIpa();
  const ipaBuf = ipaBytes.buffer.slice(ipaBytes.byteOffset, ipaBytes.byteOffset + ipaBytes.byteLength);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  let extracted;
  try {
    extracted = await extractIpaArchive(ipaBuf);
  } finally {
    console.warn = origWarn;
  }

  assert.equal(extracted.levelText, 'mapSize 1024 768\n');
  assert.equal(extracted.background.kind, 'rgba');
  assert.equal(extracted.sprites.kind, 'png');
  assert.deepEqual([...extracted.music], [1, 2, 3, 4]);
  assert.ok(extracted.sounds.horn instanceof Uint8Array);
  assert.equal(String.fromCharCode(...extracted.sounds.horn.subarray(0, 4)), 'RIFF');
  assert.deepEqual([...extracted.sounds.horn.subarray(44)], [0x34, 0x12, 0x78, 0x56], 'big-endian CAF PCM becomes little-endian WAV PCM');
  assert.equal(extracted.sounds.unsupported, undefined, 'unsupported CAF is skipped');
  assert.equal(warnings.length, 1, 'unsupported CAF logs a warning');

  const transfers = collectTransferables(extracted);
  assert.equal(transfers.length, 4, 'background, sprites, music, and horn WAV buffers are all transferred');
  assert.equal(new Set(transfers).size, transfers.length, 'transfer list contains no duplicate ArrayBuffers');
  assert.ok(!transfers.includes(ipaBuf), 'transfer list never includes the source ZIP ArrayBuffer');

  // Validation errors
  await assert.rejects(
    extractIpaArchive(strToU8('not a zip').buffer),
    /Could not open this IPA\. Please select the original Harbor Master HD IPA\./,
  );
  const missingLvl = makeSyntheticIpa({ omit: 'hmhd0001.lvl' });
  await assert.rejects(
    extractIpaArchive(missingLvl.buffer.slice(missingLvl.byteOffset, missingLvl.byteOffset + missingLvl.byteLength)),
    /This IPA is missing hmhd0001\.lvl\. Please choose Harbor Master HD 2\.0\.1\./,
  );
  assert.throws(() => pcmCafToWavBytes(strToU8('bad')), /Not a CAF file/);

  // 3. importIpa DOM mocks + Worker & fallback behavior
  globalThis.ImageData = class { constructor(data, width, height) { Object.assign(this, { data, width, height }); } };
  globalThis.Image = class { set src(_value) { queueMicrotask(() => this.onload()); } };
  globalThis.document = {
    createElement: () => ({
      getContext: () => ({ putImageData: () => {} }),
      toBlob: callback => callback(new Blob(['synthetic'], { type: 'image/png' })),
    }),
  };

  // Size limit check
  const hugeFile = { size: 120 * 1024 * 1024 + 1, arrayBuffer: async () => new ArrayBuffer(0) };
  await assert.rejects(importIpa(hugeFile), /This file is too large to be a supported game IPA\./);

  const makeFile = () => new File([ipaBytes], 'synthetic.ipa', { type: 'application/zip' });

  // 3a. Worker undefined -> transparent main-thread fallback
  delete globalThis.Worker;
  console.warn = () => {};
  try {
    const assetsFallback = await importIpa(makeFile());
    assert.equal(assetsFallback.levelText, 'mapSize 1024 768\n');
    assert.ok(assetsFallback.music instanceof Blob);
    assert.ok(assetsFallback.sounds.horn instanceof Blob);

    // 3b. Worker constructor throws -> transparent main-thread fallback
    globalThis.Worker = class { constructor() { throw new Error('Worker blocked'); } };
    const assetsCtorFallback = await importIpa(makeFile());
    assert.equal(assetsCtorFallback.levelText, 'mapSize 1024 768\n');

    // 3c. Worker emits error event -> terminates and falls back to main thread
    let terminatedOnError = false;
    let prevented = false;
    globalThis.Worker = class {
      postMessage() {
        queueMicrotask(() => this.onerror?.({ preventDefault() { prevented = true; } }));
      }
      terminate() { terminatedOnError = true; }
    };
    const assetsErrFallback = await importIpa(makeFile());
    assert.equal(assetsErrFallback.levelText, 'mapSize 1024 768\n');
    assert.equal(terminatedOnError, true, 'worker is terminated after startup error');
    assert.equal(prevented, true, 'worker error default is prevented during fallback');

    // 3d. Worker succeeds with Transferable input and output
    let postedTransfers = null;
    let terminatedOnSuccess = false;
    globalThis.Worker = class {
      postMessage(msg, transfer) {
        postedTransfers = transfer;
        extractIpaArchive(msg.buffer).then(result => {
          this.onmessage?.({ data: { ok: true, result } });
        });
      }
      terminate() { terminatedOnSuccess = true; }
    };
    const assetsWorker = await importIpa(makeFile());
    assert.equal(assetsWorker.levelText, 'mapSize 1024 768\n');
    assert.equal(postedTransfers?.length, 1, 'archive ArrayBuffer is sent via Transferable list');
    assert.ok(postedTransfers[0] instanceof ArrayBuffer);
    assert.equal(terminatedOnSuccess, true, 'worker is terminated after successful import');

    // 3e. Worker returns domain error -> propagates directly without fallback
    let terminatedOnDomainError = false;
    globalThis.Worker = class {
      postMessage() {
        queueMicrotask(() => this.onmessage?.({ data: { ok: false, error: 'This IPA is missing hmhd0001.lvl. Please choose Harbor Master HD 2.0.1.' } }));
      }
      terminate() { terminatedOnDomainError = true; }
    };
    await assert.rejects(
      importIpa(makeFile()),
      /This IPA is missing hmhd0001\.lvl\. Please choose Harbor Master HD 2\.0\.1\./,
    );
    assert.equal(terminatedOnDomainError, true, 'worker is terminated after domain error');
  } finally {
    console.warn = origWarn;
    delete globalThis.Worker;
  }

  console.log('PASS: Web Worker IPA extraction, Transferables, error propagation, and main-thread fallback');
} finally {
  await rm(temp, { recursive: true, force: true });
}
