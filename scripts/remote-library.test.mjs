import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-remote-library-'));
const bundle = join(temp, 'remote.cjs');
await build({
  stdin: {
    contents: `export * from './src/runtime/remoteLibrary'; export * from './src/runtime/prefabMedia'; export * from './src/runtime/media'; export * from './src/core/schema.js'; export * from './src/core/defaults';`,
    resolveDir: root,
  },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const api = createRequire(import.meta.url)(bundle);
after(() => rm(temp, { recursive: true, force: true }));

const sha = (c) => c.repeat(64);

function catalog(overrides = {}) {
  return {
    kind: 'ts-prefab-library',
    version: 1,
    baseUrl: 'https://static.game.singularity7.fun/assets/',
    exportedAt: 1770000000000,
    media: [{
      id: 'bed-top', name: '床-顶视', mime: 'image/webp', size: 123,
      sha256: sha('a'), url: 'ab/aa.webp', role: 'top', w: 512, h: 384,
      category: '家具/卧室/床',
    }],
    prefabs: [{
      id: 'bed', name: '床', w: 1, h: 2, height: 1, color: '#7a8190',
      texture: { mediaId: 'bed-top' },
    }],
    ...overrides,
  };
}

test('远程目录解析：相对 URL 补成绝对地址，坏条目跳过', () => {
  const parsed = api.parseRemoteCatalog(catalog(), 'https://static.game.singularity7.fun/catalogs/latest.json');
  assert.equal(parsed.media.length, 1);
  assert.equal(parsed.media[0].url, 'https://static.game.singularity7.fun/assets/ab/aa.webp');
  assert.equal(parsed.media[0].sha256, sha('a'));
  assert.equal(parsed.prefabs.length, 1);
  assert.equal(parsed.baseUrl, 'https://static.game.singularity7.fun/assets/');

  const bad = api.parseRemoteCatalog(catalog({
    media: [
      { id: 'bad-sha', name: '坏哈希', mime: 'image/png', size: 1, sha256: 'nope', url: 'a.png' },
      { id: 'bad-url', name: '坏地址', mime: 'image/png', size: 1, sha256: sha('b'), url: 'javascript:alert(1)' },
    ],
  }));
  assert.equal(bad.media.length, 0);
});

test('远程条目转成 MediaMeta：只带引用，不带本地 key', () => {
  const parsed = api.parseRemoteCatalog(catalog());
  const meta = api.remoteMediaToMeta(parsed.media[0]);
  assert.equal(meta.id, 'bed-top');
  assert.equal(meta.key, undefined);
  assert.deepEqual(meta.remote, { url: 'https://static.game.singularity7.fun/assets/ab/aa.webp', sha256: sha('a') });
  const media = api.mediaForRemotePrefab(parsed.prefabs[0], parsed);
  assert.equal(media.length, 1);
  assert.equal(media[0].id, 'bed-top');
});

test('只有立面的元件：缩略图优先 thumbMediaId，1×1 顶图回退立面', () => {
  const parsed = api.parseRemoteCatalog(catalog({
    media: [
      {
        id: 'frontonly-top', name: '立面占位顶图', mime: 'image/png', size: 68,
        sha256: sha('a'), url: 'top.png', role: 'top', w: 1, h: 1,
      },
      {
        id: 'front-bed', name: '床-立面', mime: 'image/png', size: 1000,
        sha256: sha('b'), url: 'front.png', role: 'front', w: 512, h: 384,
      },
      {
        id: 'thumb-bed', name: '床-缩略图', mime: 'image/webp', size: 200,
        sha256: sha('c'), url: 'thumb.webp', w: 128, h: 96,
      },
    ],
    prefabs: [{
      id: 'bed', name: '床', w: 1, h: 2, height: 1, color: '#7a8190',
      thumbMediaId: 'thumb-bed',
      texture: { mediaId: 'frontonly-top', frontMediaId: 'front-bed' },
    }],
  }));
  const p = parsed.prefabs[0];
  const media = new Map(parsed.media.map((m) => [m.id, m]));
  assert.equal(api.prefabThumbnailMediaId(p, media), 'thumb-bed');

  const noThumb = { ...p, thumbMediaId: undefined };
  assert.equal(api.prefabThumbnailMediaId(noThumb, media), 'front-bed');

  const realTop = {
    ...noThumb,
    texture: { mediaId: 'front-bed', frontMediaId: 'front-bed' },
  };
  assert.equal(api.prefabThumbnailMediaId(realTop, media), 'front-bed');

  const used = api.mediaForRemotePrefab(p, parsed).map((m) => m.id).sort();
  assert.deepEqual(used, ['front-bed', 'frontonly-top', 'thumb-bed']);
});

test('工程校验接受远程媒体，missingMedia 不再把远程引用当缺图', () => {
  const w = api.emptyWorld();
  w.media = [{
    id: 'remote-tex', name: '远程贴图', mime: 'image/webp', size: 10,
    remote: { url: 'https://static.game.singularity7.fun/assets/ab/aa.webp', sha256: sha('a') },
  }];
  assert.doesNotThrow(() => api.checkWorld(w));
  assert.equal(api.missingMedia(w, () => false).length, 0);

  w.media[0].remote.url = 'javascript:alert(1)';
  assert.throws(() => api.checkWorld(w), /remote\.url/);
});

test('媒体索引认识远程地址：本地优先的解析层能拿到 CDN URL', () => {
  const remote = { url: 'https://static.example/a.webp', sha256: sha('c') };
  api.setMediaIndex([{ id: 'm1', name: '远程', mime: 'image/webp', size: 1, remote }]);
  assert.equal(api.remoteUrlOf('m1'), remote.url);
  assert.equal(api.remoteSha256Of('m1'), remote.sha256);
  assert.equal(api.mediaIsRemote({ id: 'm1', name: '远程', mime: 'image/webp', size: 1, remote }), true);
  assert.equal(api.mediaIsRemote({ id: 'm2', name: '本地', mime: 'image/webp', size: 1 }), false);

  api.setMediaIndex([{ id: 'm1', name: '远程', mime: 'image/webp', size: 1, key: `v:${sha('c').slice(0, 40)}`, remote }]);
  assert.equal(api.localMatchesRemote('m1'), true);
  api.setMediaIndex([{ id: 'm1', name: '远程', mime: 'image/webp', size: 1, key: `v:${sha('d').slice(0, 40)}`, remote }]);
  assert.equal(api.localMatchesRemote('m1'), false);
});

test('fetchRemoteCatalog 对非 2xx / 非 JSON 给出明确错误', async () => {
  await assert.rejects(
    api.fetchRemoteCatalog('https://x.test/library.json', undefined, async () => new Response('no', { status: 404 })),
    /HTTP 404/,
  );
  await assert.rejects(
    api.fetchRemoteCatalog('https://x.test/library.json', undefined, async () => new Response('not json', { status: 200 })),
    /不是合法 JSON/,
  );
});
