import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import * as api from './library.mjs';

const temp = await mkdtemp(join(tmpdir(), 'ts-library-'));
after(() => rm(temp, { recursive: true, force: true }));

const sha = api.sha256Hex(Buffer.from('abc'));
const library = {
  kind: 'ts-prefab-library',
  version: 1,
  media: [{
    id: 'm1', name: '床-顶视', mime: 'image/webp', size: 3,
    key: 'v:oldlocal', file: 'media/m1.webp', role: 'top', w: 10, h: 20,
  }],
  prefabs: [{
    id: 'bed', name: '床', w: 1, h: 2, height: 1, color: '#fff',
    texture: { mediaId: 'm1' },
  }],
};
const files = new Map([['m1', { buffer: Buffer.from('abc'), file: 'media/m1.webp' }]]);

test('发布目录：媒体改成 sha256 + CDN URL，去掉本地 file/key', () => {
  const r = api.buildPublishedCatalog(library, files, { baseUrl: 'https://static.game.singularity7.fun', prefix: 'assets/v1' });
  assert.equal(r.catalog.media.length, 1);
  const m = r.catalog.media[0];
  assert.equal(m.sha256, sha);
  assert.equal(m.file, undefined);
  assert.equal(m.key, undefined);
  assert.equal(m.url, `https://static.game.singularity7.fun/assets/v1/${sha.slice(0, 2)}/${sha}.webp`);
  assert.equal(r.objects.size, 1);
  assert.ok(r.objects.has(`assets/v1/${sha.slice(0, 2)}/${sha}.webp`));
  assert.equal(r.missing.length, 0);
  assert.equal(r.droppedPrefabs, 0);
});

test('PUBLIC_BASE_URL 和 ALIYUN_OSS_PREFIX 可以作为默认值', () => {
  const oldBase = process.env.PUBLIC_BASE_URL;
  const oldPrefix = process.env.ALIYUN_OSS_PREFIX;
  process.env.PUBLIC_BASE_URL = 'https://cdn.example/root';
  process.env.ALIYUN_OSS_PREFIX = 'assets/test';
  try {
    const r = api.buildPublishedCatalog(library, files);
    assert.equal(r.catalog.baseUrl, 'https://cdn.example/root/');
    assert.match(r.catalog.media[0].url, new RegExp(`^https://cdn\\.example/root/assets/test/${sha.slice(0, 2)}/${sha}\\.webp$`));
  } finally {
    if (oldBase === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = oldBase;
    if (oldPrefix === undefined) delete process.env.ALIYUN_OSS_PREFIX; else process.env.ALIYUN_OSS_PREFIX = oldPrefix;
  }
});

test('缺文件的媒体和引用它的元件会被跳过', () => {
  const r = api.buildPublishedCatalog(library, new Map(), { baseUrl: 'https://static.example', prefix: 'assets/v1' });
  assert.deepEqual(r.missing, ['m1']);
  assert.equal(r.catalog.media.length, 0);
  assert.equal(r.catalog.prefabs.length, 0);
  assert.equal(r.droppedPrefabs, 1);
});

test('已远程的条目原样保留，不再要求本地文件', () => {
  const remoteLibrary = {
    ...library,
    media: [{ id: 'm1', name: '床-顶视', mime: 'image/webp', size: 3, sha256: sha, url: 'https://cdn.example/a.webp' }],
  };
  const r = api.buildPublishedCatalog(remoteLibrary, new Map(), { baseUrl: 'https://static.example' });
  assert.equal(r.catalog.media.length, 1);
  assert.equal(r.catalog.media[0].url, 'https://cdn.example/a.webp');
  assert.equal(r.catalog.prefabs.length, 1);
});

test('文件夹输入：读 library.json 和 media 文件；dry-run 不上传', async () => {
  const dir = join(temp, 'lib');
  await mkdir(join(dir, 'media'), { recursive: true });
  await writeFile(join(dir, 'library.json'), JSON.stringify(library));
  await writeFile(join(dir, 'media', 'm1.webp'), 'abc');
  const r = await api.publishLibrary(dir, { dryRun: true, baseUrl: 'https://static.example', prefix: 'assets/v1' });
  assert.equal(r.dryRun, true);
  assert.equal(r.objects.size, 1);
  assert.equal(r.uploaded, 0);
  assert.match(r.catalogKey, /^catalogs\/library-/);
});

test('zip 输入：和文件夹读出来一样', async () => {
  const zip = new JSZip();
  zip.file('library.json', JSON.stringify(library));
  zip.file('media/m1.webp', 'abc');
  const file = join(temp, 'lib.zip');
  await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
  const { data, files: read } = await api.readLibraryInput(file);
  assert.equal(data.kind, 'ts-prefab-library');
  assert.equal(read.get('m1').buffer.toString(), 'abc');
});
