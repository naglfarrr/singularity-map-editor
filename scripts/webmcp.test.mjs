import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-webmcp-test-'));
const bundle = join(temp, 'editor.cjs');
await build({
  stdin: {
    contents: `
      export * from './src/webmcp/tools';
      export * from './src/core/defaults';
      export * from './src/core/store';
      export * from './src/runtime/actions';
    `,
    resolveDir: root,
  },
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  logLevel: 'silent',
  define: { __APP_VERSION__: '"test"' },
});
const storage = () => {
  const data = new Map();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) };
};
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.location = { search: '', origin: 'http://localhost' };
globalThis.window = { setTimeout: () => 0, open: () => ({ closed: false, postMessage() {} }) };
globalThis.BroadcastChannel = class { postMessage() {} };
globalThis.crypto ??= (await import('node:crypto')).webcrypto;

const api = createRequire(import.meta.url)(bundle);
after(() => rm(temp, { recursive: true, force: true }));

const run = (name, input = {}) => api.runTool(name, input);

function setup({ mode = 'edit', player = false } = {}) {
  const world = api.emptyWorld();
  const map = api.newMap('测试地图', '现实', 1, 10, 10);
  const object = { ...api.newObject('object', 2, 2, 1, 1), name: '木桌', states: ['整齐', '翻乱'], notes: '原来的备注' };
  map.objects = [object];
  world.maps = [map];
  api.replaceWorld(world);
  globalThis.location.search = player ? '?view=player' : '';
  api.setUI({ mapId: map.id, mode });
  return { world, map, object };
}

test('只读工具返回地图和物件摘要', () => {
  const { map, object } = setup();
  const state = run('editor.get_state', {});
  assert.equal(state.ok, true);
  assert.equal(state.activeMap.id, map.id);

  const list = run('map.list', {});
  assert.equal(list.ok, true);
  assert.equal(list.maps.length, 1);

  const summary = run('map.get_summary', { mapId: map.id, objectLimit: 1 });
  assert.equal(summary.ok, true);
  assert.equal(summary.map.objectTotal, 1);
  assert.equal(summary.map.objects[0].name, '木桌');

  const read = run('object.get', { mapId: map.id, objectId: object.id });
  assert.equal(read.ok, true);
  assert.equal(read.object.name, '木桌');
  assert.equal(typeof read.object.rev, 'number');
});

test('写工具带 rev 修改，且只占一步撤销', () => {
  const { map, object } = setup();
  const read = run('object.get', { mapId: map.id, objectId: object.id });
  const write = run('object.update', {
    mapId: map.id,
    objectId: object.id,
    expectedRev: read.object.rev,
    patch: { x: 4, y: 5, notes: 'AI 改过' },
  });
  assert.equal(write.ok, true);
  assert.equal(write.changed, true);

  const moved = api.findObj(api.getWorld(), map.id, object.id);
  assert.equal(moved.x, 4);
  assert.equal(moved.y, 5);
  assert.equal(moved.notes, 'AI 改过');
  assert.equal(write.object.rev, read.object.rev + 1);

  api.undo();
  const back = api.findObj(api.getWorld(), map.id, object.id);
  assert.equal(back.x, 2);
  assert.equal(back.y, 2);
  assert.equal(back.notes, '原来的备注');
});

test('旧的 rev 被拒绝，不会覆盖新改动', () => {
  const { map, object } = setup();
  const read = run('object.get', { mapId: map.id, objectId: object.id });
  api.update((d) => {
    d.maps[0].objects[0].x = 3;
  });
  const stale = run('object.update', {
    mapId: map.id,
    objectId: object.id,
    expectedRev: read.object.rev,
    patch: { name: '新名字' },
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'stale_target');
  assert.equal(api.findObj(api.getWorld(), map.id, object.id).name, '木桌');
});

test('非编辑模式、试玩和玩家端拒绝写入', () => {
  const { map, object } = setup({ mode: 'run' });
  const read = run('object.get', { mapId: map.id, objectId: object.id });
  const blocked = run('object.update', {
    mapId: map.id,
    objectId: object.id,
    expectedRev: read.object.rev,
    patch: { name: '不该改' },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'read_only_mode');

  api.setUI({ mode: 'edit' });
  api.beginSandbox();
  const trial = run('object.update', {
    mapId: map.id,
    objectId: object.id,
    expectedRev: read.object.rev,
    patch: { name: '试玩里' },
  });
  assert.equal(trial.error.code, 'trial_mode');
  api.endSandbox();

  globalThis.location.search = '?view=player';
  const player = run('object.update', {
    mapId: map.id,
    objectId: object.id,
    expectedRev: read.object.rev,
    patch: { name: '玩家端' },
  });
  assert.equal(player.error.code, 'forbidden');
  globalThis.location.search = '';
});

test('参数校验拒绝未知字段和越界位置', () => {
  const { map, object } = setup();
  const read = run('object.get', { mapId: map.id, objectId: object.id });

  const unknown = run('object.update', {
    mapId: map.id,
    objectId: object.id,
    expectedRev: read.object.rev,
    patch: { secret: 'x' },
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'invalid_input');

  const outside = run('object.update', {
    mapId: map.id,
    objectId: object.id,
    expectedRev: read.object.rev,
    patch: { x: 99 },
  });
  assert.equal(outside.ok, false);
  assert.equal(outside.error.code, 'out_of_bounds');
});
