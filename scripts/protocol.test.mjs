import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'ts-protocol-'));
const bundle = join(temp, 'protocol.cjs');
await build({
  stdin: { contents: `export * from './src/protocol';`, resolveDir: root },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const api = createRequire(import.meta.url)(bundle);
const { after } = await import('node:test');
after(() => rm(temp, { recursive: true, force: true }));

const env = (type, extra = {}) => ({ v: 2, type, requestId: 'r1', ...extra });
const seats = (...ids) => ids.map((id) => ({ id, label: id.toUpperCase() }));

test('信封：只认 v2、已知 type、非空 requestId', () => {
  assert.equal(api.isEnvelope(env('room.create')), true);
  assert.equal(api.isEnvelope(env('room.create', { roomId: 'R', token: 'T', to: 'b' })), true);
  assert.equal(api.isEnvelope(env('room.lookup', { code: 'ABC234' })), true);
  assert.equal(api.isEnvelope({ ...env('room.create'), v: 1 }), false);
  assert.equal(api.isEnvelope({ ...env('room.create'), type: 'room.nope' }), false);
  assert.equal(api.isEnvelope({ ...env('room.create'), requestId: '' }), false);
  assert.equal(api.isEnvelope({ ...env('room.create'), code: '' }), false);
  assert.equal(api.isEnvelope({ ...env('room.relay'), from: 'b1' }), true);
  assert.equal(api.isEnvelope({ ...env('room.relay'), from: '' }), false);
  assert.equal(api.isEnvelope(null), false);
});

test('握手载荷：房间码/席位/角色字段', () => {
  assert.equal(api.isRoomCreatedPayload({ roomId: 'R', code: 'ABC234', hostToken: 'H', joinUrl: 'u' }), true);
  assert.equal(api.isRoomCreatedPayload({ roomId: 'R', code: 'ABC234', hostToken: 'H' }), false);
  assert.equal(api.isRoomLobbyPayload({ roomId: 'R', code: 'ABC234', seats: [{ id: 's1', label: '甲', taken: false }] }), true);
  assert.equal(api.isRoomLobbyPayload({ roomId: 'R', code: 'ABC234', seats: [{ id: 's1', label: '甲' }] }), false);
  assert.equal(api.isRoomJoinedPayload({ roomId: 'R', binding: 'b', playerToken: 'p', role: 'player', seatId: 's1', hostOnline: true }), true);
  assert.equal(api.isRoomJoinedPayload({ roomId: 'R', binding: 'b', playerToken: 'p', role: 'nope', hostOnline: true }), false);
  assert.equal(api.isRoomReconnectedPayload({ roomId: 'R', binding: 'b', role: 'spectator', hostOnline: false }), true);
  assert.equal(api.isPeerJoinedPayload({ binding: 'b', role: 'player', seatId: 's1' }), true);
  assert.equal(api.isPeerJoinedPayload({ binding: 'b', role: 'spectator' }), true);
  assert.equal(api.isPeerJoinedPayload({ binding: 'b' }), false);
  assert.equal(api.isRoomSeatsPayload({ seats: seats('a', 'b') }), true);
  assert.equal(api.isRoomSeatsPayload({ seats: [{ id: '', label: 'x' }] }), false);
  assert.equal(api.isRoomSeatsAppliedPayload({ seats: [{ id: 'a', label: '甲', taken: true, online: false }], released: ['c'] }), true);
  assert.equal(api.isRoomSeatReleasedPayload({ seatId: 'a' }), true);
  assert.equal(api.isRoomKickedPayload({ binding: 'b', reason: 'kicked' }), true);
  assert.equal(api.isHostStatusPayload({ online: false, graceEndsAt: 3 }), true);
  assert.equal(api.isRoomHostReconnectedPayload({ roomId: 'R', code: 'ABC234', seats: [], players: [{ binding: 'b', role: 'player', seatId: 's1', online: true }] }), true);
  assert.equal(api.isRoomClosedPayload({ reason: 'host-closed' }), true);
  assert.equal(api.isRoomClosedPayload({ reason: 3 }), false);
  assert.equal(api.isErrorPayload({ code: 'E' }), true);
  assert.equal(api.isErrorPayload({ code: 'E', message: 3 }), false);
});

test('角色权限：主持发名单/释放/踢人；玩家发加入/重连', () => {
  assert.equal(api.clientCanSend('host', 'room.create'), true);
  assert.equal(api.clientCanSend('host', 'room.seats'), true);
  assert.equal(api.clientCanSend('host', 'room.seat.release'), true);
  assert.equal(api.clientCanSend('host', 'room.kick'), true);
  assert.equal(api.clientCanSend('host', 'room.relay'), true);
  assert.equal(api.clientCanSend('host', 'room.join'), false);
  assert.equal(api.clientCanSend('player', 'room.join'), true);
  assert.equal(api.clientCanSend('player', 'room.reconnect'), true);
  assert.equal(api.clientCanSend('player', 'room.seats'), false);
  assert.equal(api.serverCanSend('room.created'), true);
  assert.equal(api.serverCanSend('room.relay'), true);
  assert.equal(api.serverCanSend('room.create'), false);
});

test('relay 形状：主持带 to，玩家不带 to', () => {
  assert.equal(api.relayShapeOk('host', env('room.relay', { to: 'b' })), true);
  assert.equal(api.relayShapeOk('host', env('room.relay')), false);
  assert.equal(api.relayShapeOk('player', env('room.relay')), true);
  assert.equal(api.relayShapeOk('player', env('room.relay', { to: 'b' })), false);
  assert.equal(api.relayShapeOk('host', env('room.create')), false);
  assert.equal(api.relayShapeOk('player', env('room.relay', { from: 'b1' })), false);
});

test('席位：先到先得，观众不占座，同 token/binding 冲突', () => {
  const room = api.createRoomState('R', 'ABC234', 'host', seats('s1', 's2'));
  assert.deepEqual(api.lobbySeats(room).map((s) => [s.id, s.taken]), [['s1', false], ['s2', false]]);
  const join = api.claimSeat(room, 's1', 'b1', 'pt1');
  assert.deepEqual(join, { ok: true, seatId: 's1', role: 'player', binding: 'b1' });
  assert.equal(room.seats.s1.claimedBy, 'b1');
  assert.equal(room.seats.s1.online, true);
  assert.equal(room.players.b1.seatId, 's1');
  assert.deepEqual(api.claimSeat(room, 's1', 'b2', 'pt2'), { ok: false, reason: 'seat-taken' });
  assert.deepEqual(api.claimSeat(room, 'nope', 'b2', 'pt2'), { ok: false, reason: 'seat-unknown' });
  assert.deepEqual(api.claimSeat(room, 's2', 'b1', 'pt2'), { ok: false, reason: 'token-collision' });
  const watch = api.claimSpectator(room, 'w1', 'watch1');
  assert.deepEqual(watch, { ok: true, seatId: null, role: 'spectator', binding: 'w1' });
  assert.equal(room.players.w1.seatId, null);
  assert.equal(api.lobbySeats(room).find((s) => s.id === 's2').taken, false);
});

test('释放/踢人：token 立即失效，席位回到未占用', () => {
  const room = api.createRoomState('R', 'ABC234', 'host', seats('s1'));
  api.claimSeat(room, 's1', 'b1', 'pt1');
  assert.deepEqual(api.releaseSeat(room, 's1'), { seatId: 's1', binding: 'b1', role: 'player', token: 'pt1' });
  assert.equal(room.seats.s1.claimedBy, null);
  assert.equal(room.players.b1, undefined);
  assert.equal(room.playerTokens.pt1, undefined);
  assert.equal(api.playerReconnect(room, 'pt1'), null);

  api.claimSeat(room, 's1', 'b2', 'pt2');
  assert.deepEqual(api.kickPlayer(room, 'b2'), { seatId: 's1', role: 'player' });
  assert.equal(room.seats.s1.claimedBy, null);
  const watcher = api.claimSpectator(room, 'w1', 'watch1');
  assert.equal(watcher.ok, true);
  assert.deepEqual(api.kickPlayer(room, 'w1'), { seatId: null, role: 'spectator' });
  assert.equal(room.players.w1, undefined);
});

test('名单更新：同 id 保留占用，删除/新增按规则处理', () => {
  const room = api.createRoomState('R', 'ABC234', 'host', seats('a', 'b'));
  api.claimSeat(room, 'b', 'ba', 'pta');
  const released = api.applySeats(room, [{ id: 'a', label: '甲改' }, { id: 'c', label: '丙' }]);
  assert.deepEqual(released, [{ binding: 'ba', seatId: 'b', role: 'player' }]);
  assert.equal(room.seats.a.claimedBy, null);
  assert.equal(room.seats.a.label, '甲改');
  assert.equal(room.seats.b, undefined);
  assert.equal(room.seats.c.claimedBy, null);
  assert.equal(room.players.ba, undefined);
  assert.equal(room.playerTokens.pta, undefined);
});

test('离线自动释放：主持在线才计时，超时释放席位', () => {
  const room = api.createRoomState('R', 'ABC234', 'host', seats('s1'));
  api.claimSeat(room, 's1', 'b1', 'pt1');
  api.playerDisconnect(room, 'b1', 1000);
  assert.equal(room.players.b1.online, false);
  assert.equal(room.seats.s1.online, false);
  assert.deepEqual(api.expireOfflineSeats(room, 3000, 3000), []);
  assert.deepEqual(api.expireOfflineSeats(room, 5000, 4000), [{ binding: 'b1', seatId: 's1', role: 'player' }]);
  assert.equal(room.seats.s1.claimedBy, null);

  const room2 = api.createRoomState('R2', 'DEF567', 'host2', seats('s1'));
  api.claimSeat(room2, 's1', 'b2', 'pt2');
  api.playerDisconnect(room2, 'b2', 1000);
  api.hostDisconnect(room2, 1000);
  assert.deepEqual(api.expireOfflineSeats(room2, 999999, 1000), []);
});

test('重连/relay：玩家拿回同一 binding，主持 token 不串用', () => {
  const room = api.createRoomState('R', 'ABC234', 'host', seats('s1'));
  api.claimSeat(room, 's1', 'b1', 'pt1');
  api.playerDisconnect(room, 'b1', 1000);
  const back = api.playerReconnect(room, 'pt1');
  assert.equal(back.binding, 'b1');
  assert.equal(back.seatId, 's1');
  assert.equal(room.players.b1.online, true);
  assert.equal(room.seats.s1.online, true);
  assert.equal(api.playerReconnect(room, 'nope'), null);
  assert.equal(api.playerReconnect(room, 'host'), null);
  api.hostDisconnect(room, 1000);
  assert.equal(room.hostOnline, false);
  assert.equal(api.isHostToken(room, 'host'), true);
  assert.equal(api.hostReconnect(room, 'host'), true);
  assert.equal(api.hostReconnect(room, 'bad'), false);

  assert.deepEqual(api.relayRoute(room, 'host', 'host', 'b1'), { from: 'host', to: 'b1' });
  assert.deepEqual(api.relayRoute(room, 'player', 'pt1', undefined), { from: 'player', to: 'host' });
  assert.equal(api.relayRoute(room, 'host', 'host', 'b2'), null);
  assert.equal(api.relayRoute(room, 'host', 'pt1', 'b1'), null);
  assert.equal(api.relayRoute(room, 'player', 'host', undefined), null);
  api.playerDisconnect(room, 'b1', 2000);
  assert.equal(api.relayRoute(room, 'host', 'host', 'b1'), null);
  assert.equal(api.relayRoute(room, 'player', 'pt1', undefined), null);
  api.closeRoom(room);
  assert.equal(api.relayRoute(room, 'host', 'host', 'b1'), null);
  assert.equal(room.hostToken, '');
  assert.deepEqual(room.seats, {});
  assert.deepEqual(room.players, {});
  assert.deepEqual(room.playerTokens, {});
});
