import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { WebSocket as WsSocket } from 'ws';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-server-'));
const bundle = join(temp, 'server.cjs');
await build({
  entryPoints: [join(root, 'server/index.ts')],
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const { startServer } = createRequire(import.meta.url)(bundle);

const servers = [];
after(async () => {
  while (servers.length) await servers.pop().close();
  await rm(temp, { recursive: true, force: true });
});

class Client {
  constructor(ws) {
    this.ws = ws;
    this.messages = [];
    this.waiters = [];
    this.closed = new Promise((resolve) => {
      ws.addEventListener('close', (event) => resolve(event.code));
    });
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data.toString());
      const i = this.waiters.findIndex((w) => w.type === msg.type);
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(msg);
      else this.messages.push(msg);
    });
  }
  send(msg) { this.ws.send(JSON.stringify(msg)); }
  next(type, timeout = 2000) {
    const i = this.messages.findIndex((m) => m.type === type);
    if (i >= 0) return Promise.resolve(this.messages.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等不到 ${type}`)), timeout);
      this.waiters.push({ type, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  }
  close() { this.ws.close(); }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(new Client(ws)));
    ws.addEventListener('error', () => reject(new Error('连接失败')));
  });
}

const envelope = (type, requestId, extra = {}) => ({ v: 2, type, requestId, ...extra });
const seat = (id, label = id) => ({ id, label });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(options = {}) {
  const server = await startServer({
    port: 0, host: '127.0.0.1', playerOrigin: 'http://localhost:5179', allowNoOrigin: true, ...options,
  });
  servers.push(server);
  return { server, url: `ws://127.0.0.1:${server.port}` };
}

async function createRoom(host, seats = [seat('s1', '甲')]) {
  host.send(envelope('room.create', 'h1', { payload: { seats } }));
  return host.next('room.created');
}

test('转发：建房、查码、选座加入、双向 relay、断线、重连、关房', async () => {
  const { server, url } = await setup();
  const host = await connect(url);
  const created = await createRoom(host);
  const { roomId, hostToken, code } = created.payload;
  assert.match(roomId, /^[A-Za-z0-9_-]+$/);
  assert.match(code, /^[A-Z2-9]{6}$/);
  assert.ok(hostToken.length > 10);
  assert.match(created.payload.joinUrl, /\?view=player&room=/);
  assert.equal(server.rooms.size(), 1);

  const guest = await connect(url);
  guest.send(envelope('room.lookup', 'g1', { code }));
  const lobby = await guest.next('room.lobby');
  assert.deepEqual(lobby.payload.seats, [{ id: 's1', label: '甲', taken: false }]);
  guest.close();

  const player = await connect(url);
  player.send(envelope('room.join', 'p1', { code, payload: { seatId: 's1' } }));
  const joined = await player.next('room.joined');
  assert.equal(joined.payload.role, 'player');
  assert.equal(joined.payload.seatId, 's1');
  assert.equal(joined.payload.hostOnline, true);
  const peer = await host.next('peer.joined');
  assert.deepEqual(peer.payload, { binding: joined.payload.binding, role: 'player', seatId: 's1' });

  host.send(envelope('room.relay', 'h3', {
    roomId, token: hostToken, to: joined.payload.binding,
    payload: { type: 'world', world: { marker: 'p' } },
  }));
  const toPlayer = await player.next('room.relay');
  assert.equal(toPlayer.from, 'host');
  assert.deepEqual(toPlayer.payload, { type: 'world', world: { marker: 'p' } });

  player.send(envelope('room.relay', 'p2', {
    roomId, token: joined.payload.playerToken, payload: { type: 'move', dx: 1, dy: 0 },
  }));
  const toHost = await host.next('room.relay');
  assert.equal(toHost.from, joined.payload.binding);
  assert.deepEqual(toHost.payload, { type: 'move', dx: 1, dy: 0 });

  player.close();
  const left = await host.next('peer.left');
  assert.deepEqual(left.payload, { binding: joined.payload.binding });

  const again = await connect(url);
  again.send(envelope('room.reconnect', 'p3', { roomId, token: joined.payload.playerToken }));
  const reconnected = await again.next('room.reconnected');
  assert.equal(reconnected.payload.binding, joined.payload.binding);
  assert.equal(reconnected.payload.role, 'player');
  assert.equal(reconnected.payload.seatId, 's1');
  const joinedAgain = await host.next('peer.joined');
  assert.equal(joinedAgain.payload.binding, joined.payload.binding);

  host.send(envelope('room.close', 'h9', { roomId, token: hostToken }));
  const hostClosed = await host.next('room.closed');
  assert.equal(hostClosed.payload.reason, 'host-closed');
  const playerClosed = await again.next('room.closed');
  assert.equal(playerClosed.payload.reason, 'host-closed');
  assert.equal(server.rooms.size(), 0);
});

test('主持端 fan-out 有独立额度；玩家连接仍按 60 条/秒限流', async () => {
  const { url } = await setup();
  const host = await connect(url);
  const created = await createRoom(host);
  const { roomId, hostToken, code } = created.payload;
  const player = await connect(url);
  player.send(envelope('room.join', 'p1', { code, payload: { seatId: 's1' } }));
  const joined = await player.next('room.joined');
  await host.next('peer.joined');
  const binding = joined.payload.binding;

  // 10 个玩家/观众时，主持端每秒要发几十到几百条 relay；不能按普通客户端的 60 条限。
  for (let i = 0; i < 100; i++) {
    host.send(envelope('room.relay', `h-fan-${i}`, {
      roomId, token: hostToken, to: binding,
      payload: { type: 'world-patch', moves: [{ id: 't1', x: i, y: 1 }] },
    }));
  }
  await sleep(100);
  assert.equal(
    host.messages.filter((m) => m.type === 'error' && m.payload?.code === 'rate-limit').length,
    0,
    '主持端 fan-out 不应被 60 条/秒掐掉',
  );
  assert.equal(player.messages.filter((m) => m.type === 'room.relay').length, 100);

  // 玩家仍然是普通客户端：超过 60 条/秒要收到 rate-limit。
  for (let i = 0; i < 61; i++) {
    player.send(envelope('room.relay', `p-fan-${i}`, {
      roomId, token: joined.payload.playerToken, payload: { type: 'move', dx: 1, dy: 0 },
    }));
  }
  await sleep(100);
  assert.ok(player.messages.some((m) => m.type === 'error' && m.payload?.code === 'rate-limit'));
});

test('坏凭据/坏信封/错角色都要回 error', async () => {
  const { url } = await setup();
  const host = await connect(url);
  const created = await createRoom(host);
  const { roomId, hostToken, code } = created.payload;

  host.send(envelope('room.seats', 'h2', { roomId, token: 'bad', payload: { seats: [] } }));
  assert.equal((await host.next('error')).payload.code, 'not-allowed');

  host.send(envelope('room.relay', 'h3', { roomId, token: hostToken }));
  assert.equal((await host.next('error')).payload.code, 'bad-relay');

  const player = await connect(url);
  player.send(envelope('room.join', 'p1', { code: 'ZZZZZZ', payload: { seatId: 's1' } }));
  assert.equal((await player.next('error')).payload.code, 'unknown-room');

  player.send(envelope('room.join', 'p2', { code, payload: { seatId: 'nope' } }));
  assert.equal((await player.next('error')).payload.code, 'seat-unknown');

  const first = await connect(url);
  first.send(envelope('room.join', 'f1', { code, payload: { seatId: 's1' } }));
  await first.next('room.joined');
  await host.next('peer.joined');
  player.send(envelope('room.join', 'p3', { code, payload: { seatId: 's1' } }));
  assert.equal((await player.next('error')).payload.code, 'seat-taken');

  first.send(envelope('room.seats', 'p4', { roomId, token: 'x', payload: { seats: [] } }));
  assert.equal((await first.next('error')).payload.code, 'not-allowed');

  first.send(envelope('room.close', 'p5', { roomId, token: 'x' }));
  assert.equal((await first.next('error')).payload.code, 'not-allowed');

  host.send(envelope('room.join', 'h4', { code, payload: { seatId: 's1' } }));
  assert.equal((await host.next('error')).payload.code, 'not-allowed');

  player.send({ v: 1, type: 'room.relay', requestId: 'p6' });
  assert.equal((await player.next('error')).payload.code, 'bad-envelope');
});

test('重连替换旧连接：旧连接被服务器关掉，不能把新连接踢出房间', async () => {
  const { url } = await setup();
  const host = await connect(url);
  const created = await createRoom(host);
  const { roomId, hostToken, code } = created.payload;

  const oldPlayer = await connect(url);
  oldPlayer.send(envelope('room.join', 'p1', { code, payload: { seatId: 's1' } }));
  const joined = await oldPlayer.next('room.joined');
  await host.next('peer.joined');

  const newPlayer = await connect(url);
  newPlayer.send(envelope('room.reconnect', 'p2', { roomId, token: joined.payload.playerToken }));
  const reconnected = await newPlayer.next('room.reconnected');
  const rejoined = await host.next('peer.joined');
  assert.equal(reconnected.payload.binding, joined.payload.binding);
  assert.equal(rejoined.payload.binding, joined.payload.binding);

  assert.equal(await oldPlayer.closed, 4001);
  assert.equal(host.messages.some((m) => m.type === 'peer.left'), false);

  host.send(envelope('room.relay', 'h3', {
    roomId, token: hostToken, to: joined.payload.binding, payload: { type: 'world', marker: 1 },
  }));
  const relay = await newPlayer.next('room.relay');
  assert.deepEqual(relay.payload, { type: 'world', marker: 1 });
});

test('主持端断线宽限/恢复：房间和玩家都还在', async () => {
  const { url } = await setup();
  const host = await connect(url);
  const created = await createRoom(host);
  const { roomId, hostToken, code } = created.payload;
  const player = await connect(url);
  player.send(envelope('room.join', 'p1', { code, payload: { seatId: 's1' } }));
  await player.next('room.joined');
  await host.next('peer.joined');

  host.close();
  const status = await player.next('room.host.status');
  assert.equal(status.payload.online, false);
  assert.equal(typeof status.payload.graceEndsAt, 'number');

  const back = await connect(url);
  back.send(envelope('room.host.reconnect', 'h2', { roomId, token: hostToken }));
  const snapshot = await back.next('room.host.reconnected');
  assert.equal(snapshot.payload.code, code);
  assert.equal(snapshot.payload.seats[0].taken, true);
  assert.equal(snapshot.payload.players[0].binding.length > 0, true);
  assert.equal((await player.next('room.host.status')).payload.online, true);
});

test('名单实时更新：删掉的已占席位释放玩家并通知两端', async () => {
  const { url } = await setup();
  const host = await connect(url);
  const created = await createRoom(host, [seat('s1', '甲'), seat('s2', '乙')]);
  const { roomId, hostToken, code } = created.payload;
  const player = await connect(url);
  player.send(envelope('room.join', 'p1', { code, payload: { seatId: 's1' } }));
  const joined = await player.next('room.joined');
  await host.next('peer.joined');

  host.send(envelope('room.seats', 'h2', { roomId, token: hostToken, payload: { seats: [seat('s2', '乙改')] } }));
  const applied = await host.next('room.seats.applied');
  assert.deepEqual(applied.payload.released, ['s1']);
  assert.deepEqual(applied.payload.seats, [{ id: 's2', label: '乙改', taken: false }]);

  const released = await player.next('room.seat.released');
  assert.equal(released.payload.seatId, 's1');
  assert.equal(await player.closed, 4002);

  const again = await connect(url);
  again.send(envelope('room.reconnect', 'p2', { roomId, token: joined.payload.playerToken }));
  assert.equal((await again.next('error')).payload.code, 'reconnect-failed');
});

test('手动释放席位：玩家被通知并关连接，席位回到未占用', async () => {
  const { url } = await setup();
  const host = await connect(url);
  const created = await createRoom(host);
  const { roomId, hostToken, code } = created.payload;
  const player = await connect(url);
  player.send(envelope('room.join', 'p1', { code, payload: { seatId: 's1' } }));
  await player.next('room.joined');
  await host.next('peer.joined');

  host.send(envelope('room.seat.release', 'h2', { roomId, token: hostToken, payload: { seatId: 's1' } }));
  const releasedToHost = await host.next('room.seat.released');
  assert.equal(releasedToHost.payload.seatId, 's1');
  const releasedToPlayer = await player.next('room.seat.released');
  assert.equal(releasedToPlayer.payload.seatId, 's1');
  assert.equal(await player.closed, 4002);

  const guest = await connect(url);
  guest.send(envelope('room.lookup', 'g1', { code }));
  const lobby = await guest.next('room.lobby');
  assert.equal(lobby.payload.seats[0].taken, false);
});

test('服务器协商 permessage-deflate，完整 world 走压缩', async () => {
  const { url } = await setup();
  const ws = new WsSocket(url, { perMessageDeflate: true });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  assert.match(ws.extensions, /permessage-deflate/);
  ws.close();
});

test('/health 活着，未知路径 404', async () => {
  const { server } = await setup();
  const ok = await fetch(`http://127.0.0.1:${server.port}/health`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'ok');
  const nope = await fetch(`http://127.0.0.1:${server.port}/nope`);
  assert.equal(nope.status, 404);
});

test('过期房间：sweep 清房间表并通知两端', async () => {
  let now = 0;
  const { server, url } = await setup({ now: () => now, roomTtlMs: 100 });
  const host = await connect(url);
  const created = await createRoom(host);
  const { roomId, hostToken, code } = created.payload;
  const player = await connect(url);
  player.send(envelope('room.join', 'p1', { code, payload: { seatId: 's1' } }));
  const joined = await player.next('room.joined');
  await host.next('peer.joined');

  now = 101;
  assert.equal(server.sweep(), 1);
  assert.equal(server.rooms.size(), 0);
  assert.equal((await player.next('room.closed')).payload.reason, 'expired');
  assert.equal((await host.next('room.closed')).payload.reason, 'expired');
});

test('离线席位自动释放：主持在线时 sweep 通知主持端', async () => {
  let now = 0;
  const { server, url } = await setup({ now: () => now, seatOfflineTtlMs: 50, hostGraceMs: 1000 });
  const host = await connect(url);
  const created = await createRoom(host);
  const { code } = created.payload;
  const player = await connect(url);
  player.send(envelope('room.join', 'p1', { code, payload: { seatId: 's1' } }));
  await player.next('room.joined');
  await host.next('peer.joined');

  player.close();
  await host.next('peer.left');
  now = 60;
  assert.equal(server.sweep(), 0);
  const released = await host.next('room.seat.released');
  assert.deepEqual(released.payload, { seatId: 's1', reason: 'offline-timeout' });
  const guest = await connect(url);
  guest.send(envelope('room.lookup', 'g1', { code }));
  assert.equal((await guest.next('room.lobby')).payload.seats[0].taken, false);
});

test('服务器顺手把页面发了：/ 和 /p/ 是同一份 HTML，别的一律 404', async () => {
  const html = join(temp, 'app.html');
  await writeFile(html, '<!doctype html><title>线上带团</title><div id="root"></div>');
  const server = await startServer({ port: 0, host: '127.0.0.1', appHtmlPath: html, allowNoOrigin: true });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  for (const path of ['/', '/p/', '/p']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, `${path} 应该发页面`);
    assert.match(await res.text(), /id="root"/);
  }
  assert.equal((await fetch(base + '/nope')).status, 404);
  assert.equal((await fetch(base + '/health')).status, 200);
});

test('玩家链接按 Host 拼：不是 localhost，而是玩家此刻访问的那台机器', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', allowNoOrigin: true });
  servers.push(server);
  const host = await connect(`ws://127.0.0.1:${server.port}`);
  const created = await createRoom(host);
  const u = new URL(created.payload.joinUrl);
  assert.equal(u.host, `127.0.0.1:${server.port}`, 'Host 是 127.0.0.1:端口，链接就得是这个');
  assert.equal(u.pathname, '/p/', '玩家页在服务器上的 /p/');
  assert.equal(u.searchParams.get('view'), 'player');
  assert.equal(u.searchParams.get('room'), created.payload.code);
  assert.equal(u.searchParams.get('invite'), null, '旧邀请参数不能再出现');
});

test('同源放行、外来源拦下：跨机靠这条', async () => {
  const server = await startServer({
    port: 0, host: '127.0.0.1', allowNoOrigin: false, allowedOrigins: ['http://example.invalid'],
  });
  servers.push(server);
  const url = `ws://127.0.0.1:${server.port}`;
  const open = (origin) => new Promise((resolve, reject) => {
    const ws = new WsSocket(url, { origin });
    ws.on('open', () => resolve(ws));
    ws.on('error', (e) => reject(e));
  });
  const same = await open(`http://127.0.0.1:${server.port}`);
  same.close();
  await assert.rejects(open('http://evil.example'), '别的网站不能连进来');
});

test('挂在 https 反代后面：玩家链接自己变成 https://域名/p/…', async () => {
  const server = await startServer({ port: 0, host: '127.0.0.1', allowNoOrigin: true });
  servers.push(server);
  const ws = new WsSocket(`ws://127.0.0.1:${server.port}`, {
    headers: { 'x-forwarded-proto': 'https' },
  });
  const inbox = [];
  ws.on('message', (data) => inbox.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  const waitFor = async (type) => {
    const end = Date.now() + 1000;
    while (Date.now() < end) {
      const hit = inbox.find((m) => m.type === type);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`等不到 ${type}`);
  };
  ws.send(JSON.stringify(envelope('room.create', 'h1', { payload: { seats: [] } })));
  const created = await waitFor('room.created');
  const u = new URL(created.payload.joinUrl);
  assert.equal(u.protocol, 'https:', '反代说是 https，链接就得是 https');
  assert.equal(u.host, `127.0.0.1:${server.port}`);
  assert.equal(u.pathname, '/p/');
  ws.close();
});
