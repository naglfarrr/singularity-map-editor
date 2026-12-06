// 三端分离的信封与房间状态机。纯函数，不碰 socket、不碰 React、不碰 world。
//
// v2：房间码 + 席位制。服务器保存房间码、席位和绑定；主持端仍然只负责世界投影和规则。
// 邀请链接/token 已移除；旧链接不再兼容。
export const PROTOCOL_VERSION = 2;

export type ClientRole = 'host' | 'player';
export type RoomRole = 'player' | 'spectator';
export type Role = ClientRole | 'server';

export type EnvelopeType =
  | 'room.create'
  | 'room.created'
  | 'room.lookup'
  | 'room.lobby'
  | 'room.join'
  | 'room.joined'
  | 'room.relay'
  | 'room.reconnect'
  | 'room.reconnected'
  | 'room.host.reconnect'
  | 'room.host.reconnected'
  | 'room.host.status'
  | 'room.seats'
  | 'room.seats.applied'
  | 'room.seat.release'
  | 'room.seat.released'
  | 'room.kick'
  | 'room.kicked'
  | 'peer.joined'
  | 'peer.left'
  | 'room.close'
  | 'room.closed'
  | 'error';

/** 主持端发布的一行角色席位；只含公开名，不含角色卡内容。 */
export interface SeatMeta { id: string; label: string }
/** 大厅里给玩家看的席位。taken 为 true 时不能选。 */
export interface LobbySeat { id: string; label: string; taken: boolean; online?: boolean }
export interface RoomCreatedPayload { roomId: string; code: string; hostToken: string; joinUrl: string }
export interface RoomLobbyPayload { roomId: string; code: string; seats: LobbySeat[] }
export interface RoomJoinedPayload {
  roomId: string;
  binding: string;
  playerToken: string;
  role: RoomRole;
  seatId?: string;
  hostOnline: boolean;
}
export interface RoomReconnectedPayload {
  roomId: string;
  binding: string;
  role: RoomRole;
  seatId?: string;
  hostOnline: boolean;
}
export interface PeerJoinedPayload { binding: string; role: RoomRole; seatId?: string }
export interface PeerLeftPayload { binding: string }
export interface RoomSeatsPayload { seats: SeatMeta[] }
export interface RoomSeatsAppliedPayload { seats: LobbySeat[]; released?: string[] }
export interface RoomSeatReleasedPayload { seatId: string; reason?: string }
export interface RoomKickedPayload { binding?: string; reason?: string }
export interface HostStatusPayload { online: boolean; graceEndsAt?: number }
export interface HostPlayerInfo { binding: string; role: RoomRole; seatId?: string; online: boolean }
export interface RoomHostReconnectedPayload {
  roomId: string;
  code: string;
  seats: LobbySeat[];
  players: HostPlayerInfo[];
}
export interface RoomClosedPayload { reason?: string }
export interface ErrorPayload { code: string; message?: string }

export interface Envelope {
  v: 2;
  type: EnvelopeType;
  requestId: string;
  roomId?: string;
  /** 房间码：只用于 lookup/join，不用于 relay 鉴权。 */
  code?: string;
  token?: string;
  /** 只允许主持端定向发给某个 binding；玩家端回主持时不填。 */
  to?: string;
  /** 服务器下行 relay 时填来源 binding；客户端上行不填。 */
  from?: string;
  /** 握手字段或现有 SyncBody；服务器不解析业务正文。 */
  payload?: unknown;
}

export const ENVELOPE_TYPES: readonly EnvelopeType[] = [
  'room.create', 'room.created', 'room.lookup', 'room.lobby', 'room.join', 'room.joined',
  'room.relay', 'room.reconnect', 'room.reconnected', 'room.host.reconnect', 'room.host.reconnected',
  'room.host.status', 'room.seats', 'room.seats.applied', 'room.seat.release', 'room.seat.released',
  'room.kick', 'room.kicked', 'peer.joined', 'peer.left', 'room.close', 'room.closed', 'error',
];

const HOST_SENDS = new Set<EnvelopeType>([
  'room.create', 'room.seats', 'room.seat.release', 'room.kick', 'room.relay', 'room.close',
]);
const PLAYER_SENDS = new Set<EnvelopeType>(['room.join', 'room.reconnect', 'room.relay']);
const SERVER_SENDS = new Set<EnvelopeType>([
  'room.created', 'room.lobby', 'room.joined', 'room.reconnected', 'room.host.reconnected',
  'room.host.status', 'room.seats.applied', 'room.seat.released', 'room.kicked',
  'room.relay', 'peer.joined', 'peer.left', 'room.closed', 'error',
]);

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** 宽松校验：只判信封本身；payload 交给业务层。 */
export function isEnvelope(value: unknown): value is Envelope {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  if (e.v !== PROTOCOL_VERSION) return false;
  if (typeof e.type !== 'string' || !ENVELOPE_TYPES.includes(e.type as EnvelopeType)) return false;
  if (!nonEmpty(e.requestId)) return false;
  if (e.roomId !== undefined && !nonEmpty(e.roomId)) return false;
  if (e.code !== undefined && !nonEmpty(e.code)) return false;
  if (e.token !== undefined && !nonEmpty(e.token)) return false;
  if (e.to !== undefined && !nonEmpty(e.to)) return false;
  if (e.from !== undefined && !nonEmpty(e.from)) return false;
  return true;
}

export function isSeatMeta(v: unknown): v is SeatMeta {
  return isRecord(v) && nonEmpty(v.id) && typeof v.label === 'string';
}
export function isLobbySeat(v: unknown): v is LobbySeat {
  return isRecord(v) && nonEmpty(v.id) && typeof v.label === 'string' && typeof v.taken === 'boolean'
    && (v.online === undefined || typeof v.online === 'boolean');
}
export function isSeatsPayload(v: unknown): v is SeatMeta[] {
  if (!Array.isArray(v) || v.length > 128) return false;
  const seen = new Set<string>();
  for (const s of v) {
    if (!isSeatMeta(s) || seen.has(s.id)) return false;
    seen.add(s.id);
  }
  return true;
}
export function isRoomCreatedPayload(v: unknown): v is RoomCreatedPayload {
  return isRecord(v) && nonEmpty(v.roomId) && nonEmpty(v.code) && nonEmpty(v.hostToken) && typeof v.joinUrl === 'string';
}
export function isRoomLobbyPayload(v: unknown): v is RoomLobbyPayload {
  return isRecord(v) && nonEmpty(v.roomId) && typeof v.code === 'string'
    && Array.isArray(v.seats) && v.seats.every(isLobbySeat);
}
export function isRoomRole(v: unknown): v is RoomRole {
  return v === 'player' || v === 'spectator';
}
export function isRoomJoinedPayload(v: unknown): v is RoomJoinedPayload {
  return isRecord(v) && nonEmpty(v.roomId) && nonEmpty(v.binding) && nonEmpty(v.playerToken)
    && isRoomRole(v.role) && (v.seatId === undefined || typeof v.seatId === 'string')
    && typeof v.hostOnline === 'boolean';
}
export function isRoomReconnectedPayload(v: unknown): v is RoomReconnectedPayload {
  return isRecord(v) && nonEmpty(v.roomId) && nonEmpty(v.binding) && isRoomRole(v.role)
    && (v.seatId === undefined || typeof v.seatId === 'string') && typeof v.hostOnline === 'boolean';
}
export function isPeerJoinedPayload(v: unknown): v is PeerJoinedPayload {
  return isRecord(v) && nonEmpty(v.binding) && isRoomRole(v.role)
    && (v.seatId === undefined || typeof v.seatId === 'string');
}
export function isPeerLeftPayload(v: unknown): v is PeerLeftPayload {
  return isRecord(v) && nonEmpty(v.binding);
}
export function isRoomSeatsPayload(v: unknown): v is RoomSeatsPayload {
  return isRecord(v) && isSeatsPayload(v.seats);
}
export function isRoomSeatsAppliedPayload(v: unknown): v is RoomSeatsAppliedPayload {
  return isRecord(v) && Array.isArray(v.seats) && v.seats.every(isLobbySeat)
    && (v.released === undefined || (Array.isArray(v.released) && v.released.every((x) => typeof x === 'string')));
}
export function isRoomSeatReleasedPayload(v: unknown): v is RoomSeatReleasedPayload {
  return isRecord(v) && nonEmpty(v.seatId) && (v.reason === undefined || typeof v.reason === 'string');
}
export function isRoomKickedPayload(v: unknown): v is RoomKickedPayload {
  return isRecord(v) && (v.binding === undefined || typeof v.binding === 'string')
    && (v.reason === undefined || typeof v.reason === 'string');
}
export function isHostStatusPayload(v: unknown): v is HostStatusPayload {
  return isRecord(v) && typeof v.online === 'boolean'
    && (v.graceEndsAt === undefined || typeof v.graceEndsAt === 'number');
}
export function isHostPlayerInfo(v: unknown): v is HostPlayerInfo {
  return isRecord(v) && nonEmpty(v.binding) && isRoomRole(v.role)
    && (v.seatId === undefined || typeof v.seatId === 'string') && typeof v.online === 'boolean';
}
export function isRoomHostReconnectedPayload(v: unknown): v is RoomHostReconnectedPayload {
  return isRecord(v) && nonEmpty(v.roomId) && typeof v.code === 'string'
    && Array.isArray(v.seats) && v.seats.every(isLobbySeat)
    && Array.isArray(v.players) && v.players.every(isHostPlayerInfo);
}
export function isRoomClosedPayload(v: unknown): v is RoomClosedPayload {
  return isRecord(v) && (v.reason === undefined || typeof v.reason === 'string');
}
export function isErrorPayload(v: unknown): v is ErrorPayload {
  return isRecord(v) && nonEmpty(v.code) && (v.message === undefined || typeof v.message === 'string');
}

export function clientCanSend(role: ClientRole, type: EnvelopeType): boolean {
  return role === 'host' ? HOST_SENDS.has(type) : PLAYER_SENDS.has(type);
}

export function serverCanSend(type: EnvelopeType): boolean {
  return SERVER_SENDS.has(type);
}

/**
 * relay 的形状：主持端必须带 to；玩家端必须不带 to（只能回主持端）。
 * 真正的房间/token 校验在 relayRoute()。
 */
export function relayShapeOk(role: ClientRole, e: Envelope): boolean {
  if (e.type !== 'room.relay') return false;
  if (e.from !== undefined) return false;
  return role === 'host' ? nonEmpty(e.to) : e.to === undefined;
}

// ---------- 房间状态机 ----------

export interface Seat {
  id: string;
  label: string;
  claimedBy: string | null;
  online: boolean;
  /** 断线时刻；在线时为 null。自动释放按它计时。 */
  offlineSince: number | null;
}

export interface PlayerBinding {
  binding: string;
  token: string;
  seatId: string | null;
  role: RoomRole;
  online: boolean;
  offlineSince: number | null;
}

export interface RoomState {
  roomId: string;
  code: string;
  hostToken: string;
  hostOnline: boolean;
  hostOfflineSince: number | null;
  closed: boolean;
  seats: Record<string, Seat>;
  players: Record<string, PlayerBinding>;
  /** playerToken -> binding */
  playerTokens: Record<string, string>;
}

export type JoinResult =
  | { ok: true; seatId: string | null; role: RoomRole; binding: string }
  | { ok: false; reason: 'closed' | 'invalid' | 'seat-unknown' | 'seat-taken' | 'token-collision' };

export function createRoomState(roomId: string, code: string, hostToken: string, seats: SeatMeta[] = []): RoomState {
  return {
    roomId, code, hostToken, hostOnline: true, hostOfflineSince: null, closed: false,
    seats: Object.fromEntries(seats.map((s) => [s.id, {
      id: s.id, label: s.label, claimedBy: null, online: false, offlineSince: null,
    }])),
    players: {}, playerTokens: {},
  };
}

/** 大厅/主持端共用的席位视图。 */
export function lobbySeats(room: RoomState): LobbySeat[] {
  return Object.values(room.seats).map((s) => ({
    id: s.id,
    label: s.label,
    taken: !!s.claimedBy,
    ...(s.claimedBy ? { online: s.online } : {}),
  }));
}

export interface ReleasedSeat { binding: string; seatId: string; role: RoomRole }

/**
 * 全量替换席位名单：
 * - 同 id 只更新 label，保留占用；
 * - 新 id 新增未占席位；
 * - 消失的 id 如果已被占，释放对应 binding 并让 token 失效。
 * 返回被释放的席位，调用方负责通知玩家和主持端。
 */
export function applySeats(room: RoomState, seats: SeatMeta[]): ReleasedSeat[] {
  if (room.closed) return [];
  const released: ReleasedSeat[] = [];
  const next: Record<string, Seat> = {};
  for (const meta of seats) {
    const old = room.seats[meta.id];
    next[meta.id] = old
      ? { ...old, label: meta.label }
      : { id: meta.id, label: meta.label, claimedBy: null, online: false, offlineSince: null };
  }
  for (const [id, old] of Object.entries(room.seats)) {
    if (next[id]) continue;
    if (!old.claimedBy) continue;
    const player = room.players[old.claimedBy];
    released.push({ binding: old.claimedBy, seatId: id, role: player?.role ?? 'player' });
    delete room.players[old.claimedBy];
    if (old.claimedBy) {
      for (const [token, binding] of Object.entries(room.playerTokens)) {
        if (binding === old.claimedBy) delete room.playerTokens[token];
      }
    }
  }
  room.seats = next;
  return released;
}

/** 玩家认领一个席位；先到先得。 */
export function claimSeat(room: RoomState, seatId: string, binding: string, playerToken: string): JoinResult {
  if (room.closed) return { ok: false, reason: 'closed' };
  if (!nonEmpty(seatId) || !nonEmpty(binding) || !nonEmpty(playerToken)) return { ok: false, reason: 'invalid' };
  if (playerToken === room.hostToken) return { ok: false, reason: 'token-collision' };
  if (room.players[binding] || room.playerTokens[playerToken]) return { ok: false, reason: 'token-collision' };
  const seat = room.seats[seatId];
  if (!seat) return { ok: false, reason: 'seat-unknown' };
  if (seat.claimedBy) return { ok: false, reason: 'seat-taken' };
  seat.claimedBy = binding;
  seat.online = true;
  seat.offlineSince = null;
  room.players[binding] = { binding, token: playerToken, seatId, role: 'player', online: true, offlineSince: null };
  room.playerTokens[playerToken] = binding;
  return { ok: true, seatId, role: 'player', binding };
}

/** 观众不占座。 */
export function claimSpectator(room: RoomState, binding: string, playerToken: string): JoinResult {
  if (room.closed) return { ok: false, reason: 'closed' };
  if (!nonEmpty(binding) || !nonEmpty(playerToken)) return { ok: false, reason: 'invalid' };
  if (playerToken === room.hostToken) return { ok: false, reason: 'token-collision' };
  if (room.players[binding] || room.playerTokens[playerToken]) return { ok: false, reason: 'token-collision' };
  room.players[binding] = { binding, token: playerToken, seatId: null, role: 'spectator', online: true, offlineSince: null };
  room.playerTokens[playerToken] = binding;
  return { ok: true, seatId: null, role: 'spectator', binding };
}

export function isHostToken(room: RoomState, token: string): boolean {
  return !room.closed && nonEmpty(token) && token === room.hostToken;
}

export function hostReconnect(room: RoomState, token: string, at = Date.now()): boolean {
  if (!isHostToken(room, token)) return false;
  room.hostOnline = true;
  room.hostOfflineSince = null;
  void at;
  return true;
}

export function hostDisconnect(room: RoomState, at = Date.now()): void {
  room.hostOnline = false;
  room.hostOfflineSince = at;
}

/** 玩家重连：拿回同一个 binding/席位；顺手亮起在线。 */
export function playerReconnect(room: RoomState, playerToken: string): PlayerBinding | null {
  if (room.closed || !nonEmpty(playerToken) || playerToken === room.hostToken) return null;
  const binding = room.playerTokens[playerToken];
  if (!binding) return null;
  const p = room.players[binding];
  if (!p) return null;
  p.online = true;
  p.offlineSince = null;
  if (p.seatId) {
    const seat = room.seats[p.seatId];
    if (seat && seat.claimedBy === binding) {
      seat.online = true;
      seat.offlineSince = null;
    }
  }
  return p;
}

export function playerDisconnect(room: RoomState, binding: string, at = Date.now()): void {
  const p = room.players[binding];
  if (!p) return;
  p.online = false;
  p.offlineSince = at;
  if (p.seatId) {
    const seat = room.seats[p.seatId];
    if (seat && seat.claimedBy === binding) {
      seat.online = false;
      seat.offlineSince = at;
    }
  }
}

/** 释放一个席位；返回被释放的 binding（没有占用时返回 null）。 */
export function releaseSeat(room: RoomState, seatId: string): { seatId: string; binding: string; role: RoomRole; token: string | null } | null {
  if (room.closed) return null;
  const seat = room.seats[seatId];
  if (!seat) return null;
  const binding = seat.claimedBy;
  if (!binding) return null;
  const player = room.players[binding];
  const role = player?.role ?? 'player';
  const token = player?.token ?? null;
  delete room.players[binding];
  for (const [t, b] of Object.entries(room.playerTokens)) {
    if (b === binding) delete room.playerTokens[t];
  }
  seat.claimedBy = null;
  seat.online = false;
  seat.offlineSince = null;
  return { seatId, binding, role, token };
}

/** 踢掉一条绑定；返回被释放的席位（观众没有席位）。 */
export function kickPlayer(room: RoomState, binding: string): { seatId: string | null; role: RoomRole } | null {
  const p = room.players[binding];
  if (!p) return null;
  const seatId = p.seatId;
  const role = p.role;
  if (seatId) releaseSeat(room, seatId);
  else {
    delete room.players[binding];
    for (const [t, b] of Object.entries(room.playerTokens)) {
      if (b === binding) delete room.playerTokens[t];
    }
  }
  return { seatId, role };
}

/** 离线超时自动释放；只在主持端在线时调用。返回释放记录。 */
export function expireOfflineSeats(room: RoomState, now: number, ttlMs: number): ReleasedSeat[] {
  if (room.closed || !room.hostOnline || ttlMs <= 0) return [];
  const out: ReleasedSeat[] = [];
  for (const seat of Object.values(room.seats)) {
    if (!seat.claimedBy) continue;
    const p = room.players[seat.claimedBy];
    if (!p || p.online) continue;
    const since = p.offlineSince ?? seat.offlineSince;
    if (since === null || now - since < ttlMs) continue;
    out.push({ binding: seat.claimedBy, seatId: seat.id, role: p.role });
    releaseSeat(room, seat.id);
  }
  return out;
}

export function closeRoom(room: RoomState): void {
  room.closed = true;
  room.hostOnline = false;
  room.hostOfflineSince = null;
  room.hostToken = '';
  room.seats = {};
  room.players = {};
  room.playerTokens = {};
}

export type RelayRoute =
  | { from: 'host'; to: string }
  | { from: 'player'; to: 'host' };

/**
 * 校验 relay 的真实路由：
 * - 主持端只能发本房间某个在线 binding；
 * - 玩家/观众只能回主持端，且主持端在线。
 */
export function relayRoute(room: RoomState, role: ClientRole, token: string, to?: string): RelayRoute | null {
  if (room.closed) return null;
  if (role === 'host') {
    if (token !== room.hostToken || !room.hostOnline || !nonEmpty(to)) return null;
    const p = room.players[to];
    return p && p.online ? { from: 'host', to } : null;
  }
  if (!room.hostOnline || token === room.hostToken) return null;
  const binding = room.playerTokens[token];
  if (!binding || !room.players[binding]?.online) return null;
  return { from: 'player', to: 'host' };
}
