import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zipSync, strToU8 } from 'fflate';
import { stageAssets, validateBundle } from '../tools/stage-assets.mjs';
const root = await mkdtemp(join(tmpdir(), 'harbor-staging-'));
try {
  const prefix = 'Payload/HarborMasterHD.app/';
  const files = ['hmhd0001-texture.png','spritesTexture.png','hmhd0001.lvl','HarborMasterSeagulls.mp3','sound.caf'];
  const bundle = zipSync(Object.fromEntries(files.map(name => [prefix + name, strToU8('synthetic')])));
  assert.equal(validateBundle(bundle).effects, 1);
  assert.throws(() => validateBundle(strToU8('not zip')), /valid ZIP|empty/);
  let seen;
  const result = await stageAssets({root, env: {HARBOR_ASSET_BUNDLE_URL:'https://assets.example/test?private=yes', HARBOR_ASSET_BUNDLE_TOKEN:'token'},
    fetchFn: async (url, options) => { seen = {url,options}; return new Response(bundle,{status:200}); }});
  assert.equal(result.source,'url');
  assert.equal(seen.options.headers.authorization,'Bearer token');
  assert.equal(seen.options.redirect,'error');
  assert.deepEqual(new Uint8Array(await readFile(result.output)), bundle);
  assert.equal((await stageAssets({root, env:{}})).source,'existing');
  await assert.rejects(stageAssets({root,env:{HARBOR_ASSET_BUNDLE_URL:'http://example.com/a'}}),/HTTPS/);
  await assert.rejects(stageAssets({root,env:{HARBOR_ASSET_BUNDLE_URL:'https://example.com/a',HARBOR_HD_IPA:'file'}}),/only one/);
  await assert.rejects(stageAssets({root,env:{HARBOR_ASSET_BUNDLE_URL:'https://example.com/a'},fetchFn:async()=>new Response('<html>bad</html>')}),/ZIP|empty/);

  // Chunked HTTP stream without Content-Length exceeding 30 MiB must abort early.
  let chunksPulled = 0;
  let streamCancelled = false;
  const oneMiB = new Uint8Array(1024 * 1024);
  await assert.rejects(
    stageAssets({
      root,
      env: { HARBOR_ASSET_BUNDLE_URL: 'https://example.com/chunked.zip' },
      fetchFn: async () => new Response(new ReadableStream({
        pull(controller) {
          if (chunksPulled >= 34) {
            controller.close();
            return;
          }
          chunksPulled += 1;
          controller.enqueue(oneMiB);
        },
        cancel() {
          streamCancelled = true;
        },
      }, { highWaterMark: 0 }), { status: 200, headers: { 'content-type': 'application/zip' } }),
    }),
    /too large/i,
  );
  assert.equal(streamCancelled, true);
  assert.ok(chunksPulled <= 31, `Expected early abort at <= 31 MiB, pulled ${chunksPulled} MiB`);

  // Null-body response fallback still enforces MAX_BYTES.
  await assert.rejects(
    stageAssets({
      root,
      env: { HARBOR_ASSET_BUNDLE_URL: 'https://example.com/mock-large.zip' },
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        arrayBuffer: async () => new Uint8Array(30 * 1024 * 1024 + 1).buffer,
      }),
    }),
    /too large/i,
  );

  // Small ZIP archive expanding past the uncompressed cap must be rejected before inflating.
  const bombZip = zipSync({
    [prefix + 'hmhd0001-texture.png']: strToU8('synthetic-png-01'),
    [prefix + 'spritesTexture.png']: strToU8('synthetic-png-02'),
    [prefix + 'hmhd0001.lvl']: [new Uint8Array(64 * 1024 * 1024), { level: 9 }],
    [prefix + 'HarborMasterSeagulls.mp3']: strToU8('synthetic-mp3-01'),
    [prefix + 'sound.caf']: strToU8('synthetic-caf-01'),
  });
  assert.ok(bombZip.byteLength < 1024 * 1024, 'Synthetic bomb ZIP should stay small when compressed');
  assert.throws(() => validateBundle(bombZip), /too large/i);

  // Archive exceeding the entry count cap must be rejected.
  const tooManyEntries = Object.fromEntries(files.map(name => [prefix + name, strToU8('synthetic')]));
  for (let i = 0; i < 125; i += 1) {
    tooManyEntries[`${prefix}extra-${i}.caf`] = strToU8('sfx');
  }
  assert.throws(() => validateBundle(zipSync(tooManyEntries)), /too many/i);

  // Archive with disallowed path or extension must be rejected.
  const nestedZip = zipSync({
    ...Object.fromEntries(files.map(name => [prefix + name, strToU8('synthetic')])),
    [prefix + 'nested/evil.png']: strToU8('nope'),
  });
  assert.throws(() => validateBundle(nestedZip), /unexpected file/i);

  const badExtZip = zipSync({
    ...Object.fromEntries(files.map(name => [prefix + name, strToU8('synthetic')])),
    [prefix + 'evil.js']: strToU8('nope'),
  });
  assert.throws(() => validateBundle(badExtZip), /unexpected file/i);

  console.log('PASS: optional HTTPS asset staging, token handling, archive validation, and local reuse');
} finally { await rm(root,{recursive:true,force:true}); }
