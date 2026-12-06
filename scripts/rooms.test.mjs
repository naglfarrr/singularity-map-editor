import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-rooms-'));
const bundle = join(temp, 'rooms.cjs');
await build({
  stdin: { contents: `export * from './server/rooms'; export * from './src/protocol';`, resolveDir: root },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const api = createRequire(import.meta.url)(bundle);
const { after } = await import('node:test');
after(() => rm(temp, { recursive: true, force: true }));

const seat = (id) => ({ id, label: id });

test('关房后房间从表里删掉，size 归零', () => {
  let now = 0;
  const rooms = new api.RoomService({ now: () => now });
  const state = rooms.create('R', 'ABC234', 'host', [seat('s1')]);
  assert.ok(state);
  assert.equal(rooms.size(), 1);
  const joined = rooms.join('R', 's1', false, 'b1', 'pt1');
  assert.equal(joined.ok, true);
  assert.equal(rooms.close('R', 'host').closed, true);
  assert.equal(rooms.size(), 0);
  assert.equal(rooms.relay('R', 'player', 'pt1'), null);
});

test('TTL：坏请求不续命；到点 sweep 清掉', () => {
  let now = 0;
  const rooms = new api.RoomService({ now: () => now, ttlMs: 100 });
  rooms.create('R', 'ABC234', 'host', [seat('s1')]);
  now = 50;
  assert.equal(rooms.join('R', 'nope', false, 'b1', 'pt1').ok, false);
  now = 101;
  assert.deepEqual(rooms.sweep(), { closed: [{ roomId: 'R', reason: 'expired' }], released: [] });
  assert.equal(rooms.size(), 0);
  assert.equal(rooms.peek('R'), null);
});

test('sweep 只清过期房，活着的房保留', () => {
  let now = 0;
  const rooms = new api.RoomService({ now: () => now, ttlMs: 100 });
  rooms.create('old', 'OLD234', 'h1');
  now = 50;
  rooms.create('fresh', 'NEW234', 'h2');
  now = 101;
  assert.deepEqual(rooms.sweep(), { closed: [{ roomId: 'old', reason: 'expired' }], released: [] });
  assert.equal(rooms.size(), 1);
  assert.ok(rooms.peek('fresh'));
});

test('主持端宽限：断开不立刻关房，超时才清掉', () => {
  let now = 0;
  const rooms = new api.RoomService({ now: () => now, hostGraceMs: 50, ttlMs: 1000 });
  rooms.create('R', 'ABC234', 'host', [seat('s1')]);
  rooms.hostDisconnected('R', now);
  now = 20;
  assert.deepEqual(rooms.sweep(), { closed: [], released: [] });
  assert.ok(rooms.peek('R'));
  now = 60;
  assert.deepEqual(rooms.sweep(), { closed: [{ roomId: 'R', reason: 'host-timeout' }], released: [] });
  assert.equal(rooms.peek('R'), null);
});

test('离线席位：主持在线时按 TTL 自动释放；主持离线不释放', () => {
  let now = 0;
  const rooms = new api.RoomService({ now: () => now, seatOfflineTtlMs: 50, hostGraceMs: 1000, ttlMs: 10000 });
  rooms.create('R', 'ABC234', 'host', [seat('s1')]);
  rooms.join('R', 's1', false, 'b1', 'pt1');
  rooms.playerDisconnected('R', 'b1', now);
  now = 20;
  assert.deepEqual(rooms.sweep().released, []);
  now = 60;
  assert.deepEqual(rooms.sweep().released, [{ roomId: 'R', binding: 'b1', seatId: 's1', role: 'player' }]);
  assert.equal(rooms.peek('R').seats.s1.claimedBy, null);
  assert.equal(rooms.reconnect('R', 'pt1'), null);
});

test('主持恢复：凭 hostToken 回来，skip 离线释放', () => {
  let now = 0;
  const rooms = new api.RoomService({ now: () => now, seatOfflineTtlMs: 50, hostGraceMs: 1000, ttlMs: 10000 });
  rooms.create('R', 'ABC234', 'host', [seat('s1')]);
  rooms.join('R', 's1', false, 'b1', 'pt1');
  rooms.hostDisconnected('R', now);
  rooms.playerDisconnected('R', 'b1', now);
  now = 60;
  assert.deepEqual(rooms.sweep().released, []);
  assert.equal(rooms.hostReconnected('R', 'bad', now), null);
  assert.ok(rooms.hostReconnected('R', 'host', now));
  assert.deepEqual(rooms.sweep().released, [{ roomId: 'R', binding: 'b1', seatId: 's1', role: 'player' }]);
});
