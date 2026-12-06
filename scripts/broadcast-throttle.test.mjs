// 连续移动时 world 广播必须按固定间隔出去，不能每来一次更新就把定时器往后推。
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-broadcast-'));
const bundle = join(temp, 'broadcast.cjs');
await build({
  stdin: {
    contents: `export * from './src/core/deployment';
export * from './src/runtime/sync';
export * from './src/core/store';
export * from './src/core/defaults';
export * from './src/runtime/worldPatch';
export { emptyVision } from './src/scene/vision';`,
    resolveDir: root,
  },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
  define: { 'import.meta.env': JSON.stringify({}) },
});
after(() => rm(temp, { recursive: true, force: true }));

const storage = () => { const data = new Map(); return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) }; };
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.location = { origin: 'http://localhost:5178', href: 'http://localhost:5178/', search: '' };

let opened;
globalThis.window = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (fn, ms) => setInterval(fn, ms),
  addEventListener() {}, removeEventListener() {},
  open: () => (opened = { url: '', closed: false, messages: [], postMessage(data, target) { this.messages.push({ data, target }); } }),
};
globalThis.BroadcastChannel = class {
  postMessage() {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
};
globalThis.crypto ??= (await import('node:crypto')).webcrypto;

const api = createRequire(import.meta.url)(bundle);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('连续广播按间隔发，不等到松手才发一次', async () => {
  const w = api.emptyWorld();
  const m = api.newMap('test', '现实', 0, 6, 6, 'floor', false);
  m.autoFog = false;
  m.fog.fill(1);
  m.tokens = [{ id: 't1', pcId: 'pc', name: '甲', color: '#fff', x: 2, y: 2 }];
  w.party = [{ id: 'pc', name: '甲', tags: [], color: '#fff' }];
  w.maps = [m];
  w.playerMapId = m.id;
  api.replaceWorld(w);
  api.openPlayerWindow('pc');
  opened.messages = [];

  // 模拟按住方向键：10 次更新，间隔 15ms。旧的纯 debounce 会一次都不发。
  for (let i = 0; i < 10; i++) {
    api.broadcastWorld(api.getWorld());
    await sleep(15);
  }
  const during = opened.messages.filter((x) => x.data?.type === 'world').length;
  assert.ok(during >= 1, `连续移动期间应有 world 推送，实际 ${during}`);

  // 最后再改一次，停止后必须补发最新世界。
  const before = during;
  api.broadcastWorld(api.getWorld());
  await sleep(100);
  const total = opened.messages.filter((x) => x.data?.type === 'world').length;
  assert.ok(total > before, '最后一次更新也要在停止后补发');
});

test('只改棋子位置时发 world-patch，手停后再补完整 world', async () => {
  api.resetPlayerBindings();
  const w = api.emptyWorld();
  const m = api.newMap('test2', '现实', 0, 6, 6, 'floor', false);
  m.autoFog = false;
  m.fog.fill(1);
  m.tokens = [{ id: 't1', pcId: 'pc', name: '甲', color: '#fff', x: 2, y: 2, facing: '东' }];
  w.party = [{ id: 'pc', name: '甲', tags: [], color: '#fff' }];
  w.maps = [m];
  w.playerMapId = m.id;
  api.replaceWorld(w);
  api.openPlayerWindow('pc');
  api.send({ type: 'world', world: api.getWorld() });
  opened.messages = [];

  api.update((d) => {
    const map = d.maps.find((x) => x.id === m.id);
    const t = map && map.tokens.find((x) => x.id === 't1');
    if (t) t.x = 3;
  });
  api.broadcastWorld(api.getWorld());
  await sleep(80);

  const patch = opened.messages.find((x) => x.data?.type === 'world-patch');
  assert.ok(patch, '移动应优先发 world-patch');
  assert.deepEqual(patch.data.moves, [{ id: 't1', x: 3, y: 2, facing: '东' }]);
  assert.ok(!opened.messages.some((x) => x.data?.type === 'world'), '移动当下不必再发整份 world');

  // 玩家端拿 patch 贴到旧世界上。
  const applied = api.applyMoveTokens(api.getWorld(), patch.data.moves);
  assert.equal(applied.maps[0].tokens[0].x, 3);

  // 手停下来后仍要补完整 world，把迷雾/记忆等补齐。
  await sleep(1100);
  assert.ok(opened.messages.some((x) => x.data?.type === 'world'), '停止后补发完整 world');
});

test('10 个玩家/观众时，一次移动给每人发 patch，完整 world 降到 1 秒一份', async () => {
  api.resetPlayerBindings();
  const w = api.emptyWorld();
  const m = api.newMap('ten', '现实', 0, 20, 20, 'floor', false);
  m.autoFog = false;
  m.fog.fill(1);
  m.tokens = Array.from({ length: 10 }, (_, i) => ({
    id: `t${i}`, pcId: `pc${i}`, name: `角色${i}`, color: '#fff', x: 1, y: 1, facing: '东',
  }));
  w.party = Array.from({ length: 10 }, (_, i) => ({ id: `pc${i}`, name: `角色${i}`, tags: [], color: '#fff' }));
  w.visionMode = 'shared';
  w.maps = [m];
  w.playerMapId = m.id;
  api.replaceWorld(w);

  const windows = [];
  for (let i = 0; i < 10; i++) {
    api.openPlayerWindow(`pc${i}`);
    windows.push(opened);
  }
  api.send({ type: 'world', world: api.getWorld() });
  await sleep(20);
  for (const win of windows) win.messages = [];

  // 连续走 10 步：patch 要扇出到 10 个窗口，但完整 world 不能跟着每步发。
  for (let i = 0; i < 10; i++) {
    api.update((d) => {
      const map = d.maps.find((x) => x.id === m.id);
      const t = map && map.tokens.find((x) => x.id === 't0');
      if (t) t.x += 1;
    });
    api.broadcastWorld(api.getWorld());
    await sleep(15);
  }

  for (const [i, win] of windows.entries()) {
    assert.ok(win.messages.some((x) => x.data?.type === 'world-patch'), `窗口 ${i} 收到 patch`);
    assert.ok(!win.messages.some((x) => x.data?.type === 'world'), `窗口 ${i} 移动中不补完整 world`);
  }

  // 手停后 1 秒内补最后一份，每个窗口都要拿到。
  await sleep(1150);
  for (const [i, win] of windows.entries()) {
    assert.ok(win.messages.some((x) => x.data?.type === 'world'), `窗口 ${i} 停止后收到完整 world`);
  }
});

test('world-patch 只发给上一次完整投影里看得见这枚棋子的玩家', async () => {
  api.resetPlayerBindings();
  const w = api.emptyWorld();
  const m = api.newMap('patch-visible', '现实', 0, 6, 6, 'floor', false);
  m.autoFog = false;
  m.fog.fill(1);
  // 个体视野：pc1 全都看得见，pc2 什么都没点亮。
  const visible = api.emptyVision(m.width * m.height);
  visible.fog.fill(1);
  const blind = api.emptyVision(m.width * m.height);
  m.views = { pc1: visible, pc2: blind };
  m.tokens = [
    { id: 't1', pcId: 'pc1', name: '甲', color: '#fff', x: 1, y: 1, facing: '东' },
    { id: 't2', pcId: 'pc2', name: '乙', color: '#fff', x: 4, y: 4, facing: '东' },
  ];
  w.party = [{ id: 'pc1', name: '甲', tags: [], color: '#fff' }, { id: 'pc2', name: '乙', tags: [], color: '#fff' }];
  w.maps = [m];
  w.playerMapId = m.id;
  w.visionMode = 'individual';
  api.replaceWorld(w);

  api.openPlayerWindow('pc1');
  const win1 = opened;
  api.openPlayerWindow('pc2');
  const win2 = opened;
  api.send({ type: 'world', world: api.getWorld() });
  await sleep(20);
  win1.messages = [];
  win2.messages = [];

  // 只动 pc1 的棋子；pc2 的视野里从来没有这枚棋子，不该收到它的位置。
  api.update((d) => {
    const map = d.maps.find((x) => x.id === m.id);
    const t = map && map.tokens.find((x) => x.id === 't1');
    if (t) t.x = 2;
  });
  api.broadcastWorld(api.getWorld());
  await sleep(80);

  const patch1 = win1.messages.find((x) => x.data?.type === 'world-patch');
  assert.ok(patch1, '看得见的人收到 patch');
  assert.deepEqual(patch1.data.moves.map((mv) => mv.id), ['t1']);
  assert.ok(!win2.messages.some((x) => x.data?.type === 'world-patch'), '看不见的人不收 patch');

  // 看不见的人靠稍后的完整 world 对齐，而不是靠 patch。
  await sleep(1100);
  assert.ok(win2.messages.some((x) => x.data?.type === 'world'), '看不见的人等完整 world');
});
