import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { deflateSync, strToU8, zipSync, zlibSync } from 'fflate';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

function makePng(width, height, pixels, { apple = true } = {}) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  if (apple) parts.push(pngChunk('CgBI'));
  parts.push(pngChunk('IHDR', ihdr));
  parts.push(pngChunk('IDAT', (apple ? deflateSync : zlibSync)(new Uint8Array(pixels))));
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

function makeSyntheticIpa() {
  const root = 'Payload/HarborMasterHD.app/';
  const cgbi = makePng(2, 1, [0, 32, 64, 128, 128, 0, 0, 0, 0], { apple: true });
  const standard = makePng(1, 1, [0, 255, 0, 0, 255], { apple: false });
  const entries = {
    [`${root}hmhd0001-texture.png`]: cgbi,
    [`${root}spritesTexture.png`]: [standard, { level: 0 }],
    [`${root}hmhd0001.lvl`]: strToU8('mapSize 1024 768\n'),
    [`${root}HarborMasterSeagulls.mp3`]: [new Uint8Array([1, 2, 3, 4]), { level: 0 }],
    [`${root}horn.caf`]: makeCaf(new Uint8Array([0x12, 0x34, 0x56, 0x78])),
  };
  return zipSync(entries);
}

const temp = await mkdtemp(join(tmpdir(), 'harbor-importer-worker-'));
try {
  const outfile = join(temp, 'importer.mjs');
  await build({
    stdin: {
      contents: "import './importer-worker'; export { importIpa, importIpaWithBundle } from './importer';",
      resolveDir: join(process.cwd(), 'src'),
    },
    outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
  });
  globalThis.self = {};
  const { importIpa, importIpaWithBundle } = await import(pathToFileURL(outfile).href);
  const file = new File([makeSyntheticIpa()], 'synthetic.ipa');
  let reads = 0;
  file.arrayBuffer = () => {
    reads++;
    return File.prototype.arrayBuffer.call(file);
  };
  let painted;
  globalThis.ImageData = class { constructor(data) { this.data = data; } };
  globalThis.Image = class { set src(_value) { queueMicrotask(() => this.onload()); } };
  globalThis.document = {
    createElement: () => ({ getContext: () => ({ putImageData: image => { painted = image.data; } }) }),
  };

  // Exercise both real handlers with a structured clone at each boundary.
  let terminated = 0, transfers, input;
  class TestWorker {
    postMessage(value) {
      input = value;
      self.postMessage = (message, transfer) => {
        transfers = transfer;
        const data = structuredClone(message, { transfer });
        queueMicrotask(() => this.onmessage({ data }));
      };
      void self.onmessage({ data: structuredClone(value) });
    }
    terminate() { terminated++; }
  }
  globalThis.Worker = TestWorker;
  const { assets, bundle } = await importIpaWithBundle(file);
  assert.equal(input, file, 'the worker receives the immutable archive');
  assert.equal(reads, 0);
  assert.equal(terminated, 1);
  assert.equal(transfers.length, 1, 'only the Apple texture needs an explicit transfer');
  assert.equal(transfers[0].byteLength, 0, 'the source pixel buffer is detached');
  assert.deepEqual([...painted], [255, 128, 64, 128, 0, 0, 0, 0]);
  assert.equal(painted, bundle.background.rgba);
  assert.ok(assets.sprites instanceof Image);
  assert.equal(bundle.sprites.type, 'image/png');
  assert.deepEqual([...new Uint8Array(await assets.music.arrayBuffer())], [1, 2, 3, 4]);
  const wav = new Uint8Array(await assets.sounds.horn.arrayBuffer());
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), 'RIFF');
  assert.deepEqual([...wav.subarray(44)], [0x34, 0x12, 0x78, 0x56]);

  const broken = new File(['broken'], 'broken.ipa');
  broken.arrayBuffer = () => { throw new Error('invalid files must not be retried'); };
  await assert.rejects(importIpa(broken), /Could not open this IPA/);
  assert.equal(terminated, 2);

  async function expectFallback(WorkerClass) {
    globalThis.Worker = WorkerClass;
    reads = terminated = 0;
    const fallback = await importIpaWithBundle(file);
    assert.equal(fallback.assets.levelText, assets.levelText);
    assert.deepEqual(fallback.bundle.background, bundle.background);
    assert.equal(reads, 1, 'one fallback read');
    assert.equal(terminated, WorkerClass?.prototype instanceof TestWorker ? 1 : 0);
  }
  await expectFallback(undefined);
  await expectFallback(class { constructor() { throw new Error('blocked'); } });
  await expectFallback(class extends TestWorker { postMessage() { throw new Error('clone failed'); } });
  await expectFallback(class extends TestWorker { postMessage() { this.onmessageerror(); } });
  await expectFallback(class extends TestWorker {
    postMessage(value) {
      self.postMessage = data => {
        if (data?.ok) throw new Error('pixel transfer failed');
        this.onmessage({ data });
      };
      void self.onmessage({ data: structuredClone(value) });
    }
  });
  let prevented = false;
  await expectFallback(class extends TestWorker {
    constructor() {
      super();
      queueMicrotask(() => this.onerror({ preventDefault() { prevented = true; } }));
    }
    postMessage() {}
  });
  assert.equal(prevented, true);

  const originalTimer = globalThis.setTimeout;
  try {
    globalThis.setTimeout = callback => queueMicrotask(callback);
    await expectFallback(class extends TestWorker { postMessage() {} });
  } finally {
    globalThis.setTimeout = originalTimer;
  }
  delete globalThis.Worker;
  await assert.rejects(importIpa({ size: 120 * 1024 * 1024 + 1 }), /too large/);
  console.log('PASS: worker pixel transfers, WAV conversion, startup races, termination and single-read fallback');
} finally {
  await rm(temp, { recursive: true, force: true });
}
