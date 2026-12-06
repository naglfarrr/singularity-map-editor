// 转发型服务器的房间表：房间码、席位、绑定、重连、离线释放、主持端宽限。
// 纯内存、纯逻辑；socket 在 server/index.ts。
import {
  applySeats, claimSeat, claimSpectator, closeRoom, createRoomState, expireOfflineSeats,
  hostDisconnect, hostReconnect, kickPlayer, playerDisconnect, playerReconnect, releaseSeat,
  relayRoute, type ClientRole, type RelayRoute, type ReleasedSeat, type RoomRole,
  type RoomState, type SeatMeta,
} from '../src/protocol';

export interface RoomEntry {
  state: RoomState;
  createdAt: number;
  touchedAt: number;
}

export type JoinFailReason = 'closed' | 'invalid' | 'seat-unknown' | 'seat-taken' | 'token-collision';
export type JoinOutcome =
  | { ok: true; seatId: string | null; role: RoomRole; binding: string; room: RoomState }
  | { ok: false; reason: JoinFailReason };

export interface SeatsOutcome {
  ok: boolean;
  room?: RoomState;
  released?: ReleasedSeat[];
  reason?: 'closed' | 'host-offline' | 'invalid';
}

export interface SweepResult {
  closed: Array<{ roomId: string; reason: 'expired' | 'host-timeout' }>;
  released: Array<{ roomId: string; binding: string; seatId: string; role: RoomRole }>;
}

/** 房间码大小写/空格/连字符都不敏感；统一成大写无分隔。 */
export function normalizeRoomCode(value: unknown): string {
  return typeof value === 'string' ? value.trim().toUpperCase().replace(/[\s-]/g, '') : '';
}

export class RoomService {
  private rooms = new Map<string, RoomEntry>();
  private codes = new Map<string, string>();
  private readonly ttlMs: number;
  private readonly hostGraceMs: number;
  private readonly seatOfflineTtlMs: number;
  private readonly now: () => number;

  constructor(options: {
    now?: () => number;
    ttlMs?: number;
    hostGraceMs?: number;
    seatOfflineTtlMs?: number;
  } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? 12 * 60 * 60 * 1000;
    this.hostGraceMs = options.hostGraceMs ?? 3 * 60 * 1000;
    this.seatOfflineTtlMs = options.seatOfflineTtlMs ?? 10 * 60 * 1000;
  }

  create(roomId: string, code: string, hostToken: string, seats: SeatMeta[] = []): RoomState | null {
    const normalized = normalizeRoomCode(code);
    if (!roomId || !normalized || !hostToken || this.rooms.has(roomId) || this.codes.has(normalized)) return null;
    const state = createRoomState(roomId, normalized, hostToken, seats);
    const at = this.now();
    this.rooms.set(roomId, { state, createdAt: at, touchedAt: at });
    this.codes.set(normalized, roomId);
    return state;
  }

  hasCode(code: string): boolean {
    return this.codes.has(normalizeRoomCode(code));
  }

  /** 只读，不刷新 TTL：查码/鉴权失败不能续房间寿命。 */
  peek(roomId: string): RoomState | null {
    const entry = this.rooms.get(roomId);
    if (!entry || entry.state.closed) return null;
    const at = this.now();
    // sweep 每 60 秒才跑一次；宽限/TTL 到点后先在这里拒绝，别让玩家加入一个必死的房。
    if (at - entry.touchedAt > this.ttlMs) return null;
    if (!entry.state.hostOnline && entry.state.hostOfflineSince !== null
      && at - entry.state.hostOfflineSince > this.hostGraceMs) return null;
    return entry.state;
  }

  peekByCode(code: string): RoomState | null {
    const roomId = this.codes.get(normalizeRoomCode(code));
    return roomId ? this.peek(roomId) : null;
  }

  private touch(roomId: string): void {
    const entry = this.rooms.get(roomId);
    if (entry) entry.touchedAt = this.now();
  }

  /** 主持端全量发布角色名单。 */
  issueSeats(roomId: string, hostToken: string, seats: SeatMeta[]): SeatsOutcome {
    const state = this.peek(roomId);
    if (!state) return { ok: false, reason: 'closed' };
    if (!state.hostOnline || state.hostToken !== hostToken) return { ok: false, reason: 'host-offline' };
    if (!Array.isArray(seats) || seats.length > 128) return { ok: false, reason: 'invalid' };
    const seen = new Set<string>();
    for (const s of seats) {
      if (!s || typeof s.id !== 'string' || !s.id || typeof s.label !== 'string' || seen.has(s.id)) {
        return { ok: false, reason: 'invalid' };
      }
      seen.add(s.id);
    }
    const released = applySeats(state, seats);
    this.touch(roomId);
    return { ok: true, room: state, released };
  }

  join(roomId: string, seatId: string | null, spectator: boolean, binding: string, playerToken: string): JoinOutcome {
    const state = this.peek(roomId);
    if (!state) return { ok: false, reason: 'closed' };
    const result = spectator
      ? claimSpectator(state, binding, playerToken)
      : claimSeat(state, seatId ?? '', binding, playerToken);
    if (result.ok) this.touch(roomId);
    return result.ok
      ? { ...result, room: state }
      : result;
  }

  reconnect(roomId: string, playerToken: string): { room: RoomState; binding: string; seatId: string | null; role: RoomRole } | null {
    const state = this.peek(roomId);
    if (!state) return null;
    const player = playerReconnect(state, playerToken);
    if (!player) return null;
    this.touch(roomId);
    return { room: state, binding: player.binding, seatId: player.seatId, role: player.role };
  }

  releaseSeat(roomId: string, hostToken: string, seatId: string): { room: RoomState; seatId: string; binding: string; role: RoomRole } | null {
    const state = this.peek(roomId);
    if (!state || !state.hostOnline || state.hostToken !== hostToken) return null;
    const released = releaseSeat(state, seatId);
    if (!released) return null;
    this.touch(roomId);
    return { room: state, seatId: released.seatId, binding: released.binding, role: released.role };
  }

  kick(roomId: string, hostToken: string, binding: string): { room: RoomState; binding: string; seatId: string | null; role: RoomRole } | null {
    const state = this.peek(roomId);
    if (!state || !state.hostOnline || state.hostToken !== hostToken) return null;
    const kicked = kickPlayer(state, binding);
    if (!kicked) return null;
    this.touch(roomId);
    return { room: state, binding, seatId: kicked.seatId, role: kicked.role };
  }

  relay(roomId: string, role: ClientRole, token: string, to?: string): { room: RoomState; route: RelayRoute } | null {
    const state = this.peek(roomId);
    if (!state) return null;
    const route = relayRoute(state, role, token, to);
    if (!route) return null;
    this.touch(roomId);
    return { room: state, route };
  }

  close(roomId: string, hostToken: string): RoomState | null {
    const state = this.peek(roomId);
    if (!state || !state.hostOnline || state.hostToken !== hostToken) return null;
    closeRoom(state);
    this.drop(roomId);
    return state;
  }

  /** 主持端断开：不关房，进入宽限。 */
  hostDisconnected(roomId: string, at = this.now()): RoomState | null {
    const state = this.peek(roomId);
    if (!state) return null;
    hostDisconnect(state, at);
    this.touch(roomId);
    return state;
  }

  hostReconnected(roomId: string, hostToken: string, at = this.now()): RoomState | null {
    const entry = this.rooms.get(roomId);
    if (!entry) return null;
    const state = this.peek(roomId);
    // 宽限/TTL 已过但 sweep 还没来得及跑：这里也不能再复活，否则玩家会看到一个“半死”的房间。
    if (!state) {
      closeRoom(entry.state);
      this.drop(roomId);
      return null;
    }
    if (!hostReconnect(state, hostToken, at)) return null;
    this.touch(roomId);
    return state;
  }

  playerDisconnected(roomId: string, binding: string, at = this.now()): RoomState | null {
    const state = this.peek(roomId);
    if (!state) return null;
    playerDisconnect(state, binding, at);
    return state;
  }

  private drop(roomId: string): void {
    const entry = this.rooms.get(roomId);
    if (entry) this.codes.delete(entry.state.code);
    this.rooms.delete(roomId);
  }

  /** 过期房间清掉；同时释放离线超时的席位。 */
  sweep(): SweepResult {
    const at = this.now();
    const closed: SweepResult['closed'] = [];
    const released: SweepResult['released'] = [];
    for (const [id, entry] of [...this.rooms]) {
      const state = entry.state;
      if (!state.hostOnline && state.hostOfflineSince !== null && at - state.hostOfflineSince > this.hostGraceMs) {
        closeRoom(state);
        this.drop(id);
        closed.push({ roomId: id, reason: 'host-timeout' });
        continue;
      }
      if (at - entry.touchedAt > this.ttlMs) {
        closeRoom(state);
        this.drop(id);
        closed.push({ roomId: id, reason: 'expired' });
        continue;
      }
      for (const gone of expireOfflineSeats(state, at, this.seatOfflineTtlMs)) {
        released.push({ roomId: id, binding: gone.binding, seatId: gone.seatId, role: gone.role });
        this.touch(id);
      }
    }
    return { closed, released };
  }

  size(): number {
    return this.rooms.size;
  }
}
