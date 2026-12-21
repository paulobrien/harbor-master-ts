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
    [`${root}HarborMasterSeagulls.mp3`]: music,
    [`${root}horn.caf`]: caf,
    [`${root}bell.caf`]: caf,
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

test('a worker prepares large Apple textures and audio once, then launches from the cache', async ({ page }) => {
  const workers: string[] = [];
  page.on('worker', worker => workers.push(worker.url()));
  let downloads = 0;
  const largeIpa = makeLargeSyntheticIpa();
  await page.route('**/game/harbor-hd-assets.zip', route => {
    downloads++;
    return route.fulfill({ contentType: 'application/zip', body: largeIpa });
  });
  await page.addInitScript(() => {
    File.prototype.arrayBuffer = async () => { throw new Error('Unexpected main-thread archive read'); };
  });
  await page.goto('/');
  const play = page.getByRole('button', { name: /Play Treasure Island/ });
  await expect(play).toBeEnabled({ timeout: 20_000 });
  expect(workers).toHaveLength(1);
  expect(workers[0]).toMatch(/\/assets\/importer-worker-[^/]+\.js$/);

  await expect.poll(() => page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('harbor-master-standalone', 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = db.transaction('files').objectStore('files').get('hd-assets');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const bundle = request.result;
        resolve(bundle && {
          background: bundle.background.rgba?.byteLength,
          sprites: bundle.sprites.rgba?.byteLength,
          music: bundle.music.size,
          horn: bundle.sounds.horn?.type,
          bell: bundle.sounds.bell?.size,
        });
      };
      db.close();
    };
  }))).toEqual({
    background: 1024 * 1024 * 4, sprites: 1024 * 1024 * 4,
    music: 15 * 1024 * 1024, horn: 'audio/wav', bell: 2 * 1024 * 1024 + 44,
  });
  await page.reload();
  await play.click();
  await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
  expect(workers).toHaveLength(1);
  expect(downloads).toBe(1);
});

test.describe('blocked worker script', () => {
  test.use({ serviceWorkers: 'block' });

  test('an immediate startup failure falls back to one delayed read', async ({ page }) => {
    await page.addInitScript(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function () {
        const body = document.body;
        body.dataset.reads = String(Number(body.dataset.reads ?? 0) + 1);
        await new Promise<void>(resolve => window.addEventListener('allow-read', () => resolve(), { once: true }));
        return read.call(this);
      };
    });
    let blocked = 0;
    await page.route('**/assets/importer-worker-*.js', route => {
      blocked++;
      return route.abort('failed');
    });
    await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
      contentType: 'application/zip', body: syntheticGame(),
    }));
    await page.goto('/');
    const body = page.locator('body');
    await expect(body).toHaveAttribute('data-reads', '1');
    expect(blocked).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new Event('allow-read')));
    await page.getByRole('button', { name: /Play Treasure Island/ }).click();
    await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
    await expect(body).toHaveAttribute('data-reads', '1');
  });
});
