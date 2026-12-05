// 小队资料与掷骰面板的 DOM 契约：技能详情能展开，按钮发出的请求形状正确。
import assert from 'node:assert/strict';
import { test, after, afterEach } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-squad-dice-ui-'));
const bundle = join(temp, 'ui.cjs');
await build({
  stdin: {
    contents: `export { SquadPanel } from './src/components/SquadPanel';
export { DicePanel } from './src/components/DicePanel';
export * as React from 'react';
export { createRoot } from 'react-dom/client';
export { act } from 'react';`,
    resolveDir: root,
  },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs',
  jsx: 'automatic', logLevel: 'silent',
  define: { 'import.meta.env': JSON.stringify({}) },
});
after(() => rm(temp, { recursive: true, force: true }));

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const api = createRequire(import.meta.url)(bundle);

const mounted = [];
afterEach(() => {
  for (const { root, container } of mounted) {
    try { api.act(() => root.unmount()); } catch {}
    container.remove();
  }
  mounted.length = 0;
});

function mount(node) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = api.createRoot(container);
  api.act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

const card = {
  id: 'pc-a', name: '甲', color: '#fff', tags: ['收尸人', '序列 9'],
  pathway: '收尸人', sequence: '序列 9', level: 3,
  hp: 10, hpMax: 12, me: 5, meMax: 10,
  attributes: { 力量: 40, 敏捷: 50, 意志: 60, 观察: 70, 智慧: 80, 魅力: 90 },
  story: '在雾里醒来。',
  lifeSkill: { title: '缝补', description: '把破口缝好。' },
  skills: [{
    id: 's1', name: '冥想', pathway: '收尸人', group: '医疗·调养', sequence: 9,
    desc: '静坐收敛心神。', me: 1, range: '自身', target: '自己', judge: '意志', duration: '一个场景',
  }],
};

test('小队面板：显示背景/六维/技能，点技能展开范围与目标', () => {
  const container = mount(api.React.createElement(api.SquadPanel, { cards: [card], ownId: 'pc-a' }));
  const text = container.textContent ?? '';
  assert.match(text, /甲/);
  assert.match(text, /在雾里醒来/);
  assert.match(text, /力量/);
  assert.match(text, /缝补/);
  const row = container.querySelector('.sheet-skill-row');
  assert.ok(row);
  api.act(() => row.click());
  const detail = container.querySelector('.sheet-skill-detail');
  assert.ok(detail);
  assert.match(detail.textContent ?? '', /自身/);
  assert.match(detail.textContent ?? '', /自己/);
});

test('玩家掷骰面板：属性按钮发 check，自由骰按钮发 dice；骰点由主持端算', () => {
  let captured = null;
  const container = mount(api.React.createElement(api.DicePanel, {
    mode: 'player', cards: [card], selectedActorId: 'pc-a', scale: 20,
    records: [], onRequest: (req) => { captured = req; },
  }));
  const attr = container.querySelector('.attr-buttons button');
  assert.ok(attr);
  api.act(() => attr.click());
  assert.deepEqual(captured, { kind: 'check', actorPcId: 'pc-a', attribute: '力量', effect: 'normal', scale: 20 });

  const free = container.querySelector('.dice-free button.primary');
  assert.ok(free);
  api.act(() => free.click());
  assert.equal(captured.kind, 'dice');
  assert.equal(captured.actorPcId, 'pc-a');
  assert.equal(captured.sides, 20);
});
