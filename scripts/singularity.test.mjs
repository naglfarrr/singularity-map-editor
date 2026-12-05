// 主站客户端契约：O-000 建场、角色映射、场次参与者绑定、记账请求体。
// 不连真实主站；用 fetch mock 固定每个请求的输入输出。
import assert from 'node:assert/strict';
import { test, after, beforeEach, afterEach } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-singularity-'));
const bundle = join(temp, 'singularity.cjs');
try { await build({
  stdin: { contents: `export * from './src/runtime/singularity';`, resolveDir: root },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
}); } catch (e) { await rm(temp, { recursive: true, force: true }); throw e; }

const api = createRequire(import.meta.url)(bundle);

const storage = () => {
  const data = new Map();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
  };
};
const saved = {
  localStorage: globalThis.localStorage,
  sessionStorage: globalThis.sessionStorage,
  fetch: globalThis.fetch,
};
const calls = [];
let routes = [];

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  calls.length = 0;
  routes = [];
  globalThis.localStorage = storage();
  globalThis.sessionStorage = storage();
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname;
    const method = init.method ?? 'GET';
    calls.push({ path, method, body: init.body ? JSON.parse(String(init.body)) : null, auth: new Headers(init.headers).get('authorization') });
    for (const route of routes) {
      if (route.method === method && route.path === path) return json(route.body, route.status ?? 200);
    }
    return json({ error: `没有 mock：${method} ${path}` }, 404);
  };
});

afterEach(() => {
  globalThis.localStorage = saved.localStorage;
  globalThis.sessionStorage = saved.sessionStorage;
  globalThis.fetch = saved.fetch;
});
after(async () => { await rm(temp, { recursive: true, force: true }); });

const CARD = {
  id: '11111111-1111-4111-8111-111111111111',
  playerId: '22222222-2222-4222-8222-222222222222',
  playerName: '玩家甲',
  name: '测试角色',
  gender: 'female',
  pathwayName: '收尸人',
  sequenceName: '序列 9',
  hp: 12,
  me: 10,
  str: 40,
  agi: 50,
  wil: 60,
  obs: 70,
  wis: 80,
  cha: 90,
  skills: [{ id: 'skill-a' }, { id: 'skill-b' }],
  version: 7,
};
const CREDITS = { credits: 50, version: 7, entries: [], nextCursor: null };
const TRAUMAS = {
  cards: [{ id: CARD.id, name: CARD.name, version: 7, eligible: true }],
  traumas: [{
    id: '33333333-3333-4333-8333-333333333333',
    definitionId: '44444444-4444-4444-8444-444444444444',
    definitionVersion: 1,
    description: '手抖',
    status: 'active',
    acquiredSessionId: '55555555-5555-4555-8555-555555555555',
    acquiredAt: '2026-01-02T03:04:05.000Z',
    acquiredReason: '目睹事故',
    healedSessionId: null,
    healedAt: null,
    healingReason: null,
  }],
};

function configure() {
  api.saveConfig({ baseUrl: 'http://main.test', token: 'pat_test' });
}

test('角色映射：六维、HP/ME、技能、余额、创伤和主站来源', () => {
  configure();
  const pc = api.mapRemoteCard({ card: CARD, credits: CREDITS, traumas: TRAUMAS }, '#abc', 1234);
  assert.equal(pc.name, '测试角色');
  assert.equal(pc.color, '#abc');
  assert.deepEqual(pc.attributes, { 力量: 40, 敏捷: 50, 意志: 60, 观察: 70, 智慧: 80, 魅力: 90 });
  assert.equal(pc.hp, 12);
  assert.equal(pc.hpMax, 12);
  assert.equal(pc.me, 10);
  assert.equal(pc.meMax, 10);
  assert.deepEqual(pc.skills, ['skill-a', 'skill-b']);
  assert.equal(pc.credits, 50);
  assert.equal(pc.ledgerVersion, 0);
  assert.equal(pc.source.characterId, CARD.id);
  assert.equal(pc.source.playerId, CARD.playerId);
  assert.equal(pc.source.version, 7);
  assert.equal(pc.traumas[0].id, '33333333-3333-4333-8333-333333333333');
  assert.equal(pc.traumas[0].acquiredAt, Date.parse('2026-01-02T03:04:05.000Z'));
  assert.equal(pc.sex, '女');
});

test('导入快照：技能全文、背景故事、生活技能、等级和角色版本一起进 PC', () => {
  configure();
  const card = {
    ...CARD,
    version: 9,
    story: '他在雾里醒来，只记得自己的名字。',
    level: 3,
    avatarGuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    lifeSkill: { title: '缝补', description: '能把破口缝好。', effects: { note: '可公开' } },
    skills: [{
      id: 'skill-a', name: '冥想', orientation: '医疗·调养', tags: ['调养'],
      summary: '静坐收敛心神。', detail: '把杂念清出去，恢复类的入口。', judge: '意志',
      meCost: '1', range: '自身', target: '自己', delay: '无', duration: '一个场景',
      enhancement: '可延长。', actions: ['深呼吸'], comment: '内部备注', effects: { automation: true },
    }],
  };
  const pc = api.mapRemoteCard({ card, credits: CREDITS, traumas: TRAUMAS }, '#abc', 1234);
  assert.equal(pc.source.version, 9);
  assert.equal(pc.story, card.story);
  assert.equal(pc.level, 3);
  assert.equal(pc.lifeSkill.title, '缝补');
  assert.equal(pc.skillCards.length, 1);
  assert.equal(pc.skillCards[0].name, '冥想');
  assert.equal(pc.skillCards[0].range, '自身');
  assert.equal(pc.skillCards[0].target, '自己');
  assert.equal(pc.skillCards[0].comment, '内部备注');
  assert.deepEqual(pc.skillCards[0].effects, { automation: true });
});

test('导入角色时先拉完整详情，再取余额/创伤', async () => {
  configure();
  routes = [
    { method: 'GET', path: `/api/gm/characters/${CARD.id}/import`, body: { ...CARD, story: '背景', skills: [{ id: 'skill-a', name: '冥想', summary: '说明' }] } },
    { method: 'GET', path: `/api/gm/characters/${CARD.id}/credits`, body: CREDITS },
    { method: 'GET', path: `/api/gm/characters/${CARD.id}/traumas`, body: TRAUMAS },
  ];
  const bundle = await api.getCharacterBundle(CARD, 'gm');
  assert.equal(bundle.card.story, '背景');
  assert.equal(bundle.card.skills[0].name, '冥想');
  assert.ok(calls.some((c) => c.path.endsWith('/import')));
});

test('GM 详情接口没有 /import 时退回单角色详情，旧主站也能导入', async () => {
  configure();
  routes = [
    { method: 'GET', path: `/api/gm/characters/${CARD.id}`, body: { ...CARD, story: '旧版背景' } },
    { method: 'GET', path: `/api/gm/characters/${CARD.id}/credits`, body: CREDITS },
    { method: 'GET', path: `/api/gm/characters/${CARD.id}/traumas`, body: TRAUMAS },
  ];
  const bundle = await api.getCharacterBundle(CARD, 'gm');
  assert.equal(bundle.card.story, '旧版背景');
  assert.ok(calls.some((c) => c.path.endsWith('/import')));
  assert.ok(calls.some((c) => c.path.endsWith(`/characters/${CARD.id}`)));
});

test('O-000：按 code 找 moduleId，建场次并逐个绑定玩家/角色', async () => {
  configure();
  routes = [
    { method: 'GET', path: '/api/gm/characters', body: [CARD] },
    { method: 'GET', path: '/api/gm/play-sessions/options/modules', body: [
      { id: '66666666-6666-4666-8666-666666666666', name: '临时跑团', code: 'O-000' },
    ] },
    { method: 'POST', path: '/api/gm/play-sessions', status: 201, body: { id: '77777777-7777-4777-8777-777777777777' } },
    { method: 'PUT', path: '/api/gm/play-sessions/77777777-7777-4777-8777-777777777777/participants/22222222-2222-4222-8222-222222222222', body: { success: true } },
    { method: 'PUT', path: '/api/gm/play-sessions/77777777-7777-4777-8777-777777777777/participants/22222222-2222-4222-8222-222222222222/character', body: { success: true } },
    { method: 'GET', path: '/api/gm/play-sessions/77777777-7777-4777-8777-777777777777/credits', body: {
      sessionVersion: 3, sessionStatus: 'scheduled', entries: [],
      cards: [{ ...CARD, credits: 50, eligible: true }],
    } },
  ];
  const pc = api.mapRemoteCard({ card: CARD, credits: CREDITS, traumas: TRAUMAS }, '#abc');
  const external = await api.startMainSession('第一场', [pc]);
  assert.equal(external.sessionId, '77777777-7777-4777-8777-777777777777');
  assert.equal(external.version, 3);
  const create = calls.find((c) => c.method === 'POST' && c.path === '/api/gm/play-sessions');
  assert.deepEqual(create.body, { moduleId: '66666666-6666-4666-8666-666666666666', title: '第一场' });
  const assign = calls.find((c) => c.method === 'PUT' && c.path.endsWith('/character'));
  assert.deepEqual(assign.body, { characterId: CARD.id });
});

test('追加 PC：主站详情里同一玩家已经有别的角色，直接拒绝且不发写请求', async () => {
  configure();
  routes = [
    { method: 'GET', path: '/api/gm/characters', body: [CARD] },
    { method: 'GET', path: '/api/gm/play-sessions/77777777-7777-4777-8777-777777777777', body: {
      id: '77777777-7777-4777-8777-777777777777',
      status: 'scheduled',
      participants: [{ playerId: CARD.playerId, characterId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
    } },
  ];
  const pc = api.mapRemoteCard({ card: CARD, credits: CREDITS, traumas: TRAUMAS }, '#abc');
  await assert.rejects(
    () => api.addPcToMainSession(pc, '77777777-7777-4777-8777-777777777777'),
    /同一场只能有一个 PC/,
  );
  assert.equal(calls.filter((c) => c.method === 'PUT' || c.method === 'POST').length, 0);
});

test('记账：用场次里的角色版本和 sessionVersion，命令号是 UUID', async () => {
  configure();
  routes = [
    { method: 'GET', path: '/api/gm/play-sessions/77777777-7777-4777-8777-777777777777/credits', body: {
      sessionVersion: 3, sessionStatus: 'scheduled', entries: [],
      cards: [{ id: CARD.id, name: CARD.name, credits: 50, version: 7, eligible: true }],
    } },
    { method: 'POST', path: '/api/gm/play-sessions/77777777-7777-4777-8777-777777777777/credits', status: 201, body: {
      entryId: '88888888-8888-4888-8888-888888888888', credits: 60, version: 8,
    } },
  ];
  const pc = api.mapRemoteCard({ card: CARD, credits: CREDITS, traumas: TRAUMAS }, '#abc');
  const result = await api.postSessionCredit({
    pc, sessionId: '77777777-7777-4777-8777-777777777777', kind: 'income', amount: 10, reason: '报酬',
  });
  assert.equal(result.entryId, '88888888-8888-4888-8888-888888888888');
  assert.equal(result.credits, 60);
  assert.equal(result.version, 8);
  const post = calls.find((c) => c.method === 'POST' && c.path.endsWith('/credits'));
  assert.equal(post.body.characterId, CARD.id);
  assert.equal(post.body.expectedVersion, 7);
  assert.equal(post.body.expectedSessionVersion, 3);
  assert.equal(post.body.kind, 'income');
  assert.equal(post.body.amount, 10);
  assert.equal(post.body.reason, '报酬');
  assert.equal(post.body.source, undefined);
  assert.match(post.body.commandId, /^[0-9a-f-]{36}$/);
  assert.equal(Number.isNaN(Date.parse(post.body.occurredAt)), false);
});

test('主站返回错误：保留状态码和主站消息，不伪造成功', async () => {
  configure();
  routes = [
    { method: 'GET', path: '/api/gm/play-sessions/77777777-7777-4777-8777-777777777777/credits', body: {
      sessionVersion: 3, sessionStatus: 'scheduled', entries: [],
      cards: [{ id: CARD.id, name: CARD.name, credits: 50, version: 7, eligible: true }],
    } },
    { method: 'POST', path: '/api/gm/play-sessions/77777777-7777-4777-8777-777777777777/credits', status: 409, body: { error: '版本冲突' } },
  ];
  const pc = api.mapRemoteCard({ card: CARD, credits: CREDITS, traumas: TRAUMAS }, '#abc');
  await assert.rejects(
    () => api.postSessionCredit({
      pc, sessionId: '77777777-7777-4777-8777-777777777777', kind: 'expense', amount: 5, reason: '车费',
    }),
    (e) => e.status === 409 && e.message === '版本冲突',
  );
});

test('非 GM：GM 列表 403 时退回玩家列表，并标成 player', async () => {
  configure();
  routes = [
    { method: 'GET', path: '/api/gm/characters', status: 403, body: { error: '当前用户不是 GM' } },
    { method: 'GET', path: '/api/player/characters', body: [CARD] },
  ];
  const result = await api.loadCards();
  assert.equal(result.role, 'player');
  assert.equal(result.cards.length, 1);
});
