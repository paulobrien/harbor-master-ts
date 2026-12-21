import { expect, test } from '@playwright/test';
import { deflateSync, strToU8, zipSync } from 'fflate';
import { syntheticGame, syntheticLevel } from './fixtures';

function pngChunk(type: string, data: Uint8Array = new Uint8Array()): Uint8Array {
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

function makeSyntheticCgbiPng(width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[12] = 0;
  const rowLength = 1 + width * 4;
  const raw = new Uint8Array(rowLength * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowLength;
    raw[rowStart] = 1; // PNG Sub filter
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 4;
      raw[p] = (x + y) & 255;
      raw[p + 1] = (x ^ y) & 255;
      raw[p + 2] = (y * 3) & 255;
      raw[p + 3] = 255;
    }
  }
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('CgBI'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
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

function makeSyntheticCaf(byteLength: number): Uint8Array {
  const desc = new Uint8Array(32);
  const dv = new DataView(desc.buffer);
  dv.setFloat64(0, 22050);
  desc.set(strToU8('lpcm'), 8);
  dv.setUint32(12, 0);
  dv.setUint32(24, 1);
  dv.setUint32(28, 16);
  const dataBody = new Uint8Array(4 + byteLength);
  for (let i = 4; i < dataBody.length; i++) dataBody[i] = i & 255;

  const chunk = (tag: string, body: Uint8Array) => {
    const out = new Uint8Array(12 + body.length);
    out.set(strToU8(tag), 0);
    new DataView(out.buffer).setBigInt64(4, BigInt(body.length));
    out.set(body, 12);
    return out;
  };
  const header = new Uint8Array([99, 97, 102, 102, 0, 1, 0, 0]);
  const c1 = chunk('desc', desc);
  const c2 = chunk('data', dataBody);
  const out = new Uint8Array(header.length + c1.length + c2.length);
  out.set(header, 0);
  out.set(c1, header.length);
  out.set(c2, header.length + c1.length);
  return out;
}

function makeLargeSyntheticIpa(): Buffer {
  const root = 'Payload/HarborMasterHD.app/';
  const texture = makeSyntheticCgbiPng(1024, 1024);
  const caf = makeSyntheticCaf(2 * 1024 * 1024);
  const music = new Uint8Array(15 * 1024 * 1024);
  for (let i = 0; i < music.length; i += 4096) music[i] = (i >>> 12) & 255;
  return Buffer.from(zipSync({
    [`${root}hmhd0001-texture.png`]: [texture, { level: 0 }],
    [`${root}spritesTexture.png`]: [texture, { level: 0 }],
    [`${root}hmhd0001.lvl`]: strToU8(syntheticLevel),
    [`${root}HarborMasterSeagulls.mp3`]: [music, { level: 0 }],
    [`${root}horn.caf`]: [caf, { level: 0 }],
    [`${root}bell.caf`]: [caf, { level: 0 }],
  }));
}

test('a keyboard user can import game files when no bundle is available', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  const addFiles = page.getByRole('button', { name: /Add game files/ });
  await expect(addFiles).toBeVisible();
  await addFiles.focus();
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press('Enter');
  await (await chooser).setFiles({ name: 'synthetic.ipa', mimeType: 'application/zip', buffer: syntheticGame() });
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();
});

test('a failed replacement preserves the existing files and paused shift', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'Back to harbor' }).click();
  await expect(page.getByRole('button', { name: /Continue shift/ })).toBeVisible();

  const change = page.getByRole('button', { name: 'Choose a different game file' });
  await expect(change).toBeVisible();
  let chooser = page.waitForEvent('filechooser');
  await change.click();
  await (await chooser).setFiles({ name: 'broken.ipa', mimeType: 'application/zip', buffer: Buffer.from('not a zip') });
  await expect(page.getByRole('status').first()).toContainText('Could not open this IPA');
  await expect(page.getByRole('button', { name: /Continue shift/ })).toBeVisible();
  chooser = page.waitForEvent('filechooser');
  await change.click();
  await (await chooser).setFiles({ name: 'bad.ipa', mimeType: 'application/zip', buffer: syntheticGame('not a valid level') });
  await expect(page.getByRole('status').first()).toContainText('does not contain any docks');
  await expect(page.getByRole('button', { name: /Continue shift/ })).toBeVisible();
  await page.unroute('**/game/harbor-hd-assets.zip');
  await page.reload();
  await page.getByRole('button', { name: /Continue shift/ }).click();
  await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
});

test('offloads large IPA decompression to a Web Worker without stalling the main thread', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'Event-loop stall benchmark runs on desktop');
  let workersCreated = 0;
  page.on('worker', worker => {
    if (/\/assets\/importer-worker-[^/]+\.js$/.test(new URL(worker.url()).pathname)) {
      workersCreated++;
    }
  });
  const largeIpa = makeLargeSyntheticIpa();
  expect(largeIpa.byteLength).toBeGreaterThan(18 * 1024 * 1024);

  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200,
    contentType: 'application/zip',
    body: largeIpa,
  }));
  await page.addInitScript(() => {
    const win = window as unknown as {
      __lagSamples: number[];
      __lagTimer: number;
      __longTasks: number[];
    };
    win.__lagSamples = [];
    win.__longTasks = [];
    if (typeof PerformanceObserver !== 'undefined') {
      const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) win.__longTasks.push(entry.duration);
      });
      try { observer.observe({ type: 'longtask', buffered: true }); } catch { /* ignore unsupported */ }
    }
    let last = performance.now();
    win.__lagTimer = window.setInterval(() => {
      const now = performance.now();
      win.__lagSamples.push(Math.max(0, now - last - 5));
      last = now;
    }, 5);
  });

  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible({ timeout: 20_000 });

  const stats = await page.evaluate(() => {
    const win = window as unknown as {
      __lagSamples: number[];
      __lagTimer: number;
      __longTasks: number[];
    };
    window.clearInterval(win.__lagTimer);
    const sorted = [...win.__lagSamples].sort((a, b) => a - b);
    const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0;
    return { count: sorted.length, median, p95, longTasks: win.__longTasks };
  });

  expect(workersCreated).toBeGreaterThan(0);
  expect(stats.count).toBeGreaterThan(5);
  expect(stats.median).toBeLessThan(25);
  expect(stats.p95).toBeLessThan(50);

  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
});

test('falls back to main-thread import when the worker script fails to load during a delayed file read', async ({ page }) => {
  await page.addInitScript(() => {
    const origArrayBuffer = Blob.prototype.arrayBuffer;
    let delayedOnce = false;
    Blob.prototype.arrayBuffer = function (...args) {
      if (!delayedOnce && this instanceof File) {
        delayedOnce = true;
        return new Promise((resolve, reject) => {
          window.setTimeout(() => {
            origArrayBuffer.apply(this, args).then(resolve, reject);
          }, 150);
        });
      }
      return origArrayBuffer.apply(this, args);
    };
  });
  await page.route('**/assets/importer-worker-*.js', route => route.abort('failed'));
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();
  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
});
