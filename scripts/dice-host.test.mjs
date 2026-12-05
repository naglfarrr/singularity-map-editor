// 主持端骰子服务：玩家不能借别人的角色检定，记录会落到 world.diceRecords。
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-dice-host-'));
const bundle = join(temp, 'dice-host.cjs');
await build({
  stdin: {
    contents: `export { hostDice } from './src/runtime/dice';
export { update, getWorld } from './src/core/store';
export { emptyWorld } from './src/core/defaults';`,
    resolveDir: root,
  },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
  define: { 'import.meta.env': JSON.stringify({}) },
});
after(() => rm(temp, { recursive: true, force: true }));

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.location = dom.window.location;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.crypto ??= (await import('node:crypto')).webcrypto;
globalThis.BroadcastChannel = class { postMessage() {} addEventListener() {} removeEventListener() {} close() {} };
const api = createRequire(import.meta.url)(bundle);

api.update((d) => {
  d.party = [{
    id: 'a', name: '甲', color: '#fff', tags: [], attributes: { 力量: 60, 敏捷: 50, 意志: 40, 观察: 30, 智慧: 20, 魅力: 10 },
  }, {
    id: 'b', name: '乙', color: '#fff', tags: [], attributes: { 力量: 10, 敏捷: 10, 意志: 10, 观察: 10, 智慧: 10, 魅力: 10 },
  }];
});

test('GM 属性检定：D20 区值进总点，记录写进 world', () => {
  const record = api.hostDice({ kind: 'check', actorPcId: 'a', attribute: '力量', scale: 20, effect: 'normal' }, 'gm');
  assert.ok(record);
  assert.equal(record.actorName, '甲');
  assert.equal(record.raw, 60);
  assert.equal(record.threshold, 8);
  assert.equal(record.total, record.used + 12);
  assert.equal(record.values.length, 1);
  assert.equal(record.by, 'gm');
  assert.equal(api.getWorld().diceRecords[0].id, record.id);
});

test('玩家请求只能结算绑定角色；冒名或非法请求直接丢弃', () => {
  assert.equal(api.hostDice({ kind: 'check', actorPcId: 'b', attribute: '力量', scale: 20 }, 'player', 'a'), null);
  const record = api.hostDice({ kind: 'check', actorPcId: 'a', attribute: '力量', scale: 20 }, 'player', 'a');
  assert.ok(record);
  assert.equal(record.actorPcId, 'a');
  assert.equal(record.by, 'player');
});

test('自由骰：颗数、面和修正都落在记录里；非法数量拒绝', () => {
  const record = api.hostDice({ kind: 'dice', count: 3, sides: 6, modifier: 2 }, 'gm');
  assert.ok(record);
  assert.equal(record.values.length, 3);
  assert.equal(record.total, record.values.reduce((s, v) => s + v, 0) + 2);
  assert.equal(record.sides, 6);
  assert.equal(api.hostDice({ kind: 'dice', count: 0, sides: 6 }, 'gm'), null);
  assert.equal(api.hostDice({ kind: 'check', attribute: '不存在', scale: 20 }, 'gm'), null);
});
