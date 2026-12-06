import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-online-'));
const serverFile = join(temp, 'server.cjs');
await build({
  entryPoints: [join(root, 'server/index.ts')],
  outfile: serverFile, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const { startServer } = createRequire(import.meta.url)(serverFile);
const servers = [];
after(async () => {
  while (servers.length) await servers.pop().close();
  await rm(temp, { recursive: true, force: true });
});

const storage = () => {
  const m = new Map();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => m.set(k, v),
    removeItem: (k) => m.delete(k),
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
  };
};
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
// 最小内存版 IndexedDB：线上测试要真跑一遍 asset 分块落盘，不装 fake-indexeddb。
// host/player 用两套库，模拟两个浏览器；测试里显式切 __setIDBSide。
const heldIDBKeys = new Set();
const heldIDBRequests = new Map();
globalThis.__holdIDB = (key) => { heldIDBKeys.add(key); };
globalThis.__releaseIDB = (key) => {
  heldIDBKeys.delete(key);
  const runs = heldIDBRequests.get(key) ?? [];
  heldIDBRequests.delete(key);
  for (const run of runs) run();
};
function makeFakeIDB() {
  const stores = new Map();
  const db = {
    createObjectStore(name) { if (!stores.has(name)) stores.set(name, new Map()); },
    transaction(name) {
      const data = stores.get(name) ?? new Map();
      stores.set(name, data);
      const t = { oncomplete: null, onerror: null, onabort: null, error: null };
      const req = (fn, key) => {
        const r = { result: undefined, error: null };
        const run = () => {
          try { r.result = fn(); } catch (e) { r.error = e; }
          setTimeout(() => t.oncomplete?.(), 0);
        };
        if (typeof key === 'string' && heldIDBKeys.has(key)) {
          const runs = heldIDBRequests.get(key) ?? [];
          runs.push(run);
          heldIDBRequests.set(key, runs);
        }
        else setTimeout(run, 0);
        return r;
      };
      const store = {
        get: (key) => req(() => data.get(key), key),
        put: (value, key) => req(() => { data.set(key, value); return key; }, key),
        delete: (key) => req(() => { data.delete(key); return undefined; }, key),
      };
      t.objectStore = () => store;
      return t;
    },
    close() {},
    openRequest() {
      const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      setTimeout(() => { req.onupgradeneeded?.(); req.onsuccess?.(); }, 0);
      return req;
    },
  };
  return db;
}
function installFakeIndexedDB() {
  const host = makeFakeIDB();
  const player = makeFakeIDB();
  let side = 'host';
  globalThis.__setIDBSide = (next) => { side = next; };
  globalThis.indexedDB = { open: () => (side === 'player' ? player : host).openRequest() };
}
installFakeIndexedDB();
globalThis.BroadcastChannel = class { postMessage() {} addEventListener() {} removeEventListener() {} close() {} };
globalThis.window = { setTimeout: () => 0, setInterval: () => 0, addEventListener: () => {}, removeEventListener: () => {}, opener: null, open: () => null };
const load = async (name, role, search) => {
  const file = join(temp, name);
  await build({
    stdin: { contents: `export * from './src/runtime/onlineRoom'; export * from './src/runtime/sync'; export * from './src/core/defaults'; export * from './src/core/store'; export * from './src/runtime/actions'; export * from './src/runtime/media'; export * from './src/runtime/assets'; export * from './src/runtime/trial'; export * from './src/runtime/liveMove';`, resolveDir: root },
    outfile: file, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
    define: { 'import.meta.env': JSON.stringify({ VITE_APP_ROLE: role }) },
  });
  globalThis.location = { origin: role === 'player' ? 'http://localhost:5179' : 'http://localhost:5178', href: `${role === 'player' ? 'http://localhost:5179' : 'http://localhost:5178'}/${search}`, search };
  return createRequire(import.meta.url)(file);
};
const waitFor = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('等待超时');
};

test('线上闭环：主持建房、发房间码、玩家选座加入、hello/world/say 双向', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', playerOrigin: 'http://localhost:5179', allowNoOrigin: true });
  servers.push(server);
  const url = `ws://127.0.0.1:${server.port}`;

  const host = await load('host.cjs', 'host', '');
  const w = host.emptyWorld();
  w.party = [{ id: 'pc', name: '甲', tags: [], color: '#fff' }];
  host.replaceWorld(w);
  w.maps[0].spawn = { x: 1, y: 1 };
  host.setUI({ mapId: w.maps[0].id });
  const hostSeen = [];
  host.listen((m, _source, from) => hostSeen.push({ type: m.type, from }));
  const localWindow = { closed: false, messages: [], postMessage(data) { this.messages.push(data); } };
  globalThis.window.open = () => localWindow;
  host.openPlayerWindow('pc');
  const created = await host.createOnlineHostRoom([{ id: 'pc', label: '甲' }], url);
  assert.ok(localWindow.messages.some((m) => m.type === 'clear')); // 切线上前旧本地窗口要收到 clear
  assert.ok(created.roomId);
  const u = new URL(created.joinUrl);
  assert.equal(u.searchParams.get('view'), 'player');
  assert.equal(u.searchParams.get('room'), created.code);

  const player = await load('player.cjs', 'player', u.search);
  const joined = await player.joinOnlinePlayer(created.code, 'pc', url);
  assert.ok(joined.binding);
  await waitFor(() => host.pcIdForBinding(joined.binding) === 'pc');

  host.listenAsEditor(() => host.send({ type: 'world', world: host.getWorld() }));
  const playerSeen = [];
  player.listenAsPlayer((m) => playerSeen.push(m), { online: true, binding: joined.binding });
  await waitFor(() => playerSeen.some((m) => m.type === 'world' && m.world.viewerId === 'pc'));
  assert.ok(hostSeen.some((m) => m.type === 'hello' && m.from === joined.binding));

  host.update((d) => { d.media.push({ id: 'm1', name: '图', mime: 'image/png', size: 1, key: 'k1' }); d.media.push({ id: 'm2', name: '本地', mime: 'audio/mpeg', size: 1, key: 'k2' });  });
  const seenBefore = playerSeen.length;
  host.playMedia('m1', '图', true);
  await waitFor(() => playerSeen.slice(seenBefore).some((m) => m.type === 'play'));
  const played = playerSeen.slice(seenBefore).find((m) => m.type === 'play');
  assert.ok(played);
  assert.equal(played.mediaId, 'k1'); // 内容 key，玩家拿它去走 asset 分块
  assert.equal(played.blob, undefined); // 线上不把 Blob 塞进 relay

  // 广播中的 key 应该进了这个 binding 的 allow；真跑一遍分块：主持端从 IndexedDB 读，玩家端拼回并落盘。
  const bytes = new Uint8Array(1_048_576).fill(7);
  await host.putRaw('k1', new Blob([bytes], { type: 'image/png' }));
  await host.putRaw('k2', new Blob([new Uint8Array([6])], { type: 'audio/mpeg' }));
  const readyKeys = [];
  const assetFails = [];
  const assetProgress = [];
  const hostTransferDuring = [];
  const hostStatsSamples = [];
  let statEvents = 0;
  const assets = player.createAssetReceiver({
    send: player.send,
    load: async () => undefined, // 模拟另一个浏览器：玩家本地没有这份文件，必须先请求
    save: async (key, blob) => {
      globalThis.__setIDBSide('player');
      try { await player.putRaw(key, blob); } finally { globalThis.__setIDBSide('host'); }
    },
    onReady: (k) => readyKeys.push(k),
    onFail: (k, r) => assetFails.push([k, r]),
    onProgress: (k, received, total) => { assetProgress.push([k, received, total]); const st = host.assetTransferStats(); hostTransferDuring.push(st.players); hostStatsSamples.push(st); },
  });
  const offAssets = player.listenAsPlayer((m) => { if (player.isAssetMessage(m)) assets.handle(m); }, { online: true, binding: joined.binding });
  const offStats = host.subscribeAssetTransferStats(() => { statEvents++; });
  const assetSeenBefore = playerSeen.length;
  void assets.retry(['k1']);
  await waitFor(() => readyKeys.includes('k1'));
  assert.deepEqual(assetFails, []);
  assert.ok(assetProgress.some(([k, received, total]) => k === 'k1' && received === bytes.length && total === bytes.length));
  assert.ok(hostTransferDuring.some((n) => n === 1)); // 玩家收到时主持端 dock 能看到 1 个在传
  const liveStats = hostStatsSamples.find((st) => st.bytes > 0);
  assert.ok(liveStats);
  assert.equal(liveStats.players, 1);
  assert.equal(liveStats.totalBytes, bytes.length);
  assert.equal(liveStats.queued, 0);
  assert.equal(liveStats.bindings.length, 1);
  assert.equal(liveStats.bindings[0].binding, joined.binding);
  assert.equal(liveStats.bindings[0].pcId, 'pc');
  assert.equal(liveStats.bindings[0].name, '甲');
  assert.equal(liveStats.inFlight, 1);
  assert.equal(liveStats.bindings[0].inFlight, 1);
  assert.ok(liveStats.bindings[0].bytes > 0);
  assert.ok(liveStats.rate > 0);
  await waitFor(() => host.assetTransferStats().players === 0);
  await waitFor(() => statEvents >= 2);
  const rateAt = Date.now();
  assert.equal(host.rateFromSamples([{ at: rateAt - 1000, bytes: 0 }, { at: rateAt, bytes: 1000 }], rateAt), 1000);
  assert.equal(host.rateFromSamples([{ at: rateAt - 1000, bytes: 0 }, { at: rateAt, bytes: 1000 }], rateAt + 1000), 500);
  assert.equal(host.rateFromSamples([{ at: rateAt - 1000, bytes: 0 }, { at: rateAt, bytes: 1000 }], rateAt + 1900), 500);
  assert.equal(host.rateFromSamples([{ at: rateAt - 1000, bytes: 0 }, { at: rateAt, bytes: 1000 }], rateAt + 2000), 0);
  assert.equal(host.rateFromSamples([{ at: rateAt - 1000, bytes: 0 }, { at: rateAt, bytes: 1000 }], rateAt + 2001), 0);
  assert.equal(host.rateFromSamples([{ at: rateAt - 1000, bytes: 0 }, { at: rateAt, bytes: 1000 }], rateAt + 2500), 0);
  offStats();
  globalThis.__setIDBSide('player');
  const raw = await player.getRaw('k1');
  globalThis.__setIDBSide('host');
  assert.ok(raw);
  assert.deepEqual([...new Uint8Array(await raw.arrayBuffer())], [...bytes]);
  const assetMsgs = playerSeen.slice(assetSeenBefore);
  assert.ok(assetMsgs.some((m) => m.type === 'asset-start' && m.key === 'k1'));
  assert.ok(assetMsgs.some((m) => m.type === 'asset-chunk' && m.key === 'k1'));
  assert.ok(assetMsgs.some((m) => m.type === 'asset-end' && m.key === 'k1' && m.bytes === bytes.length));
  offAssets();

  // 整条 flow watchdog：load 卡住时 60 秒（测试里压到 25ms）收掉账本，释放后也不再发块。
  const realTimer = globalThis.setTimeout;
  try {
    globalThis.setTimeout = (fn, ms, ...args) => realTimer(fn, ms === 60_000 ? 25 : ms, ...args);
    globalThis.__holdIDB('k1');
    const hangBefore = playerSeen.length;
    player.send({ type: 'asset-request', requestId: 'r-flow-hang', keys: ['k1'] });
    await waitFor(() => host.assetTransferStats().players === 1);
    await waitFor(() => host.assetTransferStats().players === 0);
    globalThis.__releaseIDB('k1');
    await new Promise((r) => realTimer(r, 30));
    assert.equal(playerSeen.slice(hangBefore).some((m) => m.requestId === 'r-flow-hang'), false);
  } finally {
    globalThis.__releaseIDB('k1');
    globalThis.setTimeout = realTimer;
  }

  // 同一条 binding 第三条在途请求先排队；前两条结束后，第三条仍要传完，不能直接漏图。
  const capBefore = playerSeen.length;
  const capIds = new Set(['r-cap1', 'r-cap2', 'r-cap3']);
  player.send({ type: 'asset-request', requestId: 'r-cap1', keys: ['k1'] });
  player.send({ type: 'asset-request', requestId: 'r-cap2', keys: ['k1'] });
  player.send({ type: 'asset-request', requestId: 'r-cap3', keys: ['k1'] });
  await waitFor(() => {
    const ended = new Set(playerSeen.slice(capBefore).filter((m) => m.type === 'asset-end' && capIds.has(m.requestId)).map((m) => m.requestId));
    return ended.size === 3;
  });
  assert.equal(playerSeen.slice(capBefore).some((m) => m.type === 'asset-fail' && m.requestId === 'r-cap3'), false);
  await waitFor(() => host.assetTransferStats().players === 0);

  // 队列上限 8：2 条在途 + 8 条排队 = 10 条能进；第 11/12 条才 forbidden。
  const queueBefore = playerSeen.length;
  const queueIds = Array.from({ length: 12 }, (_, i) => `r-q${i}`);
  for (const requestId of queueIds) player.send({ type: 'asset-request', requestId, keys: ['k1'] });
  await waitFor(() => {
    const ended = new Set(playerSeen.slice(queueBefore).filter((m) => m.type === 'asset-end' && queueIds.includes(m.requestId)).map((m) => m.requestId));
    const failed = new Set(playerSeen.slice(queueBefore).filter((m) => m.type === 'asset-fail' && queueIds.includes(m.requestId)).map((m) => m.requestId));
    return ended.size >= 10 && failed.size === 2;
  }, 5000);
  await waitFor(() => host.assetTransferStats().players === 0);

  // 排队 watchdog：两条 active 占着，第三条排队超过 120 秒（测试压到 25ms）要回 forbidden，不能一直挂着。
  const queueTimerReal = globalThis.setTimeout;
  try {
    globalThis.setTimeout = (fn, ms, ...args) => queueTimerReal(fn, ms === 120_000 ? 25 : ms, ...args);
    const timeoutBefore = playerSeen.length;
    player.send({ type: 'asset-request', requestId: 'r-timeout-active1', keys: ['k1'] });
    player.send({ type: 'asset-request', requestId: 'r-timeout-active2', keys: ['k1'] });
    player.send({ type: 'asset-request', requestId: 'r-timeout-queued', keys: ['k1'] });
    await waitFor(() => playerSeen.slice(timeoutBefore).some((m) => m.type === 'asset-fail' && m.requestId === 'r-timeout-queued' && m.reason === 'forbidden'));
    await waitFor(() => host.assetTransferStats().players === 0);
    await new Promise((r) => queueTimerReal(r, 80));
    await waitFor(() => host.assetTransferStats().requests === 0);
    assert.equal(playerSeen.slice(timeoutBefore).some((m) => m.requestId === 'r-timeout-queued' && (m.type === 'asset-start' || m.type === 'asset-end')), false, '队列 timer reject 后不能又被 drain 启动');
  } finally {
    globalThis.setTimeout = queueTimerReal;
  }

  // 同一个 requestId 在途时再来一条：不能开第二条，直接回 forbidden。
  const dupBefore = playerSeen.length;
  player.send({ type: 'asset-request', requestId: 'r-dup', keys: ['k1'] });
  player.send({ type: 'asset-request', requestId: 'r-dup', keys: ['k1'] });
  await waitFor(() => playerSeen.slice(dupBefore).some((m) => m.type === 'asset-fail' && m.requestId === 'r-dup' && m.reason === 'forbidden'));
  // 第一条可能还在排队（不占 players），所以不能只等 players===0——要等它自己传完。
  await waitFor(() => playerSeen.slice(dupBefore).some((m) => m.type === 'asset-end' && m.requestId === 'r-dup'), 5000);
  await waitFor(() => host.assetTransferStats().players === 0);
  const dupMsgs = playerSeen.slice(dupBefore);
  assert.equal(dupMsgs.filter((m) => m.type === 'asset-start' && m.requestId === 'r-dup').length, 1, '第一条 r-dup 只能开一次');
  assert.equal(dupMsgs.some((m) => m.type === 'asset-end' && m.requestId === 'r-dup'), true, '第一条 r-dup 要正常传完');

  // 排队中的整条请求 cancel：直接从队列拿掉，不启动、不发 fail，也不影响 active 的两条。
  const wholeBefore = playerSeen.length;
  player.send({ type: 'asset-request', requestId: 'r-qcancel-hold1', keys: ['k1'] });
  player.send({ type: 'asset-request', requestId: 'r-qcancel-hold2', keys: ['k1'] });
  player.send({ type: 'asset-request', requestId: 'r-qcancel', keys: ['k1'] });
  await waitFor(() => host.assetTransferStats().requests === 2);
  player.send({ type: 'asset-cancel', requestId: 'r-qcancel' });
  await waitFor(() => host.assetTransferStats().players === 0);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(playerSeen.slice(wholeBefore).some((m) => m.requestId === 'r-qcancel'), false);

  // 排队中的请求被单 key cancel：只拿掉 k2，剩下的 k1 仍要传完，不能整条被删。
  const singleBefore = playerSeen.length;
  player.send({ type: 'asset-request', requestId: 'r-hold1', keys: ['k1'] });
  player.send({ type: 'asset-request', requestId: 'r-hold2', keys: ['k1'] });
  player.send({ type: 'asset-request', requestId: 'r-single', keys: ['k1', 'k2'] });
  await waitFor(() => host.assetTransferStats().requests === 2);
  player.send({ type: 'asset-cancel', requestId: 'r-single', key: 'k2' });
  await waitFor(() => {
    const msgs = playerSeen.slice(singleBefore);
    return msgs.some((m) => m.type === 'asset-end' && m.requestId === 'r-single' && m.key === 'k1');
  }, 6000);
  await waitFor(() => host.assetTransferStats().players === 0);
  const singleMsgs = playerSeen.slice(singleBefore);
  assert.equal(singleMsgs.some((m) => m.type === 'asset-end' && m.requestId === 'r-single' && m.key === 'k2'), false);
  assert.equal(singleMsgs.some((m) => m.type === 'asset-fail' && m.requestId === 'r-single'), false);

  // 一条请求里两个 key：前一个 start 后，后一个还在队列里，dock 应该看得到 queued=1。
  const queueStats = [];
  const offQueueStats = host.subscribeAssetTransferStats(() => queueStats.push(host.assetTransferStats()));
  player.send({ type: 'asset-request', requestId: 'r-queued', keys: ['k1', 'k2'] });
  await waitFor(() => queueStats.some((st) => st.queued === 1 && st.players === 1));
  // k2 forbidden 后要从排队里拿掉，不能一直算 queued。
  await waitFor(() => queueStats.some((st) => st.queued === 0 && st.players === 1));
  offQueueStats();
  await waitFor(() => host.assetTransferStats().players === 0);

  // 玩家 cancel 整个请求：账本要马上收起，不能等 serve 下一次检查。
  player.send({ type: 'asset-request', requestId: 'r-cancel', keys: ['k1'] });
  await waitFor(() => host.assetTransferStats().players === 1);
  player.send({ type: 'asset-cancel', requestId: 'r-cancel' });
  await waitFor(() => host.assetTransferStats().players === 0);

  // 停止广播后，allow 只保留 world 真用到的媒体；这个文件没挂在任何物件上，应该立刻变成 forbidden。
  host.stopMedia();
  await waitFor(() => playerSeen.some((m) => m.type === 'stop'));
  const stoppedBefore = playerSeen.length;
  player.send({ type: 'asset-request', requestId: 'r2', keys: ['k1'] });
  await waitFor(() => playerSeen.slice(stoppedBefore).some((m) => m.type === 'asset-fail' && m.key === 'k1' && m.reason === 'forbidden'));

  // 广播中再点「▶ 仅主持人」：必须先给玩家 stop，并把广播 key 的 allow 收走；否则玩家永远停不下来。
  const replayBefore = playerSeen.length;
  host.playMedia('m1', '图', true);
  await waitFor(() => playerSeen.slice(replayBefore).some((m) => m.type === 'play'));
  const localPlayBefore = playerSeen.length;
  host.playMedia('m2', '本地', false);
  await waitFor(() => playerSeen.slice(localPlayBefore).some((m) => m.type === 'stop'));
  host.stopMedia();
  assert.equal(host.getUI().nowPlaying, null);
  const afterLocalBefore = playerSeen.length;
  player.send({ type: 'asset-request', requestId: 'r3', keys: ['k1'] });
  await waitFor(() => playerSeen.slice(afterLocalBefore).some((m) => m.type === 'asset-fail' && m.key === 'k1' && m.reason === 'forbidden'));

  // 试玩开始前还广播着：先给真实玩家发 stop、收走广播 key；试玩结束不自动恢复。
  host.playMedia('m1', '图', true);
  await waitFor(() => playerSeen.slice(afterLocalBefore).some((m) => m.type === 'play'));
  const trialBefore = playerSeen.length;
  host.startTrial();
  assert.ok(host.getUI().trial);
  await waitFor(() => playerSeen.slice(trialBefore).some((m) => m.type === 'stop'));
  assert.equal(host.getUI().nowPlaying, null);
  const trialAssetBefore = playerSeen.length;
  player.send({ type: 'asset-request', requestId: 'r-trial', keys: ['k1'] });
  await waitFor(() => playerSeen.slice(trialAssetBefore).some((m) => m.type === 'asset-fail' && m.key === 'k1' && m.reason === 'forbidden'));
  host.endTrial();
  assert.equal(host.getUI().trial, null);
  assert.equal(host.getUI().nowPlaying, null);

  player.send({ type: 'say', text: '你好', targetTokenId: null });
  await waitFor(() => hostSeen.some((m) => m.type === 'say' && m.from === joined.binding));

  // 刷新玩家端：切回本地再凭 playerToken 重连，binding 不变，主持人补一份 world。
  player.useLocalTransport();
  const re = await player.reconnectOnlinePlayer(url);
  assert.equal(re.binding, joined.binding);
  const playerSeenAgain = [];
  player.listenAsPlayer((m) => playerSeenAgain.push(m), { online: true, binding: re.binding });
  await waitFor(() => playerSeenAgain.some((m) => m.type === 'world' && m.world.viewerId === 'pc'));

  const closed = [];
  player.onOnlinePlayerClosed((reason) => closed.push(reason));
  await host.closeOnlineHostRoom();
  await waitFor(() => closed.includes('host-closed'));
  assert.equal(player.savedSessionForCode(created.code), null);
});

test('线上正式带团：玩家自由走一格，主持人能暂停/关闭', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', playerOrigin: 'http://localhost:5179', allowNoOrigin: true });
  servers.push(server);
  const url = `ws://127.0.0.1:${server.port}`;

  const host = await load('host-live.cjs', 'host', '');
  const w = host.emptyWorld();
  const map = w.maps[0];
  map.autoFog = false;
  map.spawn = { x: 4, y: 4 };
  map.tokens = [{ id: 't1', pcId: 'pc', name: '甲', color: '#fff', x: 4, y: 4 }];
  w.party = [{ id: 'pc', name: '甲', tags: [], color: '#fff' }];
  w.playerMapId = map.id;
  host.replaceWorld(w);
  host.setUI({ mapId: map.id, mode: 'run', liveMove: { enabled: false, paused: [] } });
  const created = await host.createOnlineHostRoom([{ id: 'pc', label: '甲' }], url);
  assert.equal(host.getUI().liveMove.enabled, true, '开房默认允许玩家移动');

  const u = new URL(created.joinUrl);
  const player = await load('player-live.cjs', 'player', u.search);
  const joined = await player.joinOnlinePlayer(created.code, 'pc', url);
  await waitFor(() => host.pcIdForBinding(joined.binding) === 'pc');

  host.listenAsEditor(() => host.send({ type: 'world', world: host.getWorld() }));
  const seen = [];
  player.listenAsPlayer((m) => seen.push(m), { online: true, binding: joined.binding });
  await waitFor(() => seen.some((m) => m.type === 'world' && m.world.moveFlags?.allowed === true));
  const first = seen.find((m) => m.type === 'world' && m.world.moveFlags?.allowed === true);
  assert.equal(first.world.moveFlags.allowed, true);

  // 线上自由移动：换方向时一次按键就转身并走一格，回执里带最终位置，玩家端不必等整份 world。
  player.send({ type: 'move', dx: 0, dy: -1, id: 'm1' });
  await waitFor(() => seen.some((m) => m.type === 'move-result' && m.id === 'm1' && m.kind === 'move'));
  const ack = seen.find((m) => m.type === 'move-result' && m.id === 'm1');
  assert.equal(ack.token?.facing, '北');
  assert.deepEqual([ack.token?.x, ack.token?.y], [4, 3]);
  let tok = host.findMap(host.getWorld(), map.id).tokens.find((t) => t.id === 't1');
  assert.equal(tok.facing, '北');
  assert.deepEqual([tok.x, tok.y], [4, 3]);

  player.send({ type: 'move', dx: 0, dy: -1, id: 'm2' });
  await waitFor(() => seen.some((m) => m.type === 'move-result' && m.id === 'm2' && m.kind === 'move'));
  tok = host.findMap(host.getWorld(), map.id).tokens.find((t) => t.id === 't1');
  assert.deepEqual([tok.x, tok.y], [4, 2]);

  // 主持人推一份世界，玩家端看到位置真的变了。
  host.send({ type: 'world', world: host.getWorld() });
  await waitFor(() => seen.some((m) => m.type === 'world'
    && m.world.maps[0]?.tokens.some((t) => t.pcId === 'pc' && t.x === 4 && t.y === 2)));

  // 按角色暂停：玩家收到 moveFlags，按键被主持人拒绝，棋子不动。
  host.setLivePlayerPaused('pc', true);
  await waitFor(() => seen.some((m) => m.type === 'world'
    && m.world.moveFlags?.allowed === false && m.world.moveFlags?.paused === true));
  const beforePause = host.findMap(host.getWorld(), map.id).tokens.find((t) => t.id === 't1');
  player.send({ type: 'move', dx: 1, dy: 0 });
  await waitFor(() => seen.some((m) => m.type === 'move-result' && m.ok === false && /暂停/.test(m.msg)));
  tok = host.findMap(host.getWorld(), map.id).tokens.find((t) => t.id === 't1');
  assert.deepEqual([tok.x, tok.y], [beforePause.x, beforePause.y]);

  // 关掉总开关：同样拒绝，理由是“关闭”。
  host.setLivePlayerPaused('pc', false);
  host.setLiveMoveEnabled(false);
  await waitFor(() => seen.some((m) => m.type === 'world'
    && m.world.moveFlags?.allowed === false && /关闭/.test(m.world.moveFlags.reason ?? '')));
  player.send({ type: 'move', dx: 1, dy: 0 });
  await waitFor(() => seen.some((m) => m.type === 'move-result' && m.ok === false && /关闭/.test(m.msg)));

  await host.closeOnlineHostRoom();
});

test('watchdog 收掉 active 后队列继续；reset 清掉排队请求', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', playerOrigin: 'http://localhost:5179', allowNoOrigin: true });
  servers.push(server);
  const url = `ws://127.0.0.1:${server.port}`;

  const host = await load('host2.cjs', 'host', '');
  const w = host.emptyWorld();
  w.party = [{ id: 'pc', name: '甲', tags: [], color: '#fff' }];
  host.replaceWorld(w);
  w.maps[0].spawn = { x: 1, y: 1 };
  host.setUI({ mapId: w.maps[0].id });
  host.update((d) => { d.media.push({ id: 'm1', name: '图', mime: 'image/png', size: 1_048_576, key: 'k1' }); });
  await host.putRaw('k1', new Blob([new Uint8Array(1_048_576).fill(9)], { type: 'image/png' }));
  const localWindow = { closed: false, messages: [], postMessage(data) { this.messages.push(data); } };
  globalThis.window.open = () => localWindow;
  host.openPlayerWindow('pc');
  const created = await host.createOnlineHostRoom([{ id: 'pc', label: '甲' }], url);
  const u = new URL(created.joinUrl);
  const player = await load('player2.cjs', 'player', u.search);
  const joined = await player.joinOnlinePlayer(created.code, 'pc', url);
  await waitFor(() => host.pcIdForBinding(joined.binding) === 'pc');
  host.listenAsEditor(() => host.send({ type: 'world', world: host.getWorld() }));
  const playerSeen = [];
  player.listenAsPlayer((m) => playerSeen.push(m), { online: true, binding: joined.binding });
  await waitFor(() => playerSeen.some((m) => m.type === 'world' && m.world.viewerId === 'pc'));

  const playBefore = playerSeen.length;
  host.playMedia('m1', '图', true);
  await waitFor(() => playerSeen.slice(playBefore).some((m) => m.type === 'play'));

  // 一块之后卡住切片：ticker 要把速率从正数刷成 0；flow 结束后 ticker 不再通知。
  const tickerStats = [];
  const offTicker = host.subscribeAssetTransferStats(() => tickerStats.push(host.assetTransferStats()));
  const realArrayBuffer = Blob.prototype.arrayBuffer;
  const pending = [];
  let sliced = 0;
  Blob.prototype.arrayBuffer = function () {
    sliced++;
    if (sliced === 1) return realArrayBuffer.call(this);
    return new Promise((resolve, reject) => { pending.push(() => realArrayBuffer.call(this).then(resolve, reject)); });
  };
  try {
    player.send({ type: 'asset-request', requestId: 'r-ticker', keys: ['k1'] });
    await waitFor(() => host.assetTransferStats().requests === 1 && host.assetTransferStats().bytes > 0 && host.assetTransferStats().rate > 0);
    await waitFor(() => host.assetTransferStats().requests === 1 && host.assetTransferStats().rate === 0, 5000);
    assert.ok(tickerStats.some((st) => st.requests === 1 && st.bytes > 0 && st.rate === 0), '一块之后没新块，ticker 要把速率刷成 0');
  } finally {
    Blob.prototype.arrayBuffer = realArrayBuffer;
    for (const release of pending) release();
  }
  await waitFor(() => host.assetTransferStats().requests === 0, 6000);
  const tickerEnd = tickerStats.length;
  const afterEndSet = globalThis.setTimeout;
  let ticks500 = 0;
  globalThis.setTimeout = (fn, ms, ...args) => { if (ms === 500) ticks500++; return afterEndSet(fn, ms, ...args); };
  try {
    await new Promise((r) => afterEndSet(r, 700));
  } finally {
    globalThis.setTimeout = afterEndSet;
  }
  assert.equal(ticks500, 0, 'flow 结束后不能再排 500ms ticker');
  assert.equal(tickerStats.length, tickerEnd, 'flow 结束后 ticker 不再通知');
  offTicker();

  // 快 flow 结束前 ticker 已排上，endAssetFlow 要把它清掉，不能留一个空转 timer。
  const quickSet = globalThis.setTimeout;
  const quickClear = globalThis.clearTimeout;
  const tickIds = new Set();
  const cleared = new Set();
  let fakeTickId = 0;
  // 500ms ticker 不真跑：假 handle 一定还在 pending，flow 结束时必须被 clearTimeout 清掉。
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 500) { const id = ++fakeTickId; tickIds.add(id); return id; }
    return quickSet(fn, ms, ...args);
  };
  globalThis.clearTimeout = (id) => { if (tickIds.has(id)) cleared.add(id); return quickClear(id); };
  try {
    const clearBefore = playerSeen.length;
    player.send({ type: 'asset-request', requestId: 'r-ticker-clear', keys: ['k1'] });
    await waitFor(() => host.assetTransferStats().requests === 0 && playerSeen.slice(clearBefore).some((m) => m.type === 'asset-end' && m.requestId === 'r-ticker-clear'), 6000);
    assert.ok([...tickIds].some((id) => cleared.has(id)), 'flow 结束时清掉空闲 ticker');
  } finally {
    globalThis.setTimeout = quickSet;
    globalThis.clearTimeout = quickClear;
  }

  // 一个 binding 有两条 flow 时，结束其中一条不能把 ticker 清掉；最后一条结束才清。
  const manySet = globalThis.setTimeout;
  const manyClear = globalThis.clearTimeout;
  const manyTicks = new Set();
  const manyCleared = new Set();
  let manyId = 0;
  globalThis.setTimeout = (fn, ms, ...args) => { if (ms === 500) { const id = ++manyId; manyTicks.add(id); return id; } return manySet(fn, ms, ...args); };
  globalThis.clearTimeout = (id) => { if (manyTicks.has(id)) manyCleared.add(id); return manyClear(id); };
  const realArrayBuffer2 = Blob.prototype.arrayBuffer;
  const pending2 = [];
  let sliced2 = 0;
  Blob.prototype.arrayBuffer = function () {
    sliced2++;
    if (sliced2 === 1) return realArrayBuffer2.call(this);
    return new Promise((resolve, reject) => { pending2.push(() => realArrayBuffer2.call(this).then(resolve, reject)); });
  };
  try {
    player.send({ type: 'asset-request', requestId: 'r-many-a', keys: ['k1'] });
    await waitFor(() => host.assetTransferStats().requests === 1);
    player.send({ type: 'asset-request', requestId: 'r-many-b', keys: ['k1'] });
    await waitFor(() => host.assetTransferStats().requests === 2);
    player.send({ type: 'asset-cancel', requestId: 'r-many-b' });
    await waitFor(() => host.assetTransferStats().requests === 1);
    assert.equal(manyCleared.size, 0, '还有 flow 时不能清 ticker');
    Blob.prototype.arrayBuffer = realArrayBuffer2;
    for (const release of pending2) release();
    await waitFor(() => host.assetTransferStats().requests === 0, 6000);
    assert.ok([...manyTicks].some((id) => manyCleared.has(id)), '最后一条 flow 结束才清 ticker');
  } finally {
    Blob.prototype.arrayBuffer = realArrayBuffer2;
    for (const release of pending2) release();
    globalThis.setTimeout = manySet;
    globalThis.clearTimeout = manyClear;
  }

  // 两条 load 卡住的 active 被 watchdog 收掉；第三条排队，旧 serve 释放后要继续。
  const abortTimer = globalThis.setTimeout;
  const abortBefore = playerSeen.length;
  try {
    globalThis.setTimeout = (fn, ms, ...args) => abortTimer(fn, ms === 60_000 ? 100 : ms, ...args);
    globalThis.__holdIDB('k1');
    player.send({ type: 'asset-request', requestId: 'r-abort1', keys: ['k1'] });
    player.send({ type: 'asset-request', requestId: 'r-abort2', keys: ['k1'] });
    player.send({ type: 'asset-request', requestId: 'r-abort-queued', keys: ['k1'] });
    await waitFor(() => host.assetTransferStats().requests === 2);
    await waitFor(() => host.assetTransferStats().requests === 0);
    globalThis.setTimeout = abortTimer;
  } finally {
    globalThis.__releaseIDB('k1');
    globalThis.setTimeout = abortTimer;
  }
  await waitFor(() => playerSeen.slice(abortBefore).some((m) => m.type === 'asset-end' && m.requestId === 'r-abort-queued'), 6000);
  const abortMsgs = playerSeen.slice(abortBefore);
  assert.equal(abortMsgs.some((m) => (m.requestId === 'r-abort1' || m.requestId === 'r-abort2') && (m.type === 'asset-start' || m.type === 'asset-end')), false);
  await waitFor(() => host.assetTransferStats().requests === 0);

  // reset 同时清 active 账本和排队请求：不能留下一条会在后面启动的请求。
  const resetBefore = playerSeen.length;
  const resetSet = globalThis.setTimeout;
  const resetClear = globalThis.clearTimeout;
  const resetTicks = new Set();
  const resetCleared = new Set();
  let resetId = 0;
  globalThis.setTimeout = (fn, ms, ...args) => { if (ms === 500) { const id = ++resetId; resetTicks.add(id); return id; } return resetSet(fn, ms, ...args); };
  globalThis.clearTimeout = (id) => { if (resetTicks.has(id)) resetCleared.add(id); return resetClear(id); };
  globalThis.__holdIDB('k1');
  try {
    player.send({ type: 'asset-request', requestId: 'r-reset1', keys: ['k1'] });
    player.send({ type: 'asset-request', requestId: 'r-reset2', keys: ['k1'] });
    player.send({ type: 'asset-request', requestId: 'r-reset-queued', keys: ['k1'] });
    await waitFor(() => host.assetTransferStats().requests === 2);
    host.resetPlayerBindings();
    await waitFor(() => host.assetTransferStats().players === 0);
    assert.equal(host.pcIdForBinding(joined.binding), null, 'reset 要清掉 binding');
    assert.ok([...resetTicks].some((id) => resetCleared.has(id)), 'reset 要清掉空闲 ticker');
  } finally {
    globalThis.__releaseIDB('k1');
    globalThis.setTimeout = resetSet;
    globalThis.clearTimeout = resetClear;
  }
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(host.assetTransferStats().requests, 0);
  assert.equal(playerSeen.slice(resetBefore).some((m) => m.requestId === 'r-reset-queued'), false);

  await host.closeOnlineHostRoom();
  assert.ok(created.roomId);
});

test('换工程时清掉空闲 ticker', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', playerOrigin: 'http://localhost:5179', allowNoOrigin: true });
  servers.push(server);
  const url = `ws://127.0.0.1:${server.port}`;
  const host = await load('host4.cjs', 'host', '');
  const w = host.emptyWorld();
  w.party = [{ id: 'pc', name: '甲', tags: [], color: '#fff' }];
  host.replaceWorld(w);
  w.maps[0].spawn = { x: 1, y: 1 };
  host.setUI({ mapId: w.maps[0].id });
  host.update((d) => { d.media.push({ id: 'm1', name: '图', mime: 'image/png', size: 1_048_576, key: 'k1' }); });
  await host.putRaw('k1', new Blob([new Uint8Array(1_048_576).fill(9)], { type: 'image/png' }));
  globalThis.window.open = () => ({ closed: false, messages: [], postMessage() {} });
  host.openPlayerWindow('pc');
  const created = await host.createOnlineHostRoom([{ id: 'pc', label: '甲' }], url);
  const u = new URL(created.joinUrl);
  const player = await load('player4.cjs', 'player', u.search);
  const joined = await player.joinOnlinePlayer(created.code, 'pc', url);
  await waitFor(() => host.pcIdForBinding(joined.binding) === 'pc');
  host.listenAsEditor(() => host.send({ type: 'world', world: host.getWorld() }));
  const playerSeen = [];
  player.listenAsPlayer((m) => playerSeen.push(m), { online: true, binding: joined.binding });
  await waitFor(() => playerSeen.some((m) => m.type === 'world' && m.world.viewerId === 'pc'));
  const playBefore = playerSeen.length;
  host.playMedia('m1', '图', true);
  await waitFor(() => playerSeen.slice(playBefore).some((m) => m.type === 'play'));

  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const tickIds = new Set();
  const cleared = new Set();
  let id = 0;
  globalThis.setTimeout = (fn, ms, ...args) => { if (ms === 500) { const next = ++id; tickIds.add(next); return next; } return realSet(fn, ms, ...args); };
  globalThis.clearTimeout = (handle) => { if (tickIds.has(handle)) cleared.add(handle); return realClear(handle); };
  globalThis.__holdIDB('k1');
  try {
    player.send({ type: 'asset-request', requestId: 'r-project', keys: ['k1'] });
    await waitFor(() => host.assetTransferStats().requests === 1);
    host.replaceWorld(host.getWorld());
    await waitFor(() => host.assetTransferStats().players === 0);
    assert.ok([...tickIds].some((handle) => cleared.has(handle)), '换工程要清掉空闲 ticker');
  } finally {
    globalThis.__releaseIDB('k1');
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
  await host.closeOnlineHostRoom();
});

test('重新登记和断线时清掉空闲 ticker', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', playerOrigin: 'http://localhost:5179', allowNoOrigin: true });
  servers.push(server);
  const url = `ws://127.0.0.1:${server.port}`;
  const host = await load('host5.cjs', 'host', '');
  const w = host.emptyWorld();
  w.party = [{ id: 'pc', name: '甲', tags: [], color: '#fff' }];
  host.replaceWorld(w);
  w.maps[0].spawn = { x: 1, y: 1 };
  host.setUI({ mapId: w.maps[0].id });
  host.update((d) => { d.media.push({ id: 'm1', name: '图', mime: 'image/png', size: 1_048_576, key: 'k1' }); });
  await host.putRaw('k1', new Blob([new Uint8Array(1_048_576).fill(9)], { type: 'image/png' }));
  globalThis.window.open = () => ({ closed: false, messages: [], postMessage() {} });
  host.openPlayerWindow('pc');
  const created = await host.createOnlineHostRoom([{ id: 'pc', label: '甲' }], url);
  const u = new URL(created.joinUrl);
  const player = await load('player5.cjs', 'player', u.search);
  const joined = await player.joinOnlinePlayer(created.code, 'pc', url);
  await waitFor(() => host.pcIdForBinding(joined.binding) === 'pc');
  host.listenAsEditor(() => host.send({ type: 'world', world: host.getWorld() }));
  const playerSeen = [];
  player.listenAsPlayer((m) => playerSeen.push(m), { online: true, binding: joined.binding });
  await waitFor(() => playerSeen.some((m) => m.type === 'world' && m.world.viewerId === 'pc'));
  const playBefore = playerSeen.length;
  host.playMedia('m1', '图', true);
  await waitFor(() => playerSeen.slice(playBefore).some((m) => m.type === 'play'));

  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const tickIds = new Set();
  const cleared = new Set();
  let id = 0;
  globalThis.setTimeout = (fn, ms, ...args) => { if (ms === 500) { const next = ++id; tickIds.add(next); return next; } return realSet(fn, ms, ...args); };
  globalThis.clearTimeout = (handle) => { if (tickIds.has(handle)) cleared.add(handle); return realClear(handle); };
  globalThis.__holdIDB('k1');
  try {
    player.send({ type: 'asset-request', requestId: 'r-reg', keys: ['k1'] });
    await waitFor(() => host.assetTransferStats().requests === 1);
    host.registerOnlinePlayer(joined.binding, 'pc');
    await waitFor(() => host.assetTransferStats().requests === 0);
    assert.ok([...tickIds].some((handle) => cleared.has(handle)), '重新登记要清掉空闲 ticker');
    const phase1Cleared = cleared.size;

    globalThis.__releaseIDB('k1');
    await new Promise((r) => setTimeout(r, 50));
    const playAgain = playerSeen.length;
    host.playMedia('m1', '图', true);
    await waitFor(() => playerSeen.slice(playAgain).some((m) => m.type === 'play'));
    globalThis.__holdIDB('k1');
    player.send({ type: 'asset-request', requestId: 'r-drop', keys: ['k1'] });
    await waitFor(() => host.assetTransferStats().requests === 1);
    host.unregisterOnlinePlayer(joined.binding);
    await waitFor(() => host.assetTransferStats().players === 0);
    assert.ok(cleared.size > phase1Cleared, '断线要清掉空闲 ticker');
  } finally {
    globalThis.__releaseIDB('k1');
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
  await host.closeOnlineHostRoom();
});

test('主持端刷新：凭本机 hostToken 恢复房间和席位，玩家不用重新加入', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', playerOrigin: 'http://localhost:5179', allowNoOrigin: true });
  servers.push(server);
  const url = `ws://127.0.0.1:${server.port}`;

  const host = await load('refresh-host.cjs', 'host', '');
  const w = host.emptyWorld();
  w.party = [{ id: 'pc', name: '甲', tags: [], color: '#fff' }];
  host.replaceWorld(w);
  host.setUI({ mapId: w.maps[0].id });
  const created = await host.createOnlineHostRoom([{ id: 'pc', label: '甲' }], url);

  const player = await load('refresh-player.cjs', 'player', `?view=player&room=${created.code}`);
  const joined = await player.joinOnlinePlayer(created.code, 'pc', url);
  await waitFor(() => host.pcIdForBinding(joined.binding) === 'pc');
  host.listenAsEditor(() => host.send({ type: 'world', world: host.getWorld() }));
  const seen = [];
  player.listenAsPlayer((m) => seen.push(m), { online: true, binding: joined.binding });
  await waitFor(() => seen.some((m) => m.type === 'world' && m.world.viewerId === 'pc'));

  // 模拟主持人页面刷新：新模块实例只读 localStorage 里的 hostToken 回来。
  const beforeRefresh = seen.length;
  const freshHost = await load('refresh-host2.cjs', 'host', '');
  // 真实刷新时编辑器先从自动保存恢复世界，再让 OnlinePanel 恢复房间。
  freshHost.replaceWorld(w);
  freshHost.setUI({ mapId: w.maps[0].id });
  assert.equal(await freshHost.resumeOnlineHostRoom(url), true);
  assert.equal(freshHost.onlineHostInfo()?.code, created.code);
  const seats = freshHost.onlineSeats();
  assert.deepEqual(seats.map((s) => [s.id, s.taken, s.online]), [['pc', true, true]]);

  freshHost.listenAsEditor(() => freshHost.send({ type: 'world', world: freshHost.getWorld() }));
  await waitFor(() => seen.slice(beforeRefresh).some((m) => m.type === 'world' && m.world.viewerId === 'pc'));
  await freshHost.closeOnlineHostRoom();
});

test('玩家刷新：新页面凭本机保存的会话回到原 binding，换设备只能等主持释放', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', playerOrigin: 'http://localhost:5179', allowNoOrigin: true });
  servers.push(server);
  const url = `ws://127.0.0.1:${server.port}`;

  const host = await load('refresh-host3.cjs', 'host', '');
  const w = host.emptyWorld();
  w.party = [{ id: 'pc', name: '甲', tags: [], color: '#fff' }];
  host.replaceWorld(w);
  host.setUI({ mapId: w.maps[0].id });
  const created = await host.createOnlineHostRoom([{ id: 'pc', label: '甲' }], url);

  const oldPlayer = await load('refresh-old.cjs', 'player', `?view=player&room=${created.code}`);
  const joined = await oldPlayer.joinOnlinePlayer(created.code, 'pc', url);
  assert.equal(oldPlayer.savedSessionForCode(created.code)?.seatId, 'pc');
  await waitFor(() => host.pcIdForBinding(joined.binding) === 'pc');
  host.listenAsEditor(() => host.send({ type: 'world', world: host.getWorld() }));

  // 刷新后是一个新的模块实例；它不知道旧的内存态，只能靠 localStorage 恢复。
  const newPlayer = await load('refresh-new.cjs', 'player', `?view=player&room=${created.code}`);
  const restored = await newPlayer.restoreOnlinePlayer(created.code, url);
  assert.ok(restored);
  assert.equal(restored.binding, joined.binding);
  assert.equal(restored.seatId, 'pc');

  const seen = [];
  newPlayer.listenAsPlayer((m) => seen.push(m), { online: true, binding: restored.binding });
  await waitFor(() => seen.some((m) => m.type === 'world' && m.world.viewerId === 'pc'));
  assert.equal(host.pcIdForBinding(joined.binding), 'pc', '主持端还认这个席位，不需要重新分配');

  // 另一台设备拿不到这份 localStorage；它只能占用空席位，不能顶掉原玩家。
  const other = await load('refresh-other.cjs', 'player', `?view=player&room=${created.code}`);
  await assert.rejects(other.joinOnlinePlayer(created.code, 'pc', url), /刚被其他人选了|加入失败/);
  await host.closeOnlineHostRoom();
});

test('观众刷新：回到原 binding 和原跟随角色，不占席位', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', playerOrigin: 'http://localhost:5179', allowNoOrigin: true });
  servers.push(server);
  const url = `ws://127.0.0.1:${server.port}`;
  const host = await load('spectator-refresh-host.cjs', 'host', '');
  const w = host.emptyWorld();
  w.party = [
    { id: 'a', name: '甲', tags: [], color: '#fff' },
    { id: 'b', name: '乙', tags: [], color: '#fff' },
  ];
  host.replaceWorld(w);
  host.setUI({ mapId: w.maps[0].id });
  const created = await host.createOnlineHostRoom([{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }], url);
  const search = `?view=player&room=${created.code}&spectate=1`;

  const first = await load('spectator-refresh1.cjs', 'player', search);
  const joined = await first.joinOnlineSpectator(created.code, url);
  host.listenAsEditor(() => host.send({ type: 'world', world: host.getWorld() }));
  const seen = [];
  first.listenAsPlayer((m) => seen.push(m), { online: true, binding: joined.binding });
  first.setOnlineSpectatorTarget('b'); // SpectatorView 切目标时先记本机，再发消息
  first.send({ type: 'spectate', pcId: 'b' });
  await waitFor(() => seen.some((m) => m.type === 'world' && m.world.viewerId === 'b'));
  assert.equal(first.savedSessionForCode(created.code, 'spectator')?.viewPcId, 'b');

  const fresh = await load('spectator-refresh2.cjs', 'player', search);
  const restored = await fresh.restoreOnlinePlayer(created.code, url, 'spectator');
  assert.ok(restored);
  assert.equal(restored.binding, joined.binding);
  assert.equal(restored.role, 'spectator');
  assert.equal(restored.viewPcId, 'b');
  assert.equal(host.pcIdForBinding(joined.binding), null, '观众仍然不占席位');

  const seenAfter = [];
  fresh.listenAsPlayer((m) => seenAfter.push(m), { online: true, binding: restored.binding });
  // SpectatorView 刷新后会按保存的目标重新报一次；这里模拟同一步。
  fresh.send({ type: 'spectate', pcId: restored.viewPcId });
  await waitFor(() => seenAfter.some((m) => m.type === 'world' && m.world.viewerId === 'b'));
  await host.closeOnlineHostRoom();
});

test('观众：凭码加入、只读跟随、自由切换、媒体照常、不能替角色操作', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', playerOrigin: 'http://localhost:5179', allowNoOrigin: true });
  servers.push(server);
  const url = `ws://127.0.0.1:${server.port}`;
  const host = await load('host6.cjs', 'host', '');
  const w = host.emptyWorld();
  w.party = [
    { id: 'a', name: '甲', tags: [], color: '#fff' },
    { id: 'b', name: '乙', tags: [], color: '#fff' },
  ];
  host.replaceWorld(w);
  host.setUI({ mapId: w.maps[0].id });
  const created = await host.createOnlineHostRoom([
    { id: 'a', label: '甲' }, { id: 'b', label: '乙' },
  ], url);

  const u = new URL(created.joinUrl);
  u.searchParams.set('spectate', '1');
  const spectator = await load('spectator6.cjs', 'player', u.search);
  const joined = await spectator.joinOnlineSpectator(created.code, url);
  assert.equal(host.pcIdForBinding(joined.binding), null, '观众没有玩家身份');

  host.listenAsEditor(() => host.send({ type: 'world', world: host.getWorld() }));
  const seen = [];
  spectator.listenAsPlayer((m) => seen.push(m), { online: true, binding: joined.binding });
  spectator.send({ type: 'spectate', pcId: 'a' });
  await waitFor(() => seen.some((m) => m.type === 'world' && m.world.viewerId === 'a' && m.spectate?.viewing === 'a'));
  const first = seen.find((m) => m.type === 'world' && m.world.viewerId === 'a');
  assert.deepEqual(first.spectate.roster.map((p) => p.id), ['a', 'b']);
  assert.equal(first.you, undefined, '观众拿不到玩家身份');
  assert.equal(first.world.pendingJudgment, undefined, '观众拿不到待掷判定');
  assert.equal(first.world.pendingCode, undefined, '观众拿不到密码输入');

  // 自由切换跟随对象：只影响这一条观众绑定。
  spectator.send({ type: 'spectate', pcId: 'b' });
  await waitFor(() => seen.some((m) => m.type === 'world' && m.world.viewerId === 'b' && m.spectate?.viewing === 'b'));

  // 观众发玩家操作：主持端必须当没看见，也不能因此被当成有玩家窗口。
  const before = seen.length;
  spectator.send({ type: 'move', dx: 1, dy: 0 });
  spectator.send({ type: 'judge-roll', id: 'x', title: 'x', sides: 20, value: 20, tens: null, units: null, material: 'x', seed: 1, rollId: 'x' });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(seen.length, before, '观众操作不应得到任何回应');
  assert.equal(host.playerWindowFor('b', null), false, '观众不能算成玩家窗口');

  // 媒体广播照样送到观众端；只带内容 key，不带 Blob。
  host.update((d) => { d.media.push({ id: 'm1', name: '图', mime: 'image/png', size: 1, key: 'k1' }); });
  const playBefore = seen.length;
  host.playMedia('m1', '图', true);
  await waitFor(() => seen.slice(playBefore).some((m) => m.type === 'play'));
  const played = seen.slice(playBefore).find((m) => m.type === 'play');
  assert.equal(played.mediaId, 'k1');
  assert.equal(played.blob, undefined);

  await host.closeOnlineHostRoom();
});
