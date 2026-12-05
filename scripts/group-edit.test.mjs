// 0.4.0 整组编辑的地基：框选命中、整组位移夹取、整组删除只占一步撤销。
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-group-edit-'));
const bundle = join(temp, 'group.cjs');
await build({
  stdin: { contents: `export * from './src/runtime/actions'; export * from './src/core/store'; export * from './src/core/defaults'; export * from './src/core/schema'; export * from './src/core/modalStack'; export * from './src/core/grid';`, resolveDir: root },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const storage = () => { const d = new Map(); return { getItem: (k) => d.get(k) ?? null, setItem: (k, v) => d.set(k, v), removeItem: (k) => d.delete(k) }; };
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.location = { search: '', origin: 'http://localhost' };
globalThis.window = { setTimeout: () => 0, open: () => ({ closed: false, postMessage() {} }) };
globalThis.BroadcastChannel = class { postMessage() {} };
globalThis.Path2D = class { moveTo() {} lineTo() {} rect() {} arc() {} closePath() {} };
const api = createRequire(import.meta.url)(bundle);
after(() => rm(temp, { recursive: true, force: true }));

function fixture() {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 1, 1, 2, 1), id: 'o1', name: '柜子', height: 1 },
    { ...api.newObject('object', 5, 1, 2, 1), id: 'o2', name: '柜子2', height: 1.5 },
    { ...api.newObject('zone', 8, 3, 2, 2), id: 'z1', name: '触发区' },
    { ...api.newObject('object', 1, 6, 3, 1), id: 'w1', name: '墙', height: 2.4, geometry: { kind: 'wall', a: { x: 3, y: 18 }, b: { x: 12, y: 18 }, material: 'wall', thickness: 100 } },
  ];
  const sw3 = m.width * 3;
  m.groups = [
    { id: 'g1', objectId: 'o1', cells: [3 * sw3 + 3], bounds: { x0: 3, y0: 3, x1: 4, y1: 4 } },
    { id: 'g2', objectId: 'o2', cells: [3 * sw3 + 15], bounds: { x0: 15, y0: 3, x1: 16, y1: 4 } },
  ];
  api.replaceWorld(w);
  return api.getWorld().maps.find((x) => x.id === m.id);
}

test('框选收相交的物件和墙门，按高度排序；整组移动仍只拿普通物件', () => {
  const m = fixture();
  assert.deepEqual(api.objectsInRect(m, { x: 0, y: 0, w: 7, h: 2 }), ['o2', 'o1']);
  assert.deepEqual(api.objectsInRect(m, { x: 7, y: 2, w: 3, h: 3 }), ['z1']);
  assert.deepEqual(api.objectsInRect(m, { x: 0, y: 5, w: 10, h: 3 }), ['w1']);
  assert.deepEqual(api.clampObjectGroupDelta(m, ['w1', 'o1'], 99, 99), { dx: 21, dy: 14 }, '墙留在原地，只夹普通物件');
});

test('带 1/3 锚点的整组 clamp 不向外取整', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [{ ...api.newObject('object', 1, 1, 1, 1), id: 'a', anchor: { x: 2, y: 0 } }];
  api.replaceWorld(w);
  const cur = api.getWorld().maps[0];
  assert.deepEqual(api.clampObjectGroupDelta(cur, ['a'], -2, 0), { dx: -1, dy: 0 });
});

test('整组位移夹在地图内，所有件的相对位置不变', () => {
  const m = fixture();
  assert.deepEqual(api.clampObjectGroupDelta(m, ['o1', 'o2'], -9, 0), { dx: -1, dy: 0 });
  assert.deepEqual(api.clampObjectGroupDelta(m, ['o1', 'o2'], 999, 999), { dx: m.width - 7, dy: m.height - 2 });
});

test('整组删除一次完成，组和记忆一起清；只占一步撤销', () => {
  const m = fixture();
  api.deleteMapObjects(m.id, ['o1', 'o2']);
  let cur = api.getWorld().maps.find((x) => x.id === m.id);
  assert.equal(cur.objects.some((o) => o.id === 'o1'), false);
  assert.equal(cur.objects.some((o) => o.id === 'o2'), false);
  assert.ok(cur.objects.some((o) => o.id === 'z1'), '没选中的触发区留下');
  assert.equal(cur.groups.some((g) => g.objectId === 'o1' || g.objectId === 'o2'), false);
  api.undo();
  cur = api.getWorld().maps.find((x) => x.id === m.id);
  assert.ok(cur.objects.some((o) => o.id === 'o1'));
  assert.ok(cur.objects.some((o) => o.id === 'o2'));
  assert.equal(cur.groups.filter((g) => g.objectId === 'o1' || g.objectId === 'o2').length, 2);
});

test('删墙连同挂在它上面的门一起删', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 1, 1, 3, 1), id: 'wall', name: '墙', height: 2.4, geometry: { kind: 'wall', a: { x: 1, y: 1 }, b: { x: 4, y: 1 }, material: 'wall', thickness: 100 } },
    { ...api.newObject('object', 2, 1, 1, 1), id: 'door', name: '门', height: 2.4, opening: { wallId: 'wall', offset: 3, width: 3, openStates: [0] } },
  ];
  api.replaceWorld(w);
  api.deleteMapObjects(m.id, ['wall']);
  const cur = api.getWorld().maps.find((x) => x.id === m.id);
  assert.equal(cur.objects.length, 0);
});

test('跨地图复制粘贴：新 id、相对位置和物件贴图组都跟着走', () => {
  const w = api.emptyWorld();
  const src = w.maps[0];
  src.objects = [
    { ...api.newObject('object', 1, 1, 2, 1), id: 'a', name: '桌', height: 1 },
    { ...api.newObject('object', 4, 2, 1, 1), id: 'b', name: '椅', height: 1 },
    { ...api.newObject('object', 1, 6, 3, 1), id: 'wall', name: '墙', height: 2.4, geometry: { kind: 'wall', a: { x: 1, y: 6 }, b: { x: 4, y: 6 }, material: 'wall', thickness: 100 } },
  ];
  const sw3 = src.width * 3;
  src.groups = [
    { id: 'ga', objectId: 'a', cells: [1 * sw3 + 1], bounds: { x0: 1, y0: 1, x1: 2, y1: 2 } },
    { id: 'gb', objectId: 'b', cells: [2 * sw3 + 4], bounds: { x0: 4, y0: 2, x1: 5, y1: 3 } },
  ];
  const dst = JSON.parse(JSON.stringify(src));
  dst.id = 'm2'; dst.name = '二楼'; dst.objects = []; dst.groups = []; dst.tokens = [];
  w.maps.push(dst);
  api.replaceWorld(w);

  assert.equal(api.copyObjectsToClipboard(src.id, ['a', 'b', 'wall']), 2, '墙不复制');
  const ids = api.pasteObjectsFromClipboard('m2', 2, 3);
  assert.ok(Array.isArray(ids));
  assert.equal(ids.length, 2);
  const m2 = api.getWorld().maps.find((x) => x.id === 'm2');
  const pa = m2.objects.find((o) => o.id === ids[0]);
  const pb = m2.objects.find((o) => o.id === ids[1]);
  assert.deepEqual({ x: pa.x, y: pa.y }, { x: 2, y: 3 }, '整组左上角落在目标格');
  assert.deepEqual({ x: pb.x, y: pb.y }, { x: 5, y: 4 }, '相对位置保持');
  assert.notEqual(pa.id, 'a');
  assert.equal(m2.groups.length, 2);
  const ga = m2.groups.find((g) => g.objectId === pa.id);
  assert.ok(ga);
  assert.equal(ga.cells[0], 9 * (m2.width * 3) + 6, '小格坐标跟着平移');
  assert.equal(ga.bounds?.x0, 6);

  api.undo();
  assert.equal(api.getWorld().maps.find((x) => x.id === 'm2').objects.length, 0, '粘贴是一步撤销');
});

test('整组对齐/等距一次完成，建筑墙不会被带着走', () => {
  const m = fixture();
  const wallX = api.getWorld().maps.find((x) => x.id === m.id).objects.find(o => o.id === 'w1').x;
  assert.equal(api.alignObjects(m.id, ['o1', 'o2', 'z1', 'w1'], 'left'), 2);
  let cur = api.getWorld().maps.find((x) => x.id === m.id);
  assert.deepEqual(cur.objects.filter(o => ['o1','o2','z1'].includes(o.id)).map(o => o.x), [1, 1, 1]);
  assert.equal(cur.objects.find(o => o.id === 'w1').x, wallX, '墙保持原位');
  api.alignObjects(m.id, ['o1', 'o2', 'z1'], 'top');
  cur = api.getWorld().maps.find((x) => x.id === m.id);
  assert.deepEqual(cur.objects.filter(o => ['o1','o2','z1'].includes(o.id)).map(o => o.y), [1, 1, 1]);
  api.undo();
  assert.equal(api.getWorld().maps.find((x) => x.id === m.id).objects.find(o => o.id === 'z1').y, 3);
});

test('整组统一高度/颜色只改普通物件，一步撤销', () => {
  const m = fixture();
  assert.equal(api.setObjectsHeight(m.id, ['o1', 'o2', 'z1', 'w1'], 2.4), 2);
  assert.equal(api.setObjectsColor(m.id, ['o1', 'o2', 'z1', 'w1'], '#123456'), 3);
  let cur = api.getWorld().maps.find((x) => x.id === m.id);
  assert.deepEqual(cur.objects.filter(o => ['o1','o2'].includes(o.id)).map(o => o.height), [2.4, 2.4]);
  assert.equal(cur.objects.find(o => o.id === 'z1').height, 0, '触发区不改高度');
  assert.equal(cur.objects.find(o => o.id === 'w1').color === '#123456', false, '墙不改颜色');
  api.undo();
  cur = api.getWorld().maps.find((x) => x.id === m.id);
  assert.equal(cur.objects.find(o => o.id === 'o1').color !== '#123456', true);
});

function comboFixture() {
  const w = api.emptyWorld();
  const m = w.maps[0];
  const wall = { ...api.newObject('object', 0, 0, 4, 1), id: 'wall', name: '墙', height: 2.4, states: ['固定'],
    geometry: { kind: 'wall', a: { x: 0, y: 18 }, b: { x: 12, y: 18 }, material: 'wall', thickness: 100 } };
  const door = { ...api.newObject('object', 0, 0, 1, 1), id: 'door', name: '门', height: 2.4, states: ['关闭', '打开'], blocksWhen: [0],
    opening: { wallId: 'wall', offset: 6, width: 3, openStates: [1] } };
  const cab = { ...api.newObject('object', 1, 5, 2, 1), id: 'cab', name: '柜子', height: 1 };
  const zone = { ...api.newObject('zone', 5, 6, 2, 2), id: 'zone', name: '触发区' };
  m.objects = [wall, door, cab, zone];
  const m2 = JSON.parse(JSON.stringify(m));
  m2.id = 'm2'; m2.name = '二楼'; m2.objects = []; m2.groups = []; m2.tokens = [];
  w.maps.push(m2);
  api.replaceWorld(w);
  return api.getWorld();
}

test('组合模板自动补墙门，整套放下、旋转、镜像', () => {
  const w = comboFixture();
  const cid = api.saveComboFromSelection(w.maps[0].id, ['cab', 'zone', 'door']);
  assert.ok(cid);
  const combo = api.getWorld().combos.find((c) => c.id === cid);
  assert.equal(combo.objects.length, 4, '门自动带上父墙');
  assert.equal(combo.objects.find((o) => o.name === '门').opening.wallId, combo.objects.find((o) => o.geometry)?.id, '模板内墙门引用已重映射');

  assert.doesNotThrow(() => api.checkWorld(api.getWorld()), '组合模板能通过工程校验');
  const ids = api.stampCombo(w.maps[1].id, cid, 2, 2, 0, false);
  assert.ok(Array.isArray(ids));
  const m2 = api.getWorld().maps.find((m) => m.id === 'm2');
  const newWall = m2.objects.find((o) => o.geometry?.kind === 'wall');
  const newDoor = m2.objects.find((o) => o.opening);
  const newCab = m2.objects.find((o) => o.name === '柜子');
  assert.ok(newWall && newDoor && newCab);
  assert.equal(newDoor.opening.wallId, newWall.id);
  assert.deepEqual({ x: newCab.x, y: newCab.y }, { x: 3, y: 2 });
  assert.equal(newWall.geometry.a.y, newWall.geometry.b.y);

  api.stampCombo(w.maps[1].id, cid, 2, 8, 90, false);
  const m3 = api.getWorld().maps.find((m) => m.id === 'm2');
  const rotated = m3.objects.filter((o) => o.geometry?.kind === 'wall').at(-1);
  assert.equal(rotated.geometry.a.x, rotated.geometry.b.x, '旋转 90° 后墙变竖');
  const rotDoor = m3.objects.filter((o) => o.opening).at(-1);
  assert.equal(rotDoor.opening.wallId, rotated.id);
  assert.equal(m3.objects.filter((o) => o.name === '柜子').at(-1).w, 1, '2×1 旋转后变 1×2');

  api.stampCombo(w.maps[1].id, cid, 0, 0, 0, true);
  const m4 = api.getWorld().maps.find((m) => m.id === 'm2');
  const mirrored = m4.objects.filter((o) => o.geometry?.kind === 'wall').at(-1);
  const mirrorDoor = m4.objects.filter((o) => o.opening && o.opening.wallId === mirrored.id)[0];
  assert.ok(mirrorDoor, '镜像后门仍挂在同一条墙上');
  assert.ok(mirrorDoor.opening.offset >= 0);

  api.undo();
  assert.equal(api.getWorld().maps.find((m) => m.id === 'm2').objects.filter((o) => o.geometry?.kind === 'wall').length, 2, '镜像那次一步撤销');
});

test('多墙房间可以框选/Shift 加选并存成组合模板', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 0, 0, 4, 1), id: 'wall-a', name: '北墙', height: 2.4, states: ['固定'], blocksWhen: [],
      geometry: { kind: 'wall', a: { x: 0, y: 0 }, b: { x: 12, y: 0 }, material: 'wall', thickness: 100 } },
    { ...api.newObject('object', 0, 0, 1, 4), id: 'wall-b', name: '西墙', height: 2.4, states: ['固定'], blocksWhen: [],
      geometry: { kind: 'wall', a: { x: 0, y: 0 }, b: { x: 0, y: 12 }, material: 'wall', thickness: 100 } },
    { ...api.newObject('object', 1, 1, 2, 1), id: 'cab', name: '柜子', height: 1 },
  ];
  api.replaceWorld(w);
  const map = api.getWorld().maps[0];
  const picked = api.objectsInRect(map, { x: 0, y: 0, w: 5, h: 5 });
  assert.deepEqual(picked, ['wall-a', 'wall-b', 'cab']);
  const cid = api.saveComboFromSelection(map.id, picked);
  assert.ok(cid);
  const combo = api.getWorld().combos.find((c) => c.id === cid);
  assert.equal(combo.objects.filter((o) => o.geometry).length, 2, '两面墙都进模板');
  assert.equal(combo.objects.filter((o) => o.name === '柜子').length, 1);
});

test('组合落点不能把新墙压到目标图既有棋子或家具上', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 0, 0, 4, 1), id: 'wall', name: '墙', height: 2.4, states: ['固定'],
      geometry: { kind: 'wall', a: { x: 0, y: 1 }, b: { x: 12, y: 1 }, material: 'wall', thickness: 100 } },
  ];
  const m2 = JSON.parse(JSON.stringify(m));
  m2.id = 'm2'; m2.name = '二楼'; m2.objects = []; m2.groups = []; m2.tokens = [];
  w.maps.push(m2);
  api.replaceWorld(w);
  const cid = api.saveComboFromSelection(m.id, ['wall']);
  assert.ok(cid);
  const before = JSON.parse(JSON.stringify(api.getWorld()));
  const dst = before.maps.find((x) => x.id === 'm2');
  // 墙在子格 y=1，厚度会压到 0 号格中心；棋子放在这里就该被拒。
  dst.tokens = [{ id: 't1', pcId: null, name: '人', color: '#fff', x: 0, y: 0 }];
  api.replaceWorld(before);
  const r = api.stampCombo('m2', cid, 0, 0);
  assert.ok('error' in r, '新墙压到既有棋子必须拒绝');
  assert.match(r.error, /有人|家具/);
  assert.equal(api.getWorld().maps.find((x) => x.id === 'm2').objects.length, 0, '拒绝后不落半套');
});

test('复制会清掉运行时辨识，anchor 粘贴不会越界', () => {
  const w = api.emptyWorld();
  const src = w.maps[0];
  src.objects = [
    { ...api.newObject('object', 22, 2, 1, 1), id: 'a', name: '柜子', anchor: { x: 2, y: 0 }, identity: { party: true } },
  ];
  const dst = JSON.parse(JSON.stringify(src));
  dst.id = 'm2'; dst.name = '二楼'; dst.objects = []; dst.groups = []; dst.tokens = [];
  w.maps.push(dst);
  api.replaceWorld(w);
  assert.equal(api.copyObjectsToClipboard(src.id, ['a']), 1);
  const ids = api.pasteObjectsFromClipboard('m2', 23, 2);
  assert.ok(Array.isArray(ids));
  const cur = api.getWorld().maps.find((m) => m.id === 'm2');
  const copy = cur.objects.find((o) => o.id === ids[0]);
  assert.equal(copy.identity, undefined, '新物件不能继承已辨识');
  assert.deepEqual(copy.anchor, { x: 2, y: 0 });
  assert.ok(copy.x + copy.anchor.x / 3 + copy.w <= cur.width + 1e-9, '锚点脚印不越界');
});

test('带锚点的单件存组合后，靠右落点和镜像都能放下', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [{ ...api.newObject('object', 22, 2, 1, 1), id: 'a', name: '柜子', anchor: { x: 2, y: 0 } }];
  api.replaceWorld(w);
  const mapId = api.getWorld().maps[0].id;
  const cid = api.saveComboFromSelection(mapId, ['a']);
  assert.ok(cid);
  const combo = api.getWorld().combos.find((c) => c.id === cid);
  assert.equal(combo.w, 2, '包围盒包含 2/3 小格偏移');
  const ids = api.stampCombo(mapId, cid, 23, 2);
  assert.ok(Array.isArray(ids), '靠右落点应夹回地图内');
  const created = api.getWorld().maps[0].objects.find((o) => o.id === ids[0]);
  assert.ok(created.x + created.anchor.x / 3 + created.w <= 24 + 1e-9);
  const mirrored = api.stampCombo(mapId, cid, 23, 2, 0, true);
  assert.ok(Array.isArray(mirrored), '镜像后仍应能放下');
});

test('组合模板的坏墙门几何和缺失媒体会在工程校验时被拒绝', () => {
  const base = { id: 'c-bad', name: '坏模板', w: 2, h: 2, createdAt: 0 };
  const wall = { ...api.newObject('object', 0, 0, 2, 1), id: 'w', name: '墙', states: ['固定'],
    geometry: { kind: 'wall', a: { x: 0, y: 0 }, b: { x: 6, y: 0 }, material: 'wall', thickness: 100 } };
  const door = { ...api.newObject('object', 0, 0, 1, 1), id: 'd', name: '门', states: ['关闭', '打开'], blocksWhen: [0],
    opening: { wallId: 'missing', offset: 0, width: 2, openStates: [1] } };
  const w = api.emptyWorld();
  w.combos = [{ ...base, objects: [wall, door] }];
  assert.throws(() => api.checkWorld(w), /模板里没有这面墙/);

  const w2 = api.emptyWorld();
  w2.combos = [{ ...base, objects: [wall], groups: [{ id: 'g', name: '贴图', cells: [0], texture: { mediaId: 'gone' } }] }];
  assert.throws(() => api.checkWorld(w2), /找不到媒体 gone/);
});

test('撤销/重做后选择不会指向已经不存在的物件', () => {
  const m = fixture();
  api.setUI({ selection: { type: 'object', mapId: m.id, id: 'o1', ids: ['o1'] } });
  api.update((d) => { d.maps.find((x) => x.id === m.id).objects = d.maps.find((x) => x.id === m.id).objects.filter((o) => o.id !== 'o1'); });
  api.undo(); // o1 回来，选择仍有效
  assert.equal(api.getUI().selection?.type, 'object');
  api.redo(); // o1 又没了，选择应收成 null
  assert.equal(api.getUI().selection, null);
});

test('对齐按真实 1/3 脚印算，左对齐保留最左侧锚点', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 1, 1, 1, 1), id: 'a', anchor: { x: 2, y: 0 } },
    { ...api.newObject('object', 2, 1, 1, 1), id: 'b' },
  ];
  api.replaceWorld(w);
  const cur = api.getWorld().maps[0];
  assert.equal(api.alignObjects(cur.id, ['a', 'b'], 'left'), 1);
  const a = api.getWorld().maps[0].objects.find((o) => o.id === 'a');
  const b = api.getWorld().maps[0].objects.find((o) => o.id === 'b');
  assert.deepEqual({ x: a.x, anchor: a.anchor }, { x: 1, anchor: { x: 2, y: 0 } }, '最左侧那件不用为了清 anchor 再左移');
  assert.deepEqual({ x: b.x, anchor: b.anchor }, { x: 1, anchor: { x: 2, y: 0 } });
  assert.equal(a.x + a.anchor.x / 3, b.x + b.anchor.x / 3);
});

test('对齐会扫过墙时整批不动', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 0, 0, 9, 1), id: 'wall', name: '横墙', height: 2.4, states: ['固定'],
      geometry: { kind: 'wall', a: { x: 0, y: 9 }, b: { x: 27, y: 9 }, material: 'wall', thickness: 100 } },
    { ...api.newObject('object', 0, 0, 2, 1), id: 'above' },
    { ...api.newObject('object', 0, 4, 2, 1), id: 'below' },
  ];
  api.replaceWorld(w);
  const cur = api.getWorld().maps[0];
  const before = cur.objects.map((o) => ({ id: o.id, x: o.x, y: o.y }));
  assert.equal(api.alignObjects(cur.id, ['above', 'below'], 'top'), 0);
  assert.deepEqual(api.getWorld().maps[0].objects.map((o) => ({ id: o.id, x: o.x, y: o.y })), before);
});

test('组合落点在地图外直接拒绝，不会夹到边缘盖一套', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [{ ...api.newObject('object', 2, 2, 1, 1), id: 'cab', name: '柜子' }];
  api.replaceWorld(w);
  const map = api.getWorld().maps[0];
  const cid = api.saveComboFromSelection(map.id, ['cab']);
  assert.ok(cid);
  const r = api.stampCombo(map.id, cid, -1, 2, 0, false);
  assert.ok('error' in r);
  assert.equal(api.getWorld().maps[0].objects.length, 1);
});

test('滑块棋盘的块不能通过整组对齐挪动', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 1, 1, 1, 1), id: 'a', name: '滑块 A' },
    { ...api.newObject('object', 3, 1, 1, 1), id: 'b', name: '滑块 B' },
  ];
  m.slidingPuzzles = [{ id: 'p', name: '滑块', x: 0, y: 0, w: 6, h: 4, objectIds: ['a', 'b'], targetId: 'a', goal: { x: 1, y: 1 } }];
  api.replaceWorld(w);
  assert.equal(api.alignObjects(m.id, ['a', 'b'], 'left'), 0);
  assert.deepEqual(api.getWorld().maps[0].objects.map((o) => o.x), [1, 3]);
});

test('整组旋转 90°：家具宽高交换，墙门跟着转，回退一步', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 1, 1, 2, 1), id: 'o1', name: '柜子' },
    { ...api.newObject('object', 5, 1, 2, 1), id: 'o2', name: '柜子2' },
  ];
  api.replaceWorld(w);
  const cur = api.getWorld().maps[0];
  assert.equal(api.transformObjects(cur.id, ['o1', 'o2'], 1, false), 2);
  const after = api.getWorld().maps[0];
  const o1 = after.objects.find((x) => x.id === 'o1');
  const o2 = after.objects.find((x) => x.id === 'o2');
  assert.deepEqual({ x: o1.x, y: o1.y, w: o1.w, h: o1.h }, { x: 1, y: 1, w: 1, h: 2 });
  assert.deepEqual({ x: o2.x, y: o2.y, w: o2.w, h: o2.h }, { x: 1, y: 5, w: 1, h: 2 });
  api.undo();
  const back = api.getWorld().maps.find((x) => x.id === m.id);
  assert.deepEqual({ x: back.objects.find((o) => o.id === 'o1').x, w: back.objects.find((o) => o.id === 'o1').w }, { x: 1, w: 2 });
});

test('整组旋转/镜像会带动物件贴图方向，地面组不受影响', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  w.media = [{ id: 'tex', name: '贴图', mime: 'image/png', size: 10 }];
  const o = { ...api.newObject('object', 1, 1, 1, 1), id: 'o', name: '椅子' };
  m.objects = [o];
  m.groups = [
    { id: 'objg', name: '椅子贴图', cells: api.objectFootprintCells(m.width, m.height, o), objectId: 'o', texture: { mediaId: 'tex' } },
    { id: 'floor', name: '地面', cells: [api.fineKeyOf(m, 0, 0)], texture: { mediaId: 'tex' } },
  ];
  api.replaceWorld(w);

  api.transformObjects(m.id, ['o'], 1, false);
  let g = api.getWorld().maps[0].groups.find((x) => x.id === 'objg');
  assert.equal(g.texture.rotate, 90);
  assert.equal(api.getWorld().maps[0].groups.find((x) => x.id === 'floor').texture.rotate, undefined);

  // 再镜像：贴图保留 90° 旋转，并打开左右镜像。
  api.transformObjects(m.id, ['o'], 0, true);
  g = api.getWorld().maps[0].groups.find((x) => x.id === 'objg');
  assert.deepEqual({ rotate: g.texture.rotate, flipX: g.texture.flipX }, { rotate: 90, flipX: true });

  // 再转 90°：两次旋转叠在镜像之后，等价于只镜像。
  api.transformObjects(m.id, ['o'], 1, false);
  g = api.getWorld().maps[0].groups.find((x) => x.id === 'objg');
  assert.deepEqual({ rotate: g.texture.rotate, flipX: g.texture.flipX }, { rotate: undefined, flipX: true });
});

test('整组旋转 180°：宽高不变，位置对角换位', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 1, 1, 2, 1), id: 'a', name: 'A' },
    { ...api.newObject('object', 5, 1, 2, 1), id: 'b', name: 'B' },
  ];
  api.replaceWorld(w);
  assert.equal(api.transformObjects(api.getWorld().maps[0].id, ['a', 'b'], 2, false), 2);
  const now = api.getWorld().maps[0];
  assert.deepEqual({ x: now.objects.find((o) => o.id === 'a').x, y: now.objects.find((o) => o.id === 'a').y, w: now.objects.find((o) => o.id === 'a').w }, { x: 5, y: 1, w: 2 });
  assert.deepEqual({ x: now.objects.find((o) => o.id === 'b').x, y: now.objects.find((o) => o.id === 'b').y, w: now.objects.find((o) => o.id === 'b').w }, { x: 1, y: 1, w: 2 });
});

test('整组镜像后脚印回到整格，会拿掉旧 anchor；需要时给新的', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 1, 1, 1, 1), id: 'a', name: 'A' },
    { ...api.newObject('object', 3, 1, 1, 1), id: 'b', name: 'B', anchor: { x: 1, y: 0 } },
  ];
  api.replaceWorld(w);
  assert.equal(api.transformObjects(api.getWorld().maps[0].id, ['a', 'b'], 0, true), 2);
  const a = api.getWorld().maps[0].objects.find((o) => o.id === 'a');
  const b = api.getWorld().maps[0].objects.find((o) => o.id === 'b');
  assert.deepEqual({ x: b.x, y: b.y, w: b.w, h: b.h }, { x: 1, y: 1, w: 1, h: 1 });
  assert.equal(b.anchor, undefined);
  assert.deepEqual({ x: a.x, y: a.y, anchor: a.anchor }, { x: 3, y: 1, anchor: { x: 1, y: 0 } });
});

test('整组镜像左右换位，墙门一起转；门洞 offset 不动', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 1, 1, 2, 1), id: 'a', name: '柜子 A' },
    { ...api.newObject('object', 5, 1, 2, 1), id: 'b', name: '柜子 B' },
  ];
  api.replaceWorld(w);
  const cur = api.getWorld().maps[0];
  assert.equal(api.transformObjects(cur.id, ['a', 'b'], 0, true), 2);
  const now = api.getWorld().maps[0];
  assert.equal(now.objects.find((o) => o.id === 'a').x, 5);
  assert.equal(now.objects.find((o) => o.id === 'b').x, 1);

  const w2 = api.emptyWorld();
  const m2 = w2.maps[0];
  m2.objects = [
    { ...api.newObject('object', 1, 6, 3, 1), id: 'wall', name: '墙', geometry: { kind: 'wall', a: { x: 3, y: 18 }, b: { x: 12, y: 18 }, material: 'wall', thickness: 100 } },
    { ...api.newObject('object', 2, 1, 1, 1), id: 'door', name: '门', opening: { wallId: 'wall', offset: 3, width: 3, openStates: [0] } },
  ];
  api.replaceWorld(w2);
  const cur2 = api.getWorld().maps[0];
  // 只选门也会自动带父墙。
  assert.equal(api.transformObjects(cur2.id, ['door'], 1, false), 2);
  const after = api.getWorld().maps[0];
  const wall = after.objects.find((o) => o.id === 'wall');
  const door = after.objects.find((o) => o.id === 'door');
  assert.deepEqual(wall.geometry, { kind: 'wall', a: { x: 3, y: 18 }, b: { x: 3, y: 27 }, material: 'wall', thickness: 100 });
  assert.deepEqual(door.opening, { wallId: 'wall', offset: 3, width: 3, openStates: [0] });
  assert.deepEqual({ x: wall.x, y: wall.y, w: wall.w, h: wall.h }, { x: 1, y: 6, w: 1, h: 3 });
  assert.deepEqual({ x: door.x, y: door.y }, { x: 1, y: 7 });
});

test('整组旋转放不下地图就整批不动', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  m.objects = [
    { ...api.newObject('object', 0, 0, 10, 10), id: 'big1' },
    { ...api.newObject('object', 10, 0, 10, 10), id: 'big2' },
  ];
  api.replaceWorld(w);
  const cur = api.getWorld().maps[0];
  assert.equal(api.transformObjects(cur.id, ['big1', 'big2'], 1, false), 0);
  assert.equal(api.getWorld().maps[0].objects.find((o) => o.id === 'big1').x, 0);
});

test('复制/粘贴会换线索和媒体挂载 id，剪贴板绑定工程', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  w.media = [
    { id: 'm1', name: '图一', key: 'k1', w: 16, h: 16 },
    { id: 'm2', name: '图二', key: 'k2', w: 16, h: 16 },
  ];
  m.objects = [{
    ...api.newObject('object', 1, 1, 1, 1), id: 'src', name: '柜子',
    secrets: [{ id: 'secret-old', label: '线索', check: '', kind: 'auto', range: 1, tiers: { crit: '', success: '', fail: '', fumble: '' } }],
    media: [{ id: 'attach-old', mediaId: 'm1', label: '响声', trigger: 'enter', broadcast: true, once: true }],
    shadow: { mediaId: 'm2' },
  }];
  api.replaceWorld(w);
  const cur = api.getWorld().maps[0];
  assert.equal(api.copyObjectsToClipboard(cur.id, ['src']), 1);
  const ids = api.pasteObjectsFromClipboard(cur.id, 5, 1);
  assert.ok(Array.isArray(ids) && ids.length === 1);
  const pasted = api.getWorld().maps[0].objects.find((o) => o.id === ids[0]);
  assert.notEqual(pasted.secrets[0].id, 'secret-old');
  assert.notEqual(pasted.media[0].id, 'attach-old');
  assert.equal(pasted.shadow.mediaId, 'm2');
  const ids2 = api.pasteObjectsFromClipboard(cur.id, 8, 1);
  const pasted2 = api.getWorld().maps[0].objects.find((o) => o.id === ids2[0]);
  assert.notEqual(pasted2.secrets[0].id, pasted.secrets[0].id);

  // 换工程后旧剪贴板不能再贴；重新复制一次才恢复。
  api.replaceWorld(api.emptyWorld());
  const other = api.getWorld().maps[0];
  const refused = api.pasteObjectsFromClipboard(other.id, 1, 1);
  assert.equal(refused.error, '剪贴板来自另一个工程；切回来或重新复制一次再贴');
  assert.equal(api.hasObjectClipboard(), false);
});

test('删媒体清掉顶图、立面、影子、记忆和元件里的引用', () => {
  const w = api.emptyWorld();
  const m = w.maps[0];
  w.media = [{ id: 'm1', name: '图一', key: 'k1', w: 16, h: 16 }, { id: 'm2', name: '图二', key: 'k2', w: 16, h: 16 }];
  const o = {
    ...api.newObject('object', 1, 1, 1, 1), id: 'o', name: '柜子',
    media: [{ id: 'a1', mediaId: 'm1', label: '', trigger: 'enter', broadcast: false, once: false }],
    shadow: { mediaId: 'm1' },
  };
  m.objects = [o];
  m.groups = [
    { id: 'g1', name: '顶图组', cells: [0], texture: { mediaId: 'm1', frontMediaId: 'm1' } },
    { id: 'g2', name: '只立面', cells: [1], texture: { mediaId: 'm2', frontMediaId: 'm1' } },
  ];
  m.seen.objects = [{ id: 'seen', name: '记得', icon: '', color: '#fff', x: 1, y: 1, w: 1, h: 1, height: 1, stateLabel: null, texture: { mediaId: 'm1', frontMediaId: 'm1' } }];
  m.seen.groups = [{ id: 'sg', name: '记得组', cells: [0], texture: { mediaId: 'm1' } }];
  m.views = { pc: { fog: [], seen: { cells: [], objects: [{ ...m.seen.objects[0], id: 'vseen' }], groups: [{ ...m.seen.groups[0], id: 'vg' }] } } };
  w.prefabs = [{ id: 'p', name: '元件', icon: '', w: 1, h: 1, height: 1, color: '#fff', texture: { mediaId: 'm1' }, shadow: { mediaId: 'm1' } }];
  w.combos = [{ id: 'c', name: '组合', w: 1, h: 1, objects: [{ ...o, id: 'co' }], groups: [{ id: 'cg', name: '组合组', cells: [0], texture: { mediaId: 'm1', frontMediaId: 'm1' } }] }];
  w.materials[0].texture = 'm1';

  // 纯清理函数直接跑在普通对象上：绕开 withVision 重算记忆，才能检查每个记忆槽位。
  api.clearMediaReferences(w, 'm1');
  const obj = w.maps[0].objects.find((x) => x.id === 'o');
  assert.equal(obj.media.length, 0);
  assert.equal(obj.shadow, undefined);
  const g1 = w.maps[0].groups.find((g) => g.id === 'g1');
  const g2 = w.maps[0].groups.find((g) => g.id === 'g2');
  assert.equal(g1.texture, undefined);
  assert.equal(g2.texture.mediaId, 'm2');
  assert.equal(g2.texture.frontMediaId, undefined);
  assert.equal(w.maps[0].seen.objects[0].texture, undefined);
  assert.equal(w.maps[0].seen.groups[0].texture, undefined);
  assert.equal(w.maps[0].views.pc.seen.objects[0].texture, undefined);
  assert.equal(w.maps[0].views.pc.seen.groups[0].texture, undefined);
  assert.equal(w.prefabs[0].texture, undefined);
  assert.equal(w.prefabs[0].shadow, undefined);
  assert.equal(w.combos[0].objects[0].shadow, undefined);
  assert.equal(w.combos[0].groups[0].texture, undefined);
  assert.equal(w.materials[0].texture, undefined);
  assert.deepEqual(w.media.map((x) => x.id), ['m2']);
});

test('组合模板可以改名；空名字不动', () => {
  const w = api.emptyWorld();
  w.combos = [{ id: 'c', name: '旧组合', w: 1, h: 1, objects: [] }];
  api.replaceWorld(w);
  assert.equal(api.renameCombo('c', '  新组合  '), true);
  assert.equal(api.getWorld().combos[0].name, '新组合');
  assert.equal(api.renameCombo('c', '   '), false);
  assert.equal(api.getWorld().combos[0].name, '新组合');
});

test('删组合模板只删模板，地图上已放的实例不动', () => {
  const w = api.emptyWorld();
  w.combos = [{ id: 'c', name: '组合', w: 1, h: 1, objects: [] }];
  w.maps[0].objects = [{ ...api.newObject('object', 2, 2, 1, 1), id: 'placed' }];
  api.replaceWorld(w);
  assert.equal(api.deleteCombo('c'), true);
  assert.equal(api.getWorld().combos.length, 0);
  assert.equal(api.getWorld().maps[0].objects.some((o) => o.id === 'placed'), true);
  assert.equal(api.deleteCombo('c'), false);
});


test('Esc 只关最上面那层弹窗，关完才轮到下一层', () => {
  const closed = [];
  const aOff = api.registerModal(() => closed.push('a'));
  const bOff = api.registerModal(() => closed.push('b'));
  assert.equal(api.closeTopModal(), true);
  assert.deepEqual(closed, ['b']);
  bOff();
  assert.equal(api.closeTopModal(), true);
  assert.deepEqual(closed, ['b', 'a']);
  aOff();
  assert.equal(api.closeTopModal(), false);
  const cOff = api.registerModal(() => closed.push('c'));
  const dOff = api.registerModal(() => closed.push('d'));
  dOff();
  assert.equal(api.closeTopModal(), true);
  assert.deepEqual(closed, ['b', 'a', 'c']);
  cOff();
  assert.equal(api.closeTopModal(), false);
});
