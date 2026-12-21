import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { deflateSync, strToU8, zipSync } from 'fflate';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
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

function applePng(width, height, pixels) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('CgBI'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(new Uint8Array(pixels))),
    pngChunk('IEND'),
  ];
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function syntheticCaf() {
  const desc = new Uint8Array(32);
  const dv = new DataView(desc.buffer);
  dv.setFloat64(0, 22050);
  for (let i = 0; i < 4; i++) desc[8 + i] = 'lpcm'.charCodeAt(i);
  dv.setUint32(12, 2); // little-endian
  dv.setUint32(24, 1); // mono
  dv.setUint32(28, 16); // 16-bit
  const pcm = new Uint8Array([0, 0, 1, 0, 2, 0, 3, 0]);
  const dataChunk = new Uint8Array(4 + pcm.length);
  dataChunk.set(pcm, 4);

  const header = new Uint8Array(8);
  for (let i = 0; i < 4; i++) header[i] = 'caff'.charCodeAt(i);

  const makeChunk = (tag, body) => {
    const out = new Uint8Array(12 + body.length);
    for (let i = 0; i < 4; i++) out[i] = tag.charCodeAt(i);
    new DataView(out.buffer).setBigInt64(4, BigInt(body.length));
    out.set(body, 12);
    return out;
  };
  const parts = [header, makeChunk('desc', desc), makeChunk('data', dataChunk)];
  const result = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let off = 0;
  for (const p of parts) { result.set(p, off); off += p.length; }
  return result;
}

function createFakeIndexedDb() {
  const stores = new Map();
  let failNextReadWrite = false;
  let readwriteTransactions = 0;

  const api = {
    stores,
    get readwriteTransactions() { return readwriteTransactions; },
    setFailNextReadWrite(flag) { failNextReadWrite = flag; },
    indexedDB: {
      open(_name, _version) {
        const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          const db = {
            objectStoreNames: { contains: name => stores.has(name) },
            createObjectStore(name) {
              if (!stores.has(name)) stores.set(name, new Map());
              return {};
            },
            close() {},
            transaction(storeName, mode) {
              if (mode === 'readwrite') readwriteTransactions += 1;
              const backing = stores.get(storeName);
              const staged = mode === 'readwrite' ? new Map(backing) : backing;
              const tx = {
                error: null,
                oncomplete: null,
                onerror: null,
                onabort: null,
                objectStore() {
                  return {
                    get(key) {
                      const getReq = { result: undefined, onsuccess: null, onerror: null };
                      queueMicrotask(() => {
                        getReq.result = staged.get(key);
                        getReq.onsuccess?.();
                      });
                      return getReq;
                    },
                    put(value, key) {
                      staged.set(key, value);
                      return {};
                    },
                    delete(key) {
                      staged.delete(key);
                      return {};
                    },
                  };
                },
              };
              queueMicrotask(() => {
                queueMicrotask(() => {
                  if (mode === 'readwrite' && failNextReadWrite) {
                    failNextReadWrite = false;
                    tx.error = new DOMException('Quota exceeded', 'QuotaExceededError');
                    tx.onabort?.();
                    return;
                  }
                  if (mode === 'readwrite') {
                    backing.clear();
                    for (const [k, v] of staged.entries()) backing.set(k, v);
                  }
                  tx.oncomplete?.();
                });
              });
              return tx;
            },
          };
          req.result = db;
          if (!stores.has('files')) req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
    },
  };
  return api;
}

const temp = await mkdtemp(join(tmpdir(), 'harbor-asset-bundle-'));
try {
  const pngOut = join(temp, 'png.cjs');
  const importerOut = join(temp, 'importer.cjs');
  const storeOut = join(temp, 'asset-store.cjs');
  await Promise.all([
    build({ entryPoints: [resolve('src/png.ts')], outfile: pngOut, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' }),
    build({ entryPoints: [resolve('src/importer.ts')], outfile: importerOut, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' }),
    build({ entryPoints: [resolve('src/asset-store.ts')], outfile: storeOut, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' }),
  ]);

  const { decodeApplePngBlob, loadImage } = await import(pathToFileURL(pngOut).href);
  const { ASSET_BUNDLE_VERSION, hydrateAssetBundle, importIpaWithBundle, isValidStoredAssetBundle } = await import(pathToFileURL(importerOut).href);
  const { ASSET_BUNDLE_KEY, SOURCE_ARCHIVE_KEY, deleteStoredBundle, readStoredAssets, storeAssetBundle } = await import(pathToFileURL(storeOut).href);

  let canvasCreations = 0;
  let failNextImageLoad = false;
  const revokedUrls = [];
  let urlCounter = 0;
  globalThis.URL.createObjectURL = () => `blob:test-${++urlCounter}`;
  globalThis.URL.revokeObjectURL = url => { revokedUrls.push(url); };
  globalThis.ImageData = class { constructor(data, width, height) { Object.assign(this, { data, width, height }); } };
  globalThis.Image = class {
    set src(value) {
      this._src = value;
      queueMicrotask(() => {
        if (failNextImageLoad) {
          failNextImageLoad = false;
          this.onerror?.(new Error('Simulated corrupt image'));
        } else {
          this.onload?.();
        }
      });
    }
  };
  globalThis.document = {
    createElement: tag => {
      if (tag === 'canvas') canvasCreations += 1;
      return {
        getContext: () => ({ putImageData: () => {} }),
        toBlob: cb => cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })),
      };
    },
  };

  // 1. decodeApplePngBlob + loadImage helpers
  const sampleApplePng = applePng(1, 1, [0, 0, 0, 255, 255]);
  const pngBlob = await decodeApplePngBlob(sampleApplePng);
  assert.ok(pngBlob instanceof Blob && pngBlob.type === 'image/png', 'decodeApplePngBlob returns an image/png Blob');
  const hydratedImg = await loadImage(pngBlob);
  assert.ok(hydratedImg instanceof globalThis.Image, 'loadImage returns an Image element');
  assert.equal(revokedUrls.length, 1, 'loadImage revokes object URL after loading');

  // 2. importIpa returns both hydrated assets and a valid versioned bundle
  const root = 'Payload/HarborMasterHD.app/';
  const zipBytes = zipSync({
    [`${root}hmhd0001-texture.png`]: sampleApplePng,
    [`${root}spritesTexture.png`]: sampleApplePng,
    [`${root}hmhd0001.lvl`]: strToU8('mapSize 1024 768\n'),
    [`${root}HarborMasterSeagulls.mp3`]: new Uint8Array([1, 2, 3, 4]),
    [`${root}horn.caf`]: syntheticCaf(),
  });
  const ipaFile = new File([zipBytes], 'harbor-hd-assets.zip', { type: 'application/zip' });
  const imported = await importIpaWithBundle(ipaFile);
  assert.equal(imported.bundle.version, ASSET_BUNDLE_VERSION, 'bundle uses current schema version');
  assert.equal(isValidStoredAssetBundle(imported.bundle), true, 'imported bundle passes validation');
  assert.ok(imported.bundle.background instanceof Blob && imported.bundle.sprites instanceof Blob);
  assert.ok(imported.bundle.music instanceof Blob && imported.bundle.music.type === 'audio/mpeg');
  assert.ok(imported.bundle.sounds.horn instanceof Blob && imported.bundle.sounds.horn.type === 'audio/wav');
  assert.equal(imported.assets.levelText, 'mapSize 1024 768\n');

  // 3. Schema validation rejects corrupt / outdated records
  assert.equal(isValidStoredAssetBundle(null), false);
  assert.equal(isValidStoredAssetBundle({ ...imported.bundle, version: ASSET_BUNDLE_VERSION + 1 }), false);
  assert.equal(isValidStoredAssetBundle({ ...imported.bundle, levelText: '' }), false);
  assert.equal(isValidStoredAssetBundle({ ...imported.bundle, background: new Blob([]) }), false);
  assert.equal(isValidStoredAssetBundle({ ...imported.bundle, sounds: [] }), false);
  assert.equal(isValidStoredAssetBundle({ ...imported.bundle, sounds: { bad: 'not-a-blob' } }), false);

  // 4. Legacy hd-ipa migration stores versioned bundle in one transaction while preserving hd-ipa
  const fakeIdb = createFakeIndexedDb();
  globalThis.indexedDB = fakeIdb.indexedDB;

  fakeIdb.stores.set('files', new Map([[SOURCE_ARCHIVE_KEY, ipaFile]]));
  const legacyRead = await readStoredAssets();
  assert.equal(legacyRead.bundle, undefined);
  assert.equal(legacyRead.source, ipaFile, 'legacy hd-ipa is detected on upgrade');

  const txBefore = fakeIdb.readwriteTransactions;
  await storeAssetBundle(imported.bundle);
  assert.equal(fakeIdb.readwriteTransactions - txBefore, 1, 'storeAssetBundle commits bundle in one transaction');
  assert.equal(fakeIdb.stores.get('files').get(SOURCE_ARCHIVE_KEY), ipaFile, 'hd-ipa is preserved as recoverable source after bundle commits');
  assert.equal(fakeIdb.stores.get('files').has(ASSET_BUNDLE_KEY), true, 'versioned hd-assets is stored');

  // Fresh import atomically writes both hd-assets and hd-ipa in one transaction
  fakeIdb.stores.set('files', new Map());
  const txImportBefore = fakeIdb.readwriteTransactions;
  await storeAssetBundle(imported.bundle, ipaFile);
  assert.equal(fakeIdb.readwriteTransactions - txImportBefore, 1, 'fresh import writes bundle and source archive in one transaction');
  assert.equal(fakeIdb.stores.get('files').get(SOURCE_ARCHIVE_KEY), ipaFile, 'fresh import stores recoverable hd-ipa');
  assert.equal(fakeIdb.stores.get('files').has(ASSET_BUNDLE_KEY), true, 'fresh import stores versioned hd-assets');

  // Returning visit regression check: hydrate without calling importIpa or canvas decoding
  const returningRead = await readStoredAssets();
  assert.ok(returningRead.bundle, 'returning read finds valid versioned bundle');
  assert.equal(returningRead.source, ipaFile, 'returning read retains recoverable hd-ipa');
  const canvasBefore = canvasCreations;
  const returningImportGuard = () => { throw new Error('importIpa must not be called on returning load'); };
  const samples = [];
  for (let i = 0; i < 25; i++) {
    const start = performance.now();
    const assets = returningRead.bundle
      ? await hydrateAssetBundle(returningRead.bundle)
      : returningImportGuard();
    samples.push(performance.now() - start);
    assert.equal(assets.levelText, 'mapSize 1024 768\n');
    assert.ok(assets.sounds.horn instanceof Blob);
  }
  samples.sort((a, b) => a - b);
  const medianMs = samples[Math.floor(samples.length / 2)];
  assert.equal(canvasCreations, canvasBefore, 'returning hydration never decodes Apple PNGs via canvas');
  assert.ok(medianMs < 10, `expected returning hydration median < 10 ms, got ${medianMs.toFixed(3)} ms`);

  // 5. Quota failure rolls back atomically and preserves previous hd-ipa
  fakeIdb.stores.set('files', new Map([[SOURCE_ARCHIVE_KEY, ipaFile]]));
  fakeIdb.setFailNextReadWrite(true);
  await assert.rejects(storeAssetBundle(imported.bundle, ipaFile));
  assert.equal(fakeIdb.stores.get('files').get(SOURCE_ARCHIVE_KEY), ipaFile, 'failed transaction preserves existing hd-ipa');
  assert.equal(fakeIdb.stores.get('files').has(ASSET_BUNDLE_KEY), false, 'failed transaction leaves no partial hd-assets');

  // 6. Schema version mismatch discards stale hd-assets while preserving hd-ipa for offline migration
  fakeIdb.stores.set('files', new Map([
    [ASSET_BUNDLE_KEY, { version: 999, levelText: 'stale' }],
    [SOURCE_ARCHIVE_KEY, ipaFile],
  ]));
  const mismatchRead = await readStoredAssets();
  assert.equal(mismatchRead.bundle, undefined, 'outdated schema bundle is rejected');
  assert.equal(mismatchRead.source, ipaFile, 'preserves hd-ipa for offline recovery when bundle schema mismatches');
  assert.equal(fakeIdb.stores.get('files').has(ASSET_BUNDLE_KEY), false, 'invalid bundle is discarded from IndexedDB');
  assert.equal(fakeIdb.stores.get('files').get(SOURCE_ARCHIVE_KEY), ipaFile, 'hd-ipa remains in IndexedDB after invalid bundle cleanup');

  const migrated = await importIpaWithBundle(mismatchRead.source);
  await storeAssetBundle(migrated.bundle);
  const postMigrationRead = await readStoredAssets();
  assert.equal(postMigrationRead.bundle?.version, ASSET_BUNDLE_VERSION, 'rebuilt bundle uses current schema version');
  assert.equal(postMigrationRead.source, ipaFile, 'hd-ipa remains preserved after version migration');

  // 7. Unreadable cached image discards only hd-assets and recovers offline from hd-ipa
  failNextImageLoad = true;
  await assert.rejects(hydrateAssetBundle(postMigrationRead.bundle), /Could not read game artwork/);
  await deleteStoredBundle();
  assert.equal(fakeIdb.stores.get('files').has(ASSET_BUNDLE_KEY), false, 'unreadable bundle is removed');
  assert.equal(fakeIdb.stores.get('files').get(SOURCE_ARCHIVE_KEY), ipaFile, 'hd-ipa survives unreadable bundle cleanup');
  const recovered = await importIpaWithBundle(postMigrationRead.source);
  await storeAssetBundle(recovered.bundle);
  const postRecoveryRead = await readStoredAssets();
  assert.ok(postRecoveryRead.bundle, 'rebuilt bundle is valid after offline recovery');
  assert.equal(postRecoveryRead.source, ipaFile, 'hd-ipa remains intact after offline recovery');

  console.log(`PASS: versioned asset bundle storage, recoverable source retention, and offline recovery (${medianMs.toFixed(3)} ms median)`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
