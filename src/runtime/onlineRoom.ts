// 线上房间：房间码、席位、加入/重连、主持端宽限、观众。Transport 只管收发，生命周期在这里。
// 主持端仍然是规则权威；服务器只保存房间码、席位、绑定和 token，不碰 world。
import {
  isHostStatusPayload, isRoomCreatedPayload, isRoomHostReconnectedPayload, isRoomJoinedPayload,
  isRoomKickedPayload, isRoomLobbyPayload, isRoomReconnectedPayload, isRoomSeatReleasedPayload,
  isRoomSeatsAppliedPayload,
  type LobbySeat, type RoomRole, type SeatMeta,
} from '../protocol';
import { getRealWorld } from '../core/store';
import { RelayError, connectRelay, type RelaySocket } from './wsSocket';
import { createWsTransport } from './transportWs';
import {
  registerOnlinePlayer, markOnlinePeerOffline, resetLiveMove, resetPlayerBindings,
  send, setLiveMoveEnabled, setTransport, unregisterOnlinePlayer, useLocalTransport,
} from './sync';

export const relayUrl = (): string => {
  const env = import.meta.env;
  if (env?.VITE_SERVER_URL) return env.VITE_SERVER_URL;
  const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
  if (location.protocol === 'file:' || !location.hostname) return 'ws://127.0.0.1:8787';
  const port = location.port;
  if (port !== '5178' && port !== '5179') return `${wsProto}://${location.host}`;
  return `${wsProto}://${location.hostname}:8787`;
};

const HOST_KEY = 'ts-online-host-v2';
const SESSIONS_KEY = 'ts-online-sessions-v2';
const RECONNECT_DELAYS = [500, 1000, 2000, 4000, 8000];
export const OLD_LINK_MESSAGE = '旧邀请链接已失效，请向 GM 要房间码。';

export interface OnlineSession {
  roomCode: string;
  roomId: string;
  playerToken: string;
  binding: string;
  role: RoomRole;
  seatId: string | null;
  viewPcId?: string;
}
interface SavedSession extends OnlineSession { updatedAt: number }
interface HostSeat {
  id: string;
  label: string;
  binding: string | null;
  online: boolean;
}
interface HostState {
  socket: RelaySocket;
  transport: ReturnType<typeof createWsTransport>;
  roomId: string;
  code: string;
  hostToken: string;
  joinUrl: string;
  seats: Map<string, HostSeat>;
  status: OnlineHostStatus;
  attempt: number;
  timer?: ReturnType<typeof setTimeout>;
  terminal: boolean;
  offRaw?: () => void;
}
interface PlayerState {
  socket: RelaySocket;
  transport: ReturnType<typeof createWsTransport>;
  roomId: string;
  roomCode: string;
  playerToken: string;
  binding: string;
  role: RoomRole;
  seatId: string | null;
  viewPcId?: string;
  hostOnline: boolean;
  status: OnlinePlayerStatus;
  attempt: number;
  timer?: ReturnType<typeof setTimeout>;
  terminal: boolean;
  offRaw?: () => void;
}

export type OnlineHostStatus = 'online' | 'reconnecting' | 'closed';
export type OnlinePlayerStatus = 'online' | 'reconnecting' | 'closed';
export interface PlayerLink { status: OnlinePlayerStatus; hostOnline: boolean }

let host: HostState | null = null;
let player: PlayerState | null = null;
const peers = new Set<string>();
let peerCount = 0;
const peerHandlers = new Set<(n: number) => void>();
const setPeers = (n: number) => { peerCount = n; for (const fn of [...peerHandlers]) fn(n); };
export const onlinePeerCount = () => peerCount;
export function onOnlinePeers(fn: (n: number) => void): () => void {
  peerHandlers.add(fn);
  fn(peerCount);
  return () => { peerHandlers.delete(fn); };
}

const playerClosedHandlers = new Set<(reason: string) => void>();
const hostClosedHandlers = new Set<(reason: string) => void>();
const hostStatusHandlers = new Set<(status: OnlineHostStatus) => void>();
const playerLinkHandlers = new Set<(link: PlayerLink) => void>();
const seatHandlers = new Set<() => void>();

export function onOnlinePlayerClosed(fn: (reason: string) => void): () => void {
  playerClosedHandlers.add(fn);
  return () => { playerClosedHandlers.delete(fn); };
}
export function onOnlineHostClosed(fn: (reason: string) => void): () => void {
  hostClosedHandlers.add(fn);
  return () => { hostClosedHandlers.delete(fn); };
}
export function onOnlineHostStatus(fn: (status: OnlineHostStatus) => void): () => void {
  hostStatusHandlers.add(fn);
  fn(host?.status ?? 'closed');
  return () => { hostStatusHandlers.delete(fn); };
}
export function onOnlinePlayerLink(fn: (link: PlayerLink) => void): () => void {
  playerLinkHandlers.add(fn);
  fn(playerLink());
  return () => { playerLinkHandlers.delete(fn); };
}
export function onOnlineSeats(fn: () => void): () => void {
  seatHandlers.add(fn);
  fn();
  return () => { seatHandlers.delete(fn); };
}
const notifySeats = () => { for (const fn of [...seatHandlers]) fn(); };
const notifyHostStatus = (status: OnlineHostStatus) => { for (const fn of [...hostStatusHandlers]) fn(status); };
const notifyPlayerLink = () => {
  const link = playerLink();
  for (const fn of [...playerLinkHandlers]) fn(link);
};

export function playerLink(): PlayerLink {
  return { status: player?.status ?? 'closed', hostOnline: player?.hostOnline ?? false };
}
export function onlinePlayerHostOnline(): boolean { return !!player?.hostOnline; }
export function onlineHostStatus(): OnlineHostStatus { return host?.status ?? 'closed'; }
export function onlineHostInfo(): { roomId: string; code: string; joinUrl: string } | null {
  return host ? { roomId: host.roomId, code: host.code, joinUrl: host.joinUrl } : null;
}
export function onlinePlayerInfo(): {
  roomId: string; roomCode: string; binding: string; role: RoomRole; seatId: string | null; viewPcId?: string;
} | null {
  return player ? {
    roomId: player.roomId, roomCode: player.roomCode, binding: player.binding,
    role: player.role, seatId: player.seatId, ...(player.viewPcId ? { viewPcId: player.viewPcId } : {}),
  } : null;
}
export function onlineSeats(): LobbySeat[] {
  return host ? [...host.seats.values()].map((s) => ({
    id: s.id, label: s.label, taken: !!s.binding, online: s.online,
  })) : [];
}

const readJson = <T,>(key: string): T | null => {
  try { const raw = globalThis.localStorage?.getItem(key); return raw ? JSON.parse(raw) as T : null; } catch { return null; }
};
const writeJson = (key: string, value: unknown): void => {
  try { globalThis.localStorage?.setItem(key, JSON.stringify(value)); } catch { /* unavailable */ }
};
const removeKey = (key: string): void => {
  try { globalThis.localStorage?.removeItem(key); } catch { /* unavailable */ }
};

const normalizeCode = (value: string): string => value.trim().toUpperCase().replace(/[\s-]/g, '');
/** 手动输码进来也要刷新得回来：把房间码写回地址栏，观众再补上 spectate=1。 */
function rememberRoomInUrl(code: string, role: 'player' | 'spectator'): void {
  try {
    if (typeof location === 'undefined' || typeof history === 'undefined') return;
    const u = new URL(location.href);
    u.searchParams.set('room', normalizeCode(code));
    if (role === 'spectator') u.searchParams.set('spectate', '1');
    else u.searchParams.delete('spectate');
    history.replaceState(history.state, '', u.toString());
  } catch { /* 地址栏不可写就算了，会话仍然保存在 localStorage */ }
}
const sessionKey = (s: Pick<OnlineSession, 'roomCode' | 'role' | 'seatId'>) =>
  `${SESSIONS_KEY}:${normalizeCode(s.roomCode)}:${s.role === 'spectator' ? 'spectator' : s.seatId ?? 'seat'}`;

function saveSession(s: OnlineSession): void {
  const saved: SavedSession = { ...s, roomCode: normalizeCode(s.roomCode), updatedAt: Date.now() };
  writeJson(sessionKey(saved), saved);
}
function removeSession(s: OnlineSession): void {
  removeKey(sessionKey({ ...s, roomCode: normalizeCode(s.roomCode) }));
}
export function savedSessionForCode(code: string, role?: RoomRole): SavedSession | null {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return null;
    const prefix = `${SESSIONS_KEY}:${normalizeCode(code)}:`;
    const out: SavedSession[] = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (!k?.startsWith(prefix)) continue;
      const parsed = readJson<SavedSession>(k);
      if (parsed?.playerToken && (!role || parsed.role === role)) out.push(parsed);
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out[0] ?? null;
  } catch { return null; }
}

/** 最近一次保存的会话（不限定房间码）；刷新/测试恢复用。 */
export function latestSavedSession(): SavedSession | null {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return null;
    const out: SavedSession[] = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (!k?.startsWith(`${SESSIONS_KEY}:`)) continue;
      const parsed = readJson<SavedSession>(k);
      if (parsed?.playerToken) out.push(parsed);
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out[0] ?? null;
  } catch { return null; }
}

const hostSaved = (): { roomId: string; code: string; hostToken: string; joinUrl: string } | null => {
  const saved = readJson<{ roomId?: string; code?: string; hostToken?: string; joinUrl?: string }>(HOST_KEY);
  return saved?.roomId && saved.code && saved.hostToken
    ? { roomId: saved.roomId, code: saved.code, hostToken: saved.hostToken, joinUrl: saved.joinUrl ?? '' }
    : null;
};

function attachHostSocket(state: HostState): void {
  const socket = state.socket;
  state.transport = createWsTransport({
    role: 'host', socket, roomId: state.roomId, token: state.hostToken,
    knownPeers: [...peers],
    onPeerJoined: (binding, info) => {
      if (host !== state) return;
      peers.add(binding);
      setPeers(peers.size);
      const seat = info.seatId ? state.seats.get(info.seatId) : undefined;
      if (seat) { seat.binding = binding; seat.online = true; }
      if (info.role === 'spectator') registerOnlinePlayer(binding, '', true);
      else if (info.seatId) registerOnlinePlayer(binding, info.seatId);
      notifySeats();
    },
    onPeerLeft: (binding) => {
      if (host !== state) return;
      peers.delete(binding);
      setPeers(peers.size);
      for (const seat of state.seats.values()) if (seat.binding === binding) { seat.online = false; }
      markOnlinePeerOffline(binding);
      notifySeats();
    },
    onSocketClosed: (reason, code) => {
      if (host !== state || state.socket !== socket || state.terminal) return;
      if (code === 4001) { terminalHost(state, '已在另一个窗口打开', false); return; }
      scheduleHostReconnect(state, reason);
    },
    onRoomClosed: (reason) => { if (host === state && state.socket === socket) terminalHost(state, reason, true); },
  });
  state.offRaw = socket.onEnvelope((e) => {
    if (host !== state) return;
    if (e.type === 'room.seat.released' && isRoomSeatReleasedPayload(e.payload)) {
      applyHostSeatReleased(e.payload.seatId);
    }
  });
  setTransport(state.transport);
}

function scheduleHostReconnect(state: HostState, reason: string): void {
  if (host !== state || state.terminal) return;
  state.status = 'reconnecting';
  notifyHostStatus('reconnecting');
  const delay = RECONNECT_DELAYS[Math.min(state.attempt, RECONNECT_DELAYS.length - 1)];
  state.attempt++;
  if (state.timer !== undefined) clearTimeout(state.timer);
  state.timer = setTimeout(() => { void attemptHostReconnect(state); }, delay);
  void reason;
}

async function attemptHostReconnect(state: HostState): Promise<void> {
  if (host !== state || state.terminal) return;
  let socket: RelaySocket | null = null;
  let closeCode: number | undefined;
  let offClose: (() => void) | undefined;
  try {
    socket = await connectRelay(relayUrl());
    offClose = socket.onClose((_reason, code) => { closeCode = code; });
    const re = await socket.request('room.host.reconnect', {
      roomId: state.roomId, token: state.hostToken,
    });
    offClose?.();
    if (host !== state || state.terminal) { socket.close(); return; }
    if (!isRoomHostReconnectedPayload(re.payload)) throw new Error('服务器没有回房间快照');
    const payload = re.payload;
    state.socket = socket;
    state.code = payload.code || state.code;
    state.seats = new Map(payload.seats.map((s) => [s.id, {
      id: s.id, label: s.label, binding: null, online: !!s.online,
    }]));
    const online = new Set<string>();
    for (const p of payload.players) {
      const seat = p.seatId ? state.seats.get(p.seatId) : undefined;
      if (seat) { seat.binding = p.binding; seat.online = p.online; }
      if (p.role === 'spectator') registerOnlinePlayer(p.binding, '', true);
      else if (p.seatId) registerOnlinePlayer(p.binding, p.seatId);
      if (p.online) online.add(p.binding);
    }
    peers.clear(); for (const b of online) peers.add(b); setPeers(peers.size);
    state.status = 'online'; state.attempt = 0;
    attachHostSocket(state);
    notifyHostStatus('online');
    notifySeats();
    // 主持端刚恢复：立刻补一份世界，玩家不用等下一次操作。
    send({ type: 'world', world: getRealWorld() });
  } catch (e) {
    offClose?.();
    socket?.close();
    if (host !== state || state.terminal) return;
    if (closeCode === 4001) { terminalHost(state, '已在另一个窗口打开', false); return; }
    if (e instanceof RelayError && e.code === 'reconnect-failed') {
      terminalHost(state, '房间已关闭或主持凭据失效', true);
      return;
    }
    scheduleHostReconnect(state, e instanceof Error ? e.message : '重连失败');
  }
}

function terminalHost(state: HostState, reason: string, clearCredentials: boolean): void {
  if (host !== state || state.terminal) return;
  state.terminal = true;
  host = null;
  if (state.timer !== undefined) clearTimeout(state.timer);
  state.offRaw?.();
  if (clearCredentials) removeKey(HOST_KEY);
  peers.clear(); setPeers(0);
  useLocalTransport();
  resetPlayerBindings();
  resetLiveMove();
  notifyHostStatus('closed');
  for (const fn of [...hostClosedHandlers]) fn(reason);
}

/** 开一个线上房间。主持端发布当前角色名单；玩家只拿席位公开名。 */
export async function createOnlineHostRoom(seats: SeatMeta[], url = relayUrl()): Promise<{ roomId: string; code: string; joinUrl: string }> {
  if (host) return { roomId: host.roomId, code: host.code, joinUrl: host.joinUrl };
  const socket = await connectRelay(url);
  try {
    const created = await socket.request('room.create', { payload: { seats } });
    if (!isRoomCreatedPayload(created.payload)) throw new Error('服务器没有回房间码');
    const { roomId, code, hostToken, joinUrl } = created.payload;
    resetPlayerBindings();
    peers.clear(); setPeers(0);
    host = {
      socket, transport: null as unknown as HostState['transport'],
      roomId, code, hostToken, joinUrl,
      seats: new Map(seats.map((s) => [s.id, { id: s.id, label: s.label, binding: null, online: false }])),
      status: 'online', attempt: 0, terminal: false,
    };
    attachHostSocket(host);
    writeJson(HOST_KEY, { roomId, code, hostToken, joinUrl });
    setLiveMoveEnabled(true);
    notifySeats();
    return { roomId, code, joinUrl };
  } catch (e) {
    socket.close();
    throw e;
  }
}

/** 刷新/断线后主持端拿 hostToken 回来；服务器把席位和绑定快照一起给。 */
export async function resumeOnlineHostRoom(url = relayUrl()): Promise<boolean> {
  if (host) return true;
  const saved = hostSaved();
  if (!saved) return false;
  let socket: RelaySocket | null = null;
  try {
    socket = await connectRelay(url);
    const re = await socket.request('room.host.reconnect', { roomId: saved.roomId, token: saved.hostToken });
    if (!isRoomHostReconnectedPayload(re.payload)) throw new Error('服务器没有回房间快照');
    const payload = re.payload;
    host = {
      socket, transport: null as unknown as HostState['transport'],
      roomId: payload.roomId, code: payload.code, hostToken: saved.hostToken,
      joinUrl: saved.joinUrl || '',
      seats: new Map(payload.seats.map((s) => [s.id, { id: s.id, label: s.label, binding: null, online: !!s.online }])),
      status: 'online', attempt: 0, terminal: false,
    };
    const online = new Set<string>();
    for (const p of payload.players) {
      const seat = p.seatId ? host.seats.get(p.seatId) : undefined;
      if (seat) { seat.binding = p.binding; seat.online = p.online; }
      if (p.role === 'spectator') registerOnlinePlayer(p.binding, '', true);
      else if (p.seatId) registerOnlinePlayer(p.binding, p.seatId);
      if (p.online) online.add(p.binding);
    }
    peers.clear(); for (const b of online) peers.add(b); setPeers(peers.size);
    attachHostSocket(host);
    setLiveMoveEnabled(true);
    notifyHostStatus('online');
    notifySeats();
    send({ type: 'world', world: getRealWorld() });
    return true;
  } catch (e) {
    socket?.close();
    if (e instanceof RelayError && (e.code === 'reconnect-failed' || e.code === 'unknown-room')) {
      removeKey(HOST_KEY);
      return false;
    }
    throw e;
  }
}

/** 主持端实时更新角色名单；服务器原子替换并释放被删掉的席位。 */
export async function publishOnlineSeats(seats: SeatMeta[]): Promise<LobbySeat[]> {
  if (!host) throw new Error('还没开线上房间');
  const state = host;
  const applied = await state.socket.request('room.seats', {
    roomId: state.roomId, token: state.hostToken, payload: { seats },
  });
  if (!isRoomSeatsAppliedPayload(applied.payload)) throw new Error('服务器没有回名单');
  const released = new Set(applied.payload.released ?? []);
  const next = new Map<string, HostSeat>();
  for (const s of applied.payload.seats) {
    const old = state.seats.get(s.id);
    // 同 id 先删后加也算释放：旧 binding 不能继续留在主持端。
    if (released.has(s.id) && old?.binding) {
      unregisterOnlinePlayer(old.binding);
      peers.delete(old.binding);
    }
    next.set(s.id, {
      id: s.id, label: s.label,
      binding: released.has(s.id) ? null : old?.binding ?? null,
      online: released.has(s.id) ? false : s.online ?? old?.online ?? false,
    });
  }
  for (const [id, old] of state.seats) {
    if (next.has(id)) continue;
    if (old.binding) { unregisterOnlinePlayer(old.binding); peers.delete(old.binding); }
    void id;
  }
  state.seats = next;
  setPeers(peers.size);
  notifySeats();
  return applied.payload.seats;
}

/** 主持端手动释放某个席位（换设备/角色换人）。 */
export async function releaseOnlineSeat(seatId: string): Promise<void> {
  if (!host) throw new Error('还没开线上房间');
  const state = host;
  await state.socket.request('room.seat.release', {
    roomId: state.roomId, token: state.hostToken, payload: { seatId },
  });
  applyHostSeatReleased(seatId);
}

/** 踢掉一条连接（席位或观众）。 */
export async function kickOnlinePeer(binding: string): Promise<void> {
  if (!host) throw new Error('还没开线上房间');
  const state = host;
  const seat = [...state.seats.values()].find((s) => s.binding === binding);
  await state.socket.request('room.kick', {
    roomId: state.roomId, token: state.hostToken, payload: { binding },
  });
  unregisterOnlinePlayer(binding);
  peers.delete(binding); setPeers(peers.size);
  if (seat) { seat.binding = null; seat.online = false; }
  notifySeats();
}

function applyHostSeatReleased(seatId: string): void {
  if (!host) return;
  const seat = host.seats.get(seatId);
  if (!seat) return;
  if (seat.binding) {
    unregisterOnlinePlayer(seat.binding);
    peers.delete(seat.binding);
    setPeers(peers.size);
  }
  seat.binding = null;
  seat.online = false;
  notifySeats();
}

/** 关房，切回本地窗口模式。 */
export async function closeOnlineHostRoom(): Promise<void> {
  if (!host) return;
  const current = host;
  host = null;
  current.terminal = true;
  if (current.timer !== undefined) clearTimeout(current.timer);
  current.offRaw?.();
  peers.clear(); setPeers(0);
  removeKey(HOST_KEY);
  try {
    if (current.socket.open) {
      await current.socket.request('room.close', { roomId: current.roomId, token: current.hostToken });
    } else {
      // 网络断着时用户点关房：先短连恢复主持身份，再关，别让玩家白等三分钟。
      const socket = await connectRelay(relayUrl());
      try {
        await socket.request('room.host.reconnect', { roomId: current.roomId, token: current.hostToken });
        await socket.request('room.close', { roomId: current.roomId, token: current.hostToken });
      } finally { socket.close(); }
    }
  } catch { /* already closed */ }
  current.socket.close();
  useLocalTransport();
  resetPlayerBindings();
  resetLiveMove();
  notifyHostStatus('closed');
}

/** 大厅：只查房间码，不占座。 */
export async function lookupOnlineRoom(code: string, url = relayUrl()): Promise<{ roomId: string; code: string; seats: LobbySeat[] }> {
  const socket = await connectRelay(url);
  try {
    const lobby = await socket.request('room.lookup', { code: normalizeCode(code) });
    if (!isRoomLobbyPayload(lobby.payload)) throw new Error('服务器没有回大厅');
    return lobby.payload;
  } finally {
    socket.close();
  }
}

function attachPlayerSocket(state: PlayerState): void {
  const socket = state.socket;
  state.transport = createWsTransport({
    role: 'player', socket, roomId: state.roomId, token: state.playerToken,
    onSocketClosed: (reason, code) => {
      if (player !== state || state.socket !== socket || state.terminal) return;
      if (code === 4001) { terminalPlayer(state, '已在另一个窗口打开', false); return; }
      schedulePlayerReconnect(state, reason);
    },
    onRoomClosed: (reason) => { if (player === state && state.socket === socket) terminalPlayer(state, reason, true); },
  });
  state.offRaw = socket.onEnvelope((e) => {
    if (player !== state) return;
    if (e.type === 'room.host.status' && isHostStatusPayload(e.payload)) {
      state.hostOnline = e.payload.online;
      notifyPlayerLink();
      return;
    }
    if (e.type === 'room.seat.released' && isRoomSeatReleasedPayload(e.payload)) {
      terminalPlayer(state, '席位已被释放，请重新选择角色', true);
      return;
    }
    if (e.type === 'room.kicked' && isRoomKickedPayload(e.payload)) {
      terminalPlayer(state, '你已被移出房间', true);
    }
  });
  setTransport(state.transport);
}

function schedulePlayerReconnect(state: PlayerState, reason: string): void {
  if (player !== state || state.terminal) return;
  state.status = 'reconnecting';
  notifyPlayerLink();
  const delay = RECONNECT_DELAYS[Math.min(state.attempt, RECONNECT_DELAYS.length - 1)];
  state.attempt++;
  if (state.timer !== undefined) clearTimeout(state.timer);
  state.timer = setTimeout(() => { void attemptPlayerReconnect(state); }, delay);
  void reason;
}

async function attemptPlayerReconnect(state: PlayerState): Promise<void> {
  if (player !== state || state.terminal) return;
  let socket: RelaySocket | null = null;
  let closeCode: number | undefined;
  let offClose: (() => void) | undefined;
  try {
    socket = await connectRelay(relayUrl());
    offClose = socket.onClose((_reason, code) => { closeCode = code; });
    const re = await socket.request('room.reconnect', { roomId: state.roomId, token: state.playerToken });
    offClose?.();
    if (player !== state || state.terminal) { socket.close(); return; }
    if (!isRoomReconnectedPayload(re.payload)) throw new Error('服务器没有回绑定');
    const payload = re.payload;
    state.socket = socket;
    state.role = payload.role;
    state.seatId = payload.seatId ?? null;
    state.binding = payload.binding;
    state.hostOnline = payload.hostOnline;
    state.status = 'online';
    state.attempt = 0;
    attachPlayerSocket(state);
    saveSession(playerSession(state));
    notifyPlayerLink();
    // 重新握手：主持端据此重推世界；观众把原来跟随的角色再报一次。
    send({ type: 'hello', binding: state.binding });
    if (state.role === 'spectator' && state.viewPcId) send({ type: 'spectate', pcId: state.viewPcId });
  } catch (e) {
    offClose?.();
    socket?.close();
    if (player !== state || state.terminal) return;
    if (closeCode === 4001) { terminalPlayer(state, '已在另一个窗口打开', false); return; }
    if (e instanceof RelayError && e.code === 'reconnect-failed') {
      removeSession(playerSession(state));
      terminalPlayer(state, '会话已失效，请重新选择角色', false);
      return;
    }
    schedulePlayerReconnect(state, e instanceof Error ? e.message : '重连失败');
  }
}

function terminalPlayer(state: PlayerState, reason: string, clearCredentials: boolean): void {
  if (player !== state || state.terminal) return;
  state.terminal = true;
  player = null;
  if (state.timer !== undefined) clearTimeout(state.timer);
  state.offRaw?.();
  if (clearCredentials) removeSession(playerSession(state));
  useLocalTransport();
  notifyPlayerLink();
  notifySeats();
  for (const fn of [...playerClosedHandlers]) fn(reason);
}

const playerSession = (s: PlayerState): OnlineSession => ({
  roomCode: s.roomCode, roomId: s.roomId, playerToken: s.playerToken, binding: s.binding,
  role: s.role, seatId: s.seatId, ...(s.viewPcId ? { viewPcId: s.viewPcId } : {}),
});

function adoptPlayer(socket: RelaySocket, roomCode: string, payload: {
  roomId: string; binding: string; role: RoomRole; seatId?: string; hostOnline: boolean;
}, playerToken: string): PlayerState {
  const state: PlayerState = {
    socket, transport: null as unknown as PlayerState['transport'],
    roomId: payload.roomId, roomCode: normalizeCode(roomCode), playerToken,
    binding: payload.binding, role: payload.role, seatId: payload.seatId ?? null,
    hostOnline: payload.hostOnline, status: 'online', attempt: 0, terminal: false,
  };
  player = state;
  attachPlayerSocket(state);
  saveSession(playerSession(state));
  rememberRoomInUrl(roomCode, payload.role);
  setLiveMoveEnabled(true);
  notifyPlayerLink();
  return state;
}

/** 玩家用房间码认领一个席位。 */
export async function joinOnlinePlayer(code: string, seatId: string, url = relayUrl()): Promise<OnlineSession> {
  const socket = await connectRelay(url);
  try {
    const joined = await socket.request('room.join', {
      code: normalizeCode(code), payload: { seatId },
    });
    if (!isRoomJoinedPayload(joined.payload)) throw new Error('服务器没有回绑定');
    const state = adoptPlayer(socket, code, joined.payload, joined.payload.playerToken);
    return playerSession(state);
  } catch (e) {
    socket.close();
    throw e;
  }
}

/** 观众不占座；直接凭房间码加入。 */
export async function joinOnlineSpectator(code: string, url = relayUrl()): Promise<OnlineSession> {
  const socket = await connectRelay(url);
  try {
    const joined = await socket.request('room.join', {
      code: normalizeCode(code), payload: { spectator: true },
    });
    if (!isRoomJoinedPayload(joined.payload)) throw new Error('服务器没有回绑定');
    const state = adoptPlayer(socket, code, joined.payload, joined.payload.playerToken);
    return playerSession(state);
  } catch (e) {
    socket.close();
    throw e;
  }
}

/** 刷新/断线后凭 playerToken 回到同一个 binding/席位。 */
export async function reconnectSavedOnlinePlayer(saved: SavedSession, url = relayUrl()): Promise<OnlineSession> {
  const socket = await connectRelay(url);
  try {
    const re = await socket.request('room.reconnect', { roomId: saved.roomId, token: saved.playerToken });
    if (!isRoomReconnectedPayload(re.payload)) throw new Error('服务器没有回绑定');
    const state = adoptPlayer(socket, saved.roomCode, re.payload, saved.playerToken);
    state.viewPcId = saved.viewPcId;
    saveSession(playerSession(state));
    return playerSession(state);
  } catch (e) {
    socket.close();
    throw e;
  }
}

/** 刷新后恢复：有内存态就用它，否则用这台设备最近一次保存的会话。 */
export async function reconnectOnlinePlayer(url = relayUrl()): Promise<OnlineSession> {
  const current = player ? { ...playerSession(player), updatedAt: Date.now() } : latestSavedSession();
  if (!current) throw new Error('没有可重连的房间凭据');
  return reconnectSavedOnlinePlayer(current, url);
}

/** Gate 用：按 URL 里的房间码找这台设备保存的会话并恢复。 */
export async function restoreOnlinePlayer(code: string, url = relayUrl(), role?: RoomRole): Promise<OnlineSession | null> {
  if (player && player.roomCode === normalizeCode(code) && (!role || player.role === role)) return playerSession(player);
  const saved = savedSessionForCode(code, role);
  if (!saved) return null;
  try {
    return await reconnectSavedOnlinePlayer(saved, url);
  } catch (e) {
    if (e instanceof RelayError && e.code === 'reconnect-failed') {
      removeSession(saved);
      return null;
    }
    throw e;
  }
}

/** 玩家端入口：房间码 + 已保存凭据就重连；本地窗口 / 无会话返回 false。 */
export async function ensureOnlinePlayer(url = relayUrl()): Promise<boolean> {
  if (player) return true;
  const params = new URLSearchParams(location.search);
  if (params.get('invite')) throw new Error(OLD_LINK_MESSAGE);
  const roomCode = params.get('room');
  if (!roomCode) return false;
  const saved = savedSessionForCode(roomCode);
  if (!saved) return false;
  await reconnectSavedOnlinePlayer(saved, url);
  return true;
}

/** 观众切换跟随目标时顺手记住，刷新后还能回到同一个角色。 */
export function setOnlineSpectatorTarget(pcId: string): void {
  if (!player || player.role !== 'spectator' || !pcId) return;
  player.viewPcId = pcId;
  saveSession(playerSession(player));
}
