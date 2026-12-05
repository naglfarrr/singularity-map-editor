// 「成型的物件」库 + 素材索引分类：存为元件、放下、分类、AI 贴回的 JSON。
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-prefab-'));
const bundle = join(temp, 'editor.cjs');
await build({
  stdin: {
    contents: `export * from './src/core/store';
export * from './src/core/defaults';
export * from './src/core/schema.js';
export * from './src/core/grid';
export * from './src/runtime/actions';
export * from './src/runtime/indexAI';
export * from './src/runtime/prefabLib';
export * from './src/runtime/prefabImport';
export * from './src/runtime/prefabFile';
export { playerWorld } from './src/runtime/hostSession';`,
    resolveDir: root,
  },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const storage = () => { const data = new Map(); return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) }; };
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.location = { search: '', origin: 'http://localhost' };
globalThis.window = { setTimeout: () => 0, open: () => ({ closed: false, postMessage() {} }), addEventListener() {}, removeEventListener() {} };
globalThis.BroadcastChannel = class { postMessage() {} };
globalThis.crypto ??= (await import('node:crypto')).webcrypto;
const api = createRequire(import.meta.url)(bundle);
after(() => rm(temp, { recursive: true, force: true }));

const media = (id, role) => ({ id, name: `${id}.png`, mime: 'image/png', size: 100, role, w: 256, h: 384 });

function bedWorld() {
  const w = api.emptyWorld();
  w.media = [media('art-bed-top', 'top'), media('art-bed-front', 'front'), media('art-bed-shadow', 'shadow')];
  const m = w.maps[0];
  const o = api.newObject('object', 9, 3, 2, 3);
  o.id = 'o-bed'; o.name = '床'; o.height = 0.6; o.artHeight = 0.6; o.states = ['收起', '展开'];
  o.blocksWhen = [0]; o.pushable = true;
  o.shadow = { mediaId: 'art-bed-shadow', dx: 0.1, dy: 0.02, h: 0.35 };
  m.objects = [o];
  m.groups = [{
    id: 'g-bed', name: '床·贴图', objectId: 'o-bed',
    cells: api.objectFootprintCells(m.width, m.height, o),
    texture: { mediaId: 'art-bed-top', fit: 'fill', opacity: 1, frontMediaId: 'art-bed-front' },
  }];
  return w;
}

test('存为元件：尺寸、外观、立面、影子、状态、属性一起带走', () => {
  api.replaceWorld(bedWorld());
  const id = api.savePrefabFromObject(api.getWorld().maps[0].id, 'o-bed', { category: ' 家具 / 卧室 / 床 ' });
  assert.ok(id);
  const p = api.getWorld().prefabs.find((x) => x.id === id);
  assert.equal(p.name, '床');
  assert.equal(p.category, '家具/卧室/床');
  assert.deepEqual([p.w, p.h, p.height, p.artHeight], [2, 3, 0.6, 0.6]);
  assert.deepEqual(p.texture, { mediaId: 'art-bed-top', fit: 'fill', opacity: 1, frontMediaId: 'art-bed-front' });
  assert.equal(p.shadow.mediaId, 'art-bed-shadow');
  assert.deepEqual(p.states, ['收起', '展开']);
  assert.deepEqual(p.blocksWhen, [0]);
  assert.equal(p.pushable, true);
});

test('墙和门洞不能存成普通元件', () => {
  const w = bedWorld();
  const wall = api.newObject('object', 1, 1, 2, 1);
  wall.id = 'o-wall';
  wall.geometry = { kind: 'wall', a: { x: 3, y: 6 }, b: { x: 9, y: 6 }, thickness: 100, material: 'wall' };
  w.maps[0].objects.push(wall);
  api.replaceWorld(w);
  assert.equal(api.savePrefabFromObject(w.maps[0].id, 'o-wall'), null);
  assert.equal((api.getWorld().prefabs ?? []).length, 0);
});

test('放下元件：复制一份物件 + 贴图组，贴到地图边会被夹回界内', () => {
  api.replaceWorld(bedWorld());
  const mapId = api.getWorld().maps[0].id;
  const pid = api.savePrefabFromObject(mapId, 'o-bed');
  const id = api.stampPrefab(mapId, pid, 999, 999);
  assert.ok(id && id !== 'o-bed');
  const w = api.getWorld();
  const m = w.maps[0];
  const o = m.objects.find((x) => x.id === id);
  assert.equal(o.name, '床');
  assert.deepEqual([o.x, o.y, o.w, o.h], [m.width - 2, m.height - 3, 2, 3]);
  assert.equal(o.artHeight, 0.6);
  const g = m.groups.find((x) => x.objectId === id);
  assert.ok(g);
  assert.deepEqual(g.texture, { mediaId: 'art-bed-top', fit: 'fill', opacity: 1, frontMediaId: 'art-bed-front' });
  // 物件贴图组按小格铺：2×3 大格 = 54 个小格
  assert.equal(g.cells.length, 2 * 3 * 9);
  assert.ok(g.bounds);

  // 负坐标夹到 0,0
  const id2 = api.stampPrefab(mapId, pid, -5, -5);
  const o2 = api.getWorld().maps[0].objects.find((x) => x.id === id2);
  assert.deepEqual([o2.x, o2.y], [0, 0]);
});

test('比地图还大的元件不放下（不然会有一半在界外）', () => {
  const w = bedWorld();
  w.prefabs = [{ id: 'pf-huge', name: '巨柜', icon: '', color: '#888', w: 40, h: 3, height: 1 }];
  api.replaceWorld(w);
  const mapId = api.getWorld().maps[0].id;
  assert.equal(api.stampPrefab(mapId, 'pf-huge', 1, 1), null);
  assert.equal(api.getWorld().maps[0].objects.length, 1);
});

test('已放下的实例是快照：改它不动库；用「刷新」才更新库', () => {
  api.replaceWorld(bedWorld());
  const mapId = api.getWorld().maps[0].id;
  const pid = api.savePrefabFromObject(mapId, 'o-bed');
  const id = api.stampPrefab(mapId, pid, 2, 2);
  api.update((d) => {
    const o = d.maps[0].objects.find((x) => x.id === id);
    o.w = 4; o.name = '大床';
    const g = d.maps[0].groups.find((x) => x.objectId === id);
    g.texture.mediaId = 'art-bed-front';
  });
  const p = api.getWorld().prefabs.find((x) => x.id === pid);
  assert.deepEqual([p.w, p.name, p.texture.mediaId], [2, '床', 'art-bed-top']);

  assert.equal(api.refreshPrefabFromObject(pid, mapId, id), true);
  const p2 = api.getWorld().prefabs.find((x) => x.id === pid);
  // 刷新只带外观/尺寸/属性，名字还是库里那个（避免把作者起的名覆盖掉）
  assert.deepEqual([p2.w, p2.name, p2.texture.mediaId], [4, '床', 'art-bed-front']);
});

test('分类路径：去空格/首尾斜杠，空串等于未分类，中间层也算已有分类', () => {
  assert.equal(api.normalizeCategory(' 墙面 / 墙皮 / '), '墙面/墙皮');
  assert.equal(api.normalizeCategory('   '), undefined);
  assert.equal(api.normalizeCategory(null), undefined);

  const w = bedWorld();
  w.media[0].category = '墙面/墙皮';
  w.prefabs = [{ id: 'pf-1', name: '床', icon: '', color: '#b08968', w: 2, h: 3, height: 0.6, category: '家具/卧室/床' }];
  api.replaceWorld(w);
  assert.deepEqual(api.collectCategories(api.getWorld()), ['家具', '家具/卧室', '家具/卧室/床', '墙面', '墙面/墙皮']);

  api.setPrefabCategory('pf-1', ''); // 清空
  api.setMediaCategory('art-bed-top', '地面/砖');
  const cats = api.collectCategories(api.getWorld());
  assert.ok(!cats.includes('家具/卧室/床'));
  assert.ok(cats.includes('地面/砖'));
});

test('AI：清单带 id 和现有分类；贴回 JSON 能应用，未知 id 会报出来', () => {
  const w = bedWorld();
  w.media[0].category = '地面/砖';
  api.replaceWorld(w);
  const mapId = api.getWorld().maps[0].id;
  const pid = api.savePrefabFromObject(mapId, 'o-bed');

  const ctx = api.buildIndexContext(api.getWorld());
  assert.ok(ctx.includes('art-bed-top'));
  assert.ok(ctx.includes('地面/砖'));
  assert.ok(ctx.includes(pid));

  const bad = api.parseIndexReply('不是 JSON');
  assert.ok('error' in bad);
  const parsed = api.parseIndexReply('```json\n{ "media": { "art-bed-top": " 地面 / 木地板 " }, "prefabs": { "' + pid + '": "家具/卧室/床", "ghost": "家具" } }\n```');
  assert.ok(!('error' in parsed));
  const r = api.applyIndexReply(parsed);
  assert.deepEqual([r.media, r.prefabs], [1, 1]);
  assert.deepEqual(r.unknown, ['元件 ghost']);
  const after = api.getWorld();
  assert.equal(after.media.find((m) => m.id === 'art-bed-top').category, '地面/木地板');
  assert.equal(after.prefabs.find((p) => p.id === pid).category, '家具/卧室/床');
});

test('工程校验：带元件库的工程能过；坏元件会被拦下', () => {
  api.replaceWorld(bedWorld());
  const mapId = api.getWorld().maps[0].id;
  api.savePrefabFromObject(mapId, 'o-bed', { category: '家具/卧室/床' });
  api.checkWorld(api.getWorld());

  const broken = structuredClone(api.getWorld());
  broken.prefabs[0].w = 0;
  assert.throws(() => api.checkWorld(broken), /prefabs\[0\]\.w/);

  const longCat = structuredClone(api.getWorld());
  longCat.prefabs[0].category = '家'.repeat(121);
  assert.throws(() => api.checkWorld(longCat), /category/);
});

test('玩家载荷不带物件库（那是主持人的内容）', () => {
  api.replaceWorld(bedWorld());
  const mapId = api.getWorld().maps[0].id;
  api.savePrefabFromObject(mapId, 'o-bed');
  api.setUI({ mapId });
  const payload = api.playerWorld(api.getWorld(), mapId);
  assert.deepEqual(payload.prefabs, []);
});

const fakeFile = (path) => ({ path, file: { size: 10, type: 'image/png' } });

test('批量导入：按 -顶视 / -立面 / -影子 配组，文件夹根不算分类', () => {
  const drafts = api.parseImportFiles([
    fakeFile('素材/家具/卧室/床-顶视.png'),
    fakeFile('素材/家具/卧室/床-立面.png'),
    fakeFile('素材/家具/卧室/床-影子.png'),
    fakeFile('素材/家具/卧室/衣柜-顶视.webp'),
    fakeFile('素材/家具/卧室/镜子.png'),
  ], { stripRoot: true });
  const bed = drafts.find((d) => d.name === '床');
  assert.equal(bed.category, '家具/卧室');
  assert.ok(bed.top && bed.front && bed.shadow);
  const closet = drafts.find((d) => d.name === '衣柜');
  assert.equal(closet.category, '家具/卧室');
  assert.ok(closet.top && !closet.front);
  const mirror = drafts.find((d) => d.name === '镜子');
  assert.equal(mirror.extras.length, 0);
  assert.equal(mirror.top?.path, '素材/家具/卧室/镜子.png', '单图没标用途时默认当顶视图');
});

test('批量导入：英文后缀、zip 不剥根、同用途重复交给用户挑', () => {
  const drafts = api.parseImportFiles([
    fakeFile('家具/床-top.png'),
    fakeFile('家具/床_front.jpg'),
    fakeFile('家具/床-顶视.png'),
    fakeFile('家具/床-shadow.png'),
    fakeFile('.DS_Store'),
    fakeFile('家具/notes.txt'),
  ], { stripRoot: false });
  assert.equal(drafts.length, 1);
  const d = drafts[0];
  assert.equal(d.category, '家具');
  assert.equal(d.name, '床');
  assert.ok(d.top && d.front && d.shadow);
  assert.equal(d.extras.length, 1, '第二张顶视图进了 extras');
  const assigned = api.assignImportRole(d, d.extras[0], 'shadow');
  assert.equal(assigned.shadow, d.extras[0]);
  assert.equal(assigned.extras.length, 1, '原来的影子退回来了');
});

test('全局库：跨工程元件能把媒体补进工程，分类应用和复制都不串', () => {
  localStorage.removeItem('ts-prefab-catalog');
  api.__resetPrefabCatalog();
  const w = bedWorld();
  w.prefabs = [];
  api.replaceWorld(w);
  const mapId = api.getWorld().maps[0].id;
  const lampMedia = { id: 'art-lamp-top', name: '灯-顶视', mime: 'image/png', size: 10, role: 'top', key: 'v:lamp' };
  const lamp = { id: 'pf-lamp-global', name: '台灯', icon: '', color: '#888', w: 1, h: 1, height: 0.8, category: '家具/灯具', texture: { mediaId: 'art-lamp-top', fit: 'fill' } };
  api.appendToGlobal([lamp], [lampMedia]);
  assert.equal(api.getPrefabCatalog().prefabs.length, 1);

  const oid = api.stampGlobalPrefab(mapId, 'pf-lamp-global', 3, 2);
  assert.ok(oid);
  const after = api.getWorld();
  assert.ok(after.media.some((m) => m.id === 'art-lamp-top'), '全局媒体被补进工程');
  assert.ok(after.maps[0].objects.find((o) => o.id === oid));
  assert.equal(after.maps[0].groups.find((g) => g.objectId === oid).texture.mediaId, 'art-lamp-top');
  assert.equal(after.prefabs.length, 0, '从全局放置不往工程库里塞副本');

  const copy = api.copyGlobalPrefabToProject('pf-lamp-global');
  assert.ok(copy && copy !== 'pf-lamp-global');
  assert.equal(api.getWorld().prefabs.length, 1);

  api.copyPrefabToGlobal(copy);
  const globals = api.getPrefabCatalog();
  assert.equal(globals.prefabs.length, 2);
  assert.ok(globals.prefabs.every((p) => p.id !== undefined));
});

test('全局库的 AI 分类应用只动全局，未知 id 会报出来', () => {
  localStorage.removeItem('ts-prefab-catalog');
  api.__resetPrefabCatalog();
  api.appendToGlobal([
    { id: 'pf-a', name: '柜子', icon: '', color: '#888', w: 1, h: 2, height: 1, texture: { mediaId: 'gm1', fit: 'fill' } },
  ], [{ id: 'gm1', name: '柜子-顶视', mime: 'image/png', size: 1, role: 'top' }]);
  const r = api.applyGlobalAssignments({ media: { gm1: '家具/储物' }, prefabs: { 'pf-a': '家具/储物/柜', ghost: '家具' } });
  assert.deepEqual([r.media, r.prefabs], [1, 1]);
  assert.deepEqual(r.unknown, ['元件 ghost']);
  const cat = api.getPrefabCatalog();
  assert.equal(cat.media.find((m) => m.id === 'gm1').category, '家具/储物');
  assert.equal(cat.prefabs.find((p) => p.id === 'pf-a').category, '家具/储物/柜');
});

const libMedia = { id: 'lib-m1', name: '床-顶视', mime: 'image/png', size: 3, role: 'top', key: 'v:aaa', category: '家具/卧室' };
const libPrefab = { id: 'lib-p1', name: '床', icon: '', color: '#888', w: 2, h: 3, height: 1, category: '家具/卧室', texture: { mediaId: 'lib-m1', fit: 'fill' } };

test('库文件：导出再导入，目录和图片都回来，图片重新按内容存', async () => {
  const built = await api.buildLibraryZip({ media: [libMedia], prefabs: [libPrefab] }, {
    loadBlob: async () => new Blob([Uint8Array.from([9, 8, 7])], { type: 'image/png' }),
  });
  assert.ok(built.blob.size > 100);
  assert.deepEqual(built.missing, []);
  const read = await api.readLibraryZip(built.blob, { storeBlob: async () => ({ key: 'v:bbb' }) });
  assert.equal(read.prefabs.length, 1);
  assert.equal(read.prefabs[0].id, 'lib-p1');
  assert.equal(read.media.length, 1);
  assert.equal(read.media[0].id, 'lib-m1');
  assert.equal(read.media[0].key, 'v:bbb');
  assert.equal(read.media[0].category, '家具/卧室');
  assert.deepEqual(read.missing, []);
});

test('库文件：缺图的元件不导出，缺文件会列出来', async () => {
  const built = await api.buildLibraryZip({ media: [libMedia], prefabs: [libPrefab] }, { loadBlob: async () => undefined });
  assert.deepEqual(built.missing, ['lib-m1']);
  assert.deepEqual(built.droppedPrefabs, ['床']);
  const read = await api.readLibraryZip(built.blob, { storeBlob: async () => ({ key: 'v:ccc' }) });
  assert.equal(read.prefabs.length, 0);
  assert.equal(read.media.length, 0);
  assert.deepEqual(read.missing, []); // 导出时已经报过这张缺图，坏元件没进文件
});

test('库文件：不是这个格式就拒绝', async () => {
  await assert.rejects(() => api.readLibraryZip(new Blob(['not a zip'])));
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  zip.file('library.json', JSON.stringify({ kind: 'other', version: 1 }));
  const blob = await zip.generateAsync({ type: 'blob' });
  await assert.rejects(() => api.readLibraryZip(blob), /不是这个编辑器导出的素材库/);
});

test('库文件：缺图的元件在合并时不进来，并报出名字', async () => {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  zip.file('library.json', JSON.stringify({ kind: 'ts-prefab-library', version: 1, prefabs: [libPrefab], media: [] }));
  const blob = await zip.generateAsync({ type: 'blob' });
  const read = await api.readLibraryZip(blob, { storeBlob: async () => ({ key: 'v:x' }) });
  assert.equal(read.prefabs.length, 0);
  assert.deepEqual(read.droppedPrefabs, ['床']);
});

test('库文件：先识别是不是库文件；覆盖导入能整体换掉全局库', async () => {
  const built = await api.buildLibraryZip({ media: [libMedia], prefabs: [libPrefab] }, {
    loadBlob: async () => new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/png' }),
  });
  assert.deepEqual(await api.inspectLibraryZip(built.blob), { prefabs: 1, media: 1, images: 1 });

  const { default: JSZip } = await import('jszip');
  const rawZip = new JSZip();
  rawZip.file('家具/卧室/床.png', 'not-a-real-image');
  const rawBlob = await rawZip.generateAsync({ type: 'blob' });
  assert.equal(await api.inspectLibraryZip(rawBlob), null, '没有 library.json 就交给批量导入');

  localStorage.removeItem('ts-prefab-catalog');
  api.__resetPrefabCatalog();
  api.appendToGlobal([{ ...libPrefab, id: 'old-p1', name: '旧柜子' }], []);
  assert.equal(api.getPrefabCatalog().prefabs.length, 1);
  const read = await api.readLibraryZip(built.blob, { storeBlob: async () => ({ key: 'v:over' }) });
  api.replaceGlobalCatalog({ prefabs: read.prefabs, media: read.media });
  const cat = api.getPrefabCatalog();
  assert.equal(cat.prefabs.length, 1);
  assert.equal(cat.prefabs[0].id, 'lib-p1');
  assert.equal(cat.media.length, 1);
  localStorage.removeItem('ts-prefab-catalog');
  api.__resetPrefabCatalog();
});

const draft = (name, category, opts = {}) => ({ key: `${category}\u0000${name}`, name, category, extras: [], ...opts });

test('批量导入计划：已经完整的跳过，弱目录按组认，缺名字/缺用途分开估请求', () => {
  const f1 = fakeFile('素材/新建文件夹/A-1.png');
  const f2 = fakeFile('素材/新建文件夹/A-2.png');
  const drafts = [
    draft('床', '家具/卧室', { top: fakeFile('家具/卧室/床-顶视.png') }),
    draft('IMG_3001', '新建文件夹', { top: fakeFile('新建文件夹/柜子-顶视.png') }),
    draft('IMG_2041', '', { top: fakeFile('IMG_2041.png') }),
    draft('椅子', '家具/卧室', { top: fakeFile('家具/卧室/椅子-顶视.png'), extras: [f1, f2] }),
    draft('只有立面', '家具/卧室', { front: fakeFile('家具/卧室/只有立面-立面.png') }),
  ];
  const plan = api.planDraftAI(drafts);
  assert.equal(plan.total, 5);
  assert.equal(plan.complete, 1);
  assert.equal(plan.needs, 4);
  assert.equal(plan.folderGroups, 1);
  assert.equal(plan.folderRequests, 1);
  assert.equal(plan.itemNeeds, 2, '空分类 + 弱目录里名字是 IMG 的');
  assert.equal(plan.roleGroups, 1);
  assert.equal(plan.requests, 3);

  const stats = api.importStats(drafts);
  assert.deepEqual({ total: stats.total, ready: stats.ready, needConfirm: stats.needConfirm, missingTop: stats.missingTop, unresolved: stats.unresolved },
    { total: 5, ready: 1, needConfirm: 4, missingTop: 1, unresolved: 2 });

  const skipped = new Set([drafts[0].key]);
  assert.equal(api.planDraftAI(drafts, skipped).complete, 0);
});

test('批量导入：zip 外层目录可识别去根，zip 名/弱目录做默认建议', () => {
  const files = [fakeFile('素材/家具/床.png'), fakeFile('素材/杂物/箱.png'), fakeFile('素材/readme.txt')];
  assert.equal(api.commonRootOf(files), '素材');
  assert.equal(api.suggestStripRoot('素材.zip', files), true);
  assert.equal(api.suggestStripRoot('随便起的.zip', files), true, '「素材」是弱目录壳，默认去掉');
  const realRoot = [fakeFile('家具/床.png'), fakeFile('家具/柜.png')];
  assert.equal(api.suggestStripRoot('家具.zip', realRoot), false, '真正的分类根不自动去掉');
  assert.equal(api.suggestStripRoot('家具备份.zip', realRoot), false, '根目录是真正的分类，不默认去掉');
  assert.equal(api.commonRootOf([fakeFile('家具/床.png'), fakeFile('杂物/箱.png')]), null);
  assert.equal(api.commonRootOf([fakeFile('床.png')]), null);
});

test('远程元件引用：同内容复用本地 id，不同内容自动换媒体 id', () => {
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const w = api.emptyWorld();
  w.media = [{ id: 'art-bed-top', name: '本地床', mime: 'image/png', size: 1, key: `v:${a.slice(0, 40)}` }];
  api.replaceWorld(w);

  const prefab = {
    id: 'remote-bed', name: '床', w: 1, h: 1, height: 1, color: '#fff',
    texture: { mediaId: 'art-bed-top' },
  };
  const same = { id: 'art-bed-top', name: '远程床', mime: 'image/webp', size: 1, remote: { url: 'https://cdn.example/a.webp', sha256: a } };
  const ids = api.addRemotePrefabsToProject([prefab], [same]);
  assert.equal(ids.length, 1);
  assert.equal(api.getWorld().prefabs.find((p) => p.id === ids[0]).texture.mediaId, 'art-bed-top');
  assert.equal(api.getWorld().media.length, 1, '同内容不重复存媒体');

  const diff = { id: 'art-bed-top', name: '远程床 B', mime: 'image/webp', size: 1, remote: { url: 'https://cdn.example/b.webp', sha256: b } };
  const ids2 = api.addRemotePrefabsToProject([{ ...prefab, id: 'remote-bed-2' }], [diff]);
  const p2 = api.getWorld().prefabs.find((p) => p.id === ids2[0]);
  assert.notEqual(p2.texture.mediaId, 'art-bed-top', '不同内容不能覆盖本地同名图');
  const added = api.getWorld().media.find((m) => m.id === p2.texture.mediaId);
  assert.equal(added.remote.sha256, b);
});
