// 转发型 WebSocket 服务器：房间码、席位、绑定、reconnect、主持端宽限、relay。
// 不解析 payload 里的 world，不算规则，不落盘。
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { WebSocketServer, WebSocket as WsSocket } from 'ws';
import {
  PROTOCOL_VERSION, clientCanSend, isEnvelope, isRoomSeatsPayload,
  lobbySeats, relayShapeOk,
  type ClientRole, type Envelope, type EnvelopeType, type ErrorPayload, type HostPlayerInfo,
  type SeatMeta,
} from '../src/protocol';
import { RoomService, normalizeRoomCode } from './rooms';

export interface ServerOptions {
  port?: number;
  host?: string;
  /** 玩家页地址（写死的部署地址）。不填就按请求的 Host 自动拼——跨机用它。 */
  playerOrigin?: string;
  /** 玩家页在服务器上的路径，默认 /p/。 */
  publicPath?: string;
  /** 单文件 HTML 的绝对路径：/ 和 publicPath 都发它（同一份文件，靠 ?view=player 分角色）。 */
  appHtmlPath?: string;
  /** 有单独的玩家构建（dist-player）时，从这里发静态文件。 */
  assetsDir?: string;
  allowedOrigins?: string[];
  now?: () => number;
  roomTtlMs?: number;
  /** 主持端断开后保留房间/席位的时间。 */
  hostGraceMs?: number;
  /** 玩家离线多久后自动释放席位。 */
  seatOfflineTtlMs?: number;
  roomCodeLength?: number;
  sweepIntervalMs?: number;
  heartbeatIntervalMs?: number;
  maxMessageBytes?: number;
  maxRooms?: number;
  maxConnections?: number;
  /** 主持端一个连接要扇出给所有玩家/观众；玩家连接仍用 60 条/秒。 */
  hostRateMax?: number;
  allowNoOrigin?: boolean;
  /** 先于静态页面处理某些请求（发布包的 AI 网关用）；返回 true 表示已经接管。 */
  beforeRequest?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean;
}

export interface StartedServer {
  http: HttpServer;
  wss: WebSocketServer;
  rooms: RoomService;
  port: number;
  listening: Promise<void>;
  /** 手动跑一次过期清理；测试和运维用。返回关掉的房间数。 */
  sweep: () => number;
  close: () => Promise<void>;
}

interface Conn {
  ws: WsSocket;
  role?: ClientRole;
  roomId?: string;
  token?: string;
  binding?: string;
  /** 握手时的 Host 头：玩家页地址按它拼，跨机才能给出局域网地址而不是 localhost。 */
  httpHost?: string;
  proto?: string;
  /** 被同 binding 的新连接替换掉：旧连接关掉时不再发 peer.left。 */
  replaced?: boolean;
  createdAt: number;
  windowStart: number;
  windowCount: number;
  alive: boolean;
}

interface RoomConns {
  host?: Conn;
  players: Map<string, Conn>;
}

const RATE_WINDOW_MS = 1000;
/** 普通玩家/观众：每秒 60 条。 */
const RATE_MAX = 60;
/** 主持端是扇出方：10 个玩家/观众时，patch + world + 回执很容易超过 60。 */
const HOST_RATE_MAX = 400;
const DEFAULT_ORIGINS = [
  'http://localhost:5178', 'http://localhost:5179',
  'http://127.0.0.1:5178', 'http://127.0.0.1:5179',
];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const newToken = () => randomBytes(24).toString('base64url');
const newRoomId = () => randomBytes(6).toString('base64url');
const newBinding = () => randomBytes(9).toString('base64url');
const newRoomCode = (length: number): string => {
  let out = '';
  for (let i = 0; i < length; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
};

const envelope = (type: EnvelopeType, requestId: string, extra: Partial<Envelope> = {}): Envelope => ({
  v: PROTOCOL_VERSION, type, requestId, ...extra,
});

const errorPayload = (code: string, message: string): ErrorPayload => ({ code, message });
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** 环境变量写错时退回默认值，别让 NaN 把房间码循环或定时器弄死。 */
const positiveNumber = (value: unknown, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
/** 宽限/过期时间允许配 0（测试里等于立即过期），只拒绝 NaN/负数。 */
const nonNegativeNumber = (value: unknown, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export function createServer(options: ServerOptions = {}): StartedServer {
  const roomConns = new Map<string, RoomConns>();
  // 不填 playerOrigin 就不写死地址：玩家页地址按握手时的 Host 拼，玩家在别的电脑上也能打开。
  const playerOrigin = options.playerOrigin ?? process.env.PLAYER_ORIGIN ?? null;
  const publicPath = options.publicPath ?? '/p/';
  const envOrigins = process.env.ALLOWED_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean) ?? [];
  const allowedOrigins = options.allowedOrigins ?? (envOrigins.length ? envOrigins : DEFAULT_ORIGINS);
  const allowNoOrigin = options.allowNoOrigin ?? (process.env.ALLOW_NO_ORIGIN === '1' || process.env.NODE_ENV !== 'production');
  const maxMessageBytes = positiveNumber(options.maxMessageBytes ?? process.env.MAX_MESSAGE_BYTES, 8 * 1024 * 1024);
  const maxRooms = positiveNumber(options.maxRooms ?? process.env.MAX_ROOMS, 1000);
  const maxConnections = positiveNumber(options.maxConnections ?? process.env.MAX_CONNECTIONS, 2000);
  const hostRateMax = positiveNumber(options.hostRateMax ?? process.env.HOST_RATE_MAX, HOST_RATE_MAX);
  const hostGraceMs = nonNegativeNumber(options.hostGraceMs ?? process.env.HOST_GRACE_MS, 3 * 60 * 1000);
  const seatOfflineTtlMs = nonNegativeNumber(options.seatOfflineTtlMs ?? process.env.SEAT_OFFLINE_TTL_MS, 10 * 60 * 1000);
  const roomTtlMs = nonNegativeNumber(options.roomTtlMs ?? process.env.ROOM_TTL_MS, 12 * 60 * 60 * 1000);
  const roomCodeLength = Math.max(4, Math.min(12, Math.floor(positiveNumber(options.roomCodeLength ?? process.env.ROOM_CODE_LENGTH, 6))));
  const rooms = new RoomService({
    now: options.now,
    ttlMs: roomTtlMs,
    hostGraceMs,
    seatOfflineTtlMs,
  });
  const sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;

  // 页面在启动时读进内存：单文件 HTML 就是全部前端，没有构建期依赖。
  const appHtml = options.appHtmlPath && existsSync(options.appHtmlPath)
    ? readFileSync(options.appHtmlPath)
    : null;
  const assetsDir = options.assetsDir ? resolve(options.assetsDir) : null;
  const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
  };
  const sendFile = (res: import('node:http').ServerResponse, file: string) => {
    try {
      const body = readFileSync(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  };
  const sendHtml = (res: import('node:http').ServerResponse) => {
    if (!appHtml) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(appHtml);
  };

  const http = createHttpServer((req, res) => {
    if (options.beforeRequest?.(req, res)) return;
    const url = new URL(req.url ?? '/', 'http://placeholder');
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { res.writeHead(400); res.end(); return; }
    if (path === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('ok');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    // 主持人页和玩家页是同一份文件：玩家页靠 ?view=player 分角色。
    if (path === '/' || path === publicPath || path === publicPath.replace(/\/$/, '')) { sendHtml(res); return; }
    if (assetsDir) {
      const rel = path.replace(/^\/+/, '');
      const file = resolve(assetsDir, rel || 'index.html');
      if ((file === assetsDir || file.startsWith(assetsDir + sep)) && existsSync(file) && statSync(file).isFile()) {
        sendFile(res, file);
        return;
      }
      // 玩家构建的深链接（单页应用）回落到它的 index.html。
      if (!rel.includes('.')) { const index = resolve(assetsDir, 'index.html'); if (existsSync(index)) { sendFile(res, index); return; } }
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({
    server: http,
    maxPayload: maxMessageBytes,
    // world 投影里有大量重复的空串/0；10 个玩家时完整 world 每秒要发好几份。
    // 只压大消息，patch 这种小包仍然原样发，避免为几十字节付压缩开销。
    perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 3 } },
    verifyClient: (info, done) => {
      const origin = info.origin;
      if (!origin) return done(allowNoOrigin);
      const host = info.req.headers.host;
      try { if (host && new URL(origin).host === host) return done(true); } catch { /* 不合法就当配置检查 */ }
      done(allowedOrigins.includes(origin));
    },
  });

  const conns = new Set<Conn>();

  const send = (conn: Conn, msg: Envelope) => {
    try { conn.ws.send(JSON.stringify(msg)); } catch { /* closed */ }
  };

  const sendError = (conn: Conn, requestId: string, code: string, message: string) => {
    send(conn, envelope('error', requestId, { roomId: conn.roomId, payload: errorPayload(code, message) }));
  };

  const roomMap = (id: string): RoomConns => {
    let entry = roomConns.get(id);
    if (!entry) { entry = { players: new Map() }; roomConns.set(id, entry); }
    return entry;
  };

  const notifyHost = (roomId: string, msg: Envelope) => {
    const host = roomConns.get(roomId)?.host;
    if (host) send(host, msg);
  };

  const notifyPlayers = (roomId: string, msg: Envelope) => {
    const entry = roomConns.get(roomId);
    if (!entry) return;
    for (const player of entry.players.values()) send(player, msg);
  };

  const bindRoom = (conn: Conn, id: string) => {
    const entry = roomMap(id);
    if (conn.role === 'host') entry.host = conn;
    else if (conn.role === 'player' && conn.binding) entry.players.set(conn.binding, conn);
  };

  const unbindRoom = (conn: Conn) => {
    if (!conn.roomId) return;
    const entry = roomConns.get(conn.roomId);
    if (!entry) return;
    if (entry.host === conn) delete entry.host;
    // 重连过的玩家可能已经被新连接替换：旧连接关掉时不能把新连接从房间表里删掉。
    if (conn.binding && entry.players.get(conn.binding) === conn) entry.players.delete(conn.binding);
  };

  const dropPlayerConn = (conn: Conn | undefined, seatId: string, reason: string, requestId: string) => {
    if (!conn) return;
    send(conn, envelope('room.seat.released', requestId, {
      roomId: conn.roomId, payload: { seatId, reason },
    }));
    conn.replaced = true; // 关掉时不再发 peer.left
    unbindRoom(conn); // 先按 binding 从房间连接表里摘掉，再清凭据
    conn.binding = undefined;
    conn.token = undefined;
    try { conn.ws.close(4002, reason); } catch { /* closed */ }
  };

  const dropAll = (roomId: string, reason: string, requestId: string) => {
    const entry = roomConns.get(roomId);
    for (const player of entry?.players.values() ?? []) {
      send(player, envelope('room.closed', requestId, { roomId, payload: { reason } }));
      player.replaced = true;
      try { player.ws.close(4003, reason); } catch { /* closed */ }
    }
    if (entry?.host) {
      send(entry.host, envelope('room.closed', requestId, { roomId, payload: { reason } }));
      entry.host.replaced = true;
      try { entry.host.ws.close(4003, reason); } catch { /* closed */ }
    }
    roomConns.delete(roomId);
  };

  const joinUrlFor = (conn: Conn, code: string): string => {
    const base = playerOrigin
      ? playerOrigin.replace(/\/$/, '')
      : (conn.httpHost ? `${conn.proto ?? 'http'}://${conn.httpHost}` : 'http://localhost:8787');
    const path = playerOrigin ? '' : publicPath;
    return `${base}${path}?view=player&room=${encodeURIComponent(code)}`;
  };

  const handle = (conn: Conn, raw: unknown) => {
    if (!isEnvelope(raw)) {
      sendError(conn, '0', 'bad-envelope', '信封不合法或版本过旧');
      return;
    }
    const msg = raw;
    const requestId = msg.requestId;
    if (msg.from !== undefined) return sendError(conn, requestId, 'bad-envelope', '客户端不能带 from');

    const now = Date.now();
    if (now - conn.windowStart > RATE_WINDOW_MS) { conn.windowStart = now; conn.windowCount = 0; }
    // 主持端不是普通客户端：它每发一条世界/补丁都要按在线人数扇出，
    // 用玩家的 60 条/秒会把移动同步直接掐掉。玩家连接仍按 RATE_MAX 限。
    const rateMax = conn.role === 'host' ? hostRateMax : RATE_MAX;
    if (++conn.windowCount > rateMax) {
      sendError(conn, requestId, 'rate-limit', '发得太快');
      return;
    }

    if (conn.replaced) return sendError(conn, requestId, 'replaced', '这条连接已被重连替换');

    // 角色未定时只允许建房/查房/加入/重连/主持恢复。
    if (!conn.role) {
      if (msg.type === 'room.create') {
        if (msg.roomId) return sendError(conn, requestId, 'bad-request', '建房不带 roomId');
        if (rooms.size() >= maxRooms) return sendError(conn, requestId, 'room-limit', '服务器房间满了');
        if (!isRoomSeatsPayload(msg.payload)) return sendError(conn, requestId, 'bad-request', '建房要带席位名单');
        const seats = msg.payload.seats as SeatMeta[];
        let id = newRoomId();
        let hostToken = newToken();
        let code = newRoomCode(roomCodeLength);
        let tries = 0;
        while (rooms.hasCode(code) && tries++ < 100) code = newRoomCode(roomCodeLength);
        while (!rooms.create(id, code, hostToken, seats)) {
          id = newRoomId(); hostToken = newToken(); code = newRoomCode(roomCodeLength);
        }
        conn.role = 'host'; conn.roomId = id; conn.token = hostToken;
        bindRoom(conn, id);
        const state = rooms.peek(id)!;
        send(conn, envelope('room.created', requestId, {
          roomId: id,
          payload: { roomId: id, code: state.code, hostToken, joinUrl: joinUrlFor(conn, state.code) },
        }));
        return;
      }

      if (msg.type === 'room.lookup') {
        const code = normalizeRoomCode(msg.code);
        if (!code) return sendError(conn, requestId, 'bad-request', '要房间码');
        const state = rooms.peekByCode(code);
        if (!state) return sendError(conn, requestId, 'unknown-room', '房间不存在或已关闭');
        send(conn, envelope('room.lobby', requestId, {
          roomId: state.roomId,
          payload: { roomId: state.roomId, code: state.code, seats: lobbySeats(state) },
        }));
        return;
      }

      if (msg.type === 'room.join') {
        const code = normalizeRoomCode(msg.code);
        if (!code) return sendError(conn, requestId, 'bad-request', '要房间码');
        const state = rooms.peekByCode(code);
        if (!state) return sendError(conn, requestId, 'unknown-room', '房间不存在或已关闭');
        const p = isRecord(msg.payload) ? msg.payload : {};
        const spectator = p.spectator === true;
        const seatId = typeof p.seatId === 'string' && p.seatId ? p.seatId : null;
        if (!spectator && !seatId) return sendError(conn, requestId, 'bad-request', '要选择角色或选择观众');
        const binding = newBinding();
        const playerToken = newToken();
        const result = rooms.join(state.roomId, seatId, spectator, binding, playerToken);
        if (!result.ok) {
          const map: Record<string, [string, string]> = {
            closed: ['room-closed', '房间已关闭'],
            'seat-unknown': ['seat-unknown', '这个角色已经不在名单里'],
            'seat-taken': ['seat-taken', '这个角色刚被其他人选了'],
            invalid: ['bad-request', '加入参数不合法'],
            'token-collision': ['join-failed', '加入失败'],
          };
          const [ec, em] = map[result.reason] ?? ['join-failed', '加入失败'];
          return sendError(conn, requestId, ec, em);
        }
        conn.role = 'player'; conn.roomId = state.roomId; conn.token = playerToken; conn.binding = binding;
        bindRoom(conn, state.roomId);
        send(conn, envelope('room.joined', requestId, {
          roomId: state.roomId,
          payload: {
            roomId: state.roomId, binding, playerToken,
            role: result.role,
            ...(result.seatId ? { seatId: result.seatId } : {}),
            hostOnline: state.hostOnline,
          },
        }));
        notifyHost(state.roomId, envelope('peer.joined', requestId, {
          roomId: state.roomId,
          payload: { binding, role: result.role, ...(result.seatId ? { seatId: result.seatId } : {}) },
        }));
        return;
      }

      if (msg.type === 'room.reconnect') {
        if (!msg.roomId || !msg.token) return sendError(conn, requestId, 'bad-request', '重连要 roomId + playerToken');
        const result = rooms.reconnect(msg.roomId, msg.token);
        if (!result) return sendError(conn, requestId, 'reconnect-failed', '会话已失效，请重新选择角色');
        const old = roomConns.get(msg.roomId)?.players.get(result.binding);
        if (old && old !== conn) {
          old.replaced = true;
          roomConns.get(msg.roomId)?.players.delete(result.binding);
          try { old.ws.close(4001, 'reconnected'); } catch { /* closed */ }
        }
        conn.role = 'player'; conn.roomId = msg.roomId; conn.token = msg.token; conn.binding = result.binding;
        bindRoom(conn, msg.roomId);
        send(conn, envelope('room.reconnected', requestId, {
          roomId: msg.roomId,
          payload: {
            roomId: msg.roomId, binding: result.binding,
            role: result.role,
            ...(result.seatId ? { seatId: result.seatId } : {}),
            hostOnline: result.room.hostOnline,
          },
        }));
        notifyHost(msg.roomId, envelope('peer.joined', requestId, {
          roomId: msg.roomId,
          payload: { binding: result.binding, role: result.role, ...(result.seatId ? { seatId: result.seatId } : {}) },
        }));
        return;
      }

      if (msg.type === 'room.host.reconnect') {
        if (!msg.roomId || !msg.token) return sendError(conn, requestId, 'bad-request', '主持恢复要 roomId + hostToken');
        const state = rooms.hostReconnected(msg.roomId, msg.token);
        if (!state) {
          // 房间已经因宽限超时被删掉：还在房里的玩家不能干等，明确通知并断开。
          if (!rooms.peek(msg.roomId)) dropAll(msg.roomId, 'host-timeout', requestId);
          return sendError(conn, requestId, 'reconnect-failed', '房间已关闭或主持凭据失效');
        }
        const entry = roomMap(msg.roomId);
        const old = entry.host;
        if (old && old !== conn) {
          old.replaced = true;
          entry.host = conn;
          try { old.ws.close(4001, 'host-reconnected'); } catch { /* closed */ }
        }
        conn.role = 'host'; conn.roomId = msg.roomId; conn.token = msg.token;
        bindRoom(conn, msg.roomId);
        const players: HostPlayerInfo[] = Object.values(state.players).map((p) => ({
          binding: p.binding, role: p.role, ...(p.seatId ? { seatId: p.seatId } : {}), online: p.online,
        }));
        send(conn, envelope('room.host.reconnected', requestId, {
          roomId: msg.roomId,
          payload: { roomId: msg.roomId, code: state.code, seats: lobbySeats(state), players },
        }));
        notifyPlayers(msg.roomId, envelope('room.host.status', `host-online-${msg.roomId}`, {
          roomId: msg.roomId,
          payload: { online: true },
        }));
        return;
      }

      return sendError(conn, requestId, 'bad-role', '先建房、加入或恢复房间');
    }

    if (!clientCanSend(conn.role, msg.type)) return sendError(conn, requestId, 'not-allowed', '这个角色不能发这条消息');

    if (msg.type === 'room.seats') {
      if (conn.role !== 'host' || msg.roomId !== conn.roomId || msg.token !== conn.token) {
        return sendError(conn, requestId, 'not-allowed', '名单只能由本房间主持发布');
      }
      if (!isRoomSeatsPayload(msg.payload)) return sendError(conn, requestId, 'bad-request', '名单格式不对');
      const result = rooms.issueSeats(conn.roomId!, conn.token!, msg.payload.seats);
      if (!result.ok || !result.room) return sendError(conn, requestId, 'seats-failed', result.reason ?? '名单更新失败');
      const released = result.released ?? [];
      const entry = roomConns.get(conn.roomId!);
      for (const rel of released) {
        dropPlayerConn(entry?.players.get(rel.binding), rel.seatId, 'roster-removed', requestId);
      }
      send(conn, envelope('room.seats.applied', requestId, {
        roomId: conn.roomId,
        payload: { seats: lobbySeats(result.room), released: released.map((r) => r.seatId) },
      }));
      return;
    }

    if (msg.type === 'room.seat.release') {
      if (conn.role !== 'host' || msg.roomId !== conn.roomId || msg.token !== conn.token) {
        return sendError(conn, requestId, 'not-allowed', '释放席位只能由本房间主持做');
      }
      const p = isRecord(msg.payload) ? msg.payload : {};
      const seatId = typeof p.seatId === 'string' ? p.seatId : '';
      if (!seatId) return sendError(conn, requestId, 'bad-request', '要 seatId');
      const result = rooms.releaseSeat(conn.roomId!, conn.token!, seatId);
      if (!result) return sendError(conn, requestId, 'release-failed', '这个席位没有占用或房间不匹配');
      const entry = roomConns.get(conn.roomId!);
      dropPlayerConn(entry?.players.get(result.binding), seatId, 'released', requestId);
      notifyHost(conn.roomId!, envelope('room.seat.released', requestId, {
        roomId: conn.roomId, payload: { seatId, reason: 'released' },
      }));
      return;
    }

    if (msg.type === 'room.kick') {
      if (conn.role !== 'host' || msg.roomId !== conn.roomId || msg.token !== conn.token) {
        return sendError(conn, requestId, 'not-allowed', '踢人只能由本房间主持做');
      }
      const p = isRecord(msg.payload) ? msg.payload : {};
      const binding = typeof p.binding === 'string' ? p.binding : '';
      if (!binding) return sendError(conn, requestId, 'bad-request', '要 binding');
      const result = rooms.kick(conn.roomId!, conn.token!, binding);
      if (!result) return sendError(conn, requestId, 'kick-failed', '这个连接已经不在房间里');
      const entry = roomConns.get(conn.roomId!);
      const target = entry?.players.get(binding);
      if (target) {
        send(target, envelope('room.kicked', requestId, {
          roomId: conn.roomId, payload: { binding, reason: 'kicked' },
        }));
        target.replaced = true;
        target.binding = undefined;
        entry?.players.delete(binding);
        try { target.ws.close(4002, 'kicked'); } catch { /* closed */ }
      }
      send(conn, envelope('peer.left', requestId, {
        roomId: conn.roomId, payload: { binding },
      }));
      if (result.seatId) {
        notifyHost(conn.roomId!, envelope('room.seat.released', requestId, {
          roomId: conn.roomId, payload: { seatId: result.seatId, reason: 'kicked' },
        }));
      }
      return;
    }

    if (msg.type === 'room.relay') {
      if (msg.roomId !== conn.roomId || msg.token !== conn.token) {
        return sendError(conn, requestId, 'not-allowed', '房间或凭据不匹配');
      }
      if (!relayShapeOk(conn.role, msg)) return sendError(conn, requestId, 'bad-relay', 'relay 形状不对');
      const result = rooms.relay(conn.roomId!, conn.role, conn.token!, msg.to);
      if (!result) return sendError(conn, requestId, 'relay-failed', '目标不在线');
      const entry = roomConns.get(conn.roomId!);
      if (result.route.from === 'host') {
        if (!msg.to) return sendError(conn, requestId, 'relay-failed', '目标不在线');
        const target = entry?.players.get(msg.to);
        if (!target) return sendError(conn, requestId, 'relay-failed', '目标不在线');
        send(target, envelope('room.relay', requestId, { roomId: conn.roomId, from: 'host', payload: msg.payload }));
        return;
      }
      const host = entry?.host;
      if (!host) return sendError(conn, requestId, 'relay-failed', '主持不在线');
      send(host, envelope('room.relay', requestId, { roomId: conn.roomId, from: conn.binding, payload: msg.payload }));
      return;
    }

    if (msg.type === 'room.close') {
      if (conn.role !== 'host' || msg.roomId !== conn.roomId || msg.token !== conn.token) {
        return sendError(conn, requestId, 'not-allowed', '只有本房间主持能关房');
      }
      const state = rooms.close(conn.roomId!, conn.token!);
      if (!state) return sendError(conn, requestId, 'close-failed', '关房失败');
      send(conn, envelope('room.closed', requestId, { roomId: conn.roomId, payload: { reason: 'host-closed' } }));
      dropAll(conn.roomId!, 'host-closed', requestId);
      return;
    }

    sendError(conn, requestId, 'bad-request', '未知消息');
  };

  wss.on('connection', (ws, req) => {
    if (conns.size >= maxConnections) { try { ws.close(1013, 'server busy'); } catch { /* closed */ } return; }
    const conn: Conn = {
      ws, createdAt: Date.now(), windowStart: Date.now(), windowCount: 0,
      httpHost: req.headers.host,
      proto: (req.headers['x-forwarded-proto'] as string | undefined) ?? ((req.socket as unknown as { encrypted?: boolean }).encrypted ? 'https' : 'http'),
      alive: true,
    };
    conns.add(conn);
    ws.on('pong', () => { conn.alive = true; });
    ws.on('message', (data) => {
      try { handle(conn, JSON.parse(data.toString())); } catch { sendError(conn, '0', 'bad-json', '不是 JSON'); }
    });
    ws.on('close', () => {
      conns.delete(conn);
      const entry = conn.roomId ? roomConns.get(conn.roomId) : undefined;
      const stillBound = !!(conn.role === 'player' && conn.binding && !conn.replaced && entry?.players.get(conn.binding) === conn);
      const wasHost = !!(conn.roomId && conn.role === 'host' && !conn.replaced && entry?.host === conn);
      unbindRoom(conn);
      if (conn.roomId && conn.role === 'player' && conn.binding && stillBound) {
        const state = rooms.playerDisconnected(conn.roomId, conn.binding);
        if (state) notifyHost(conn.roomId, envelope('peer.left', `left-${conn.binding}`, {
          roomId: conn.roomId, payload: { binding: conn.binding },
        }));
      }
      if (conn.roomId && conn.role === 'host' && wasHost) {
        const state = rooms.hostDisconnected(conn.roomId);
        if (state) {
          notifyPlayers(conn.roomId, envelope('room.host.status', 'host-offline', {
            roomId: conn.roomId,
            payload: { online: false, graceEndsAt: Date.now() + hostGraceMs },
          }));
        }
      }
    });
    ws.on('error', () => { /* close will follow */ });
  });

  const port = options.port ?? Number(process.env.PORT ?? 8787);
  const host = options.host ?? '0.0.0.0';
  const listening = new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, host, () => resolve());
  });

  const sweepRooms = (): number => {
    const result = rooms.sweep();
    for (const gone of result.closed) {
      dropAll(gone.roomId, gone.reason, `sweep-${gone.roomId}`);
    }
    for (const rel of result.released) {
      const entry = roomConns.get(rel.roomId);
      notifyHost(rel.roomId, envelope('room.seat.released', `offline-${rel.binding}`, {
        roomId: rel.roomId, payload: { seatId: rel.seatId, reason: 'offline-timeout' },
      }));
      const target = entry?.players.get(rel.binding);
      if (target) dropPlayerConn(target, rel.seatId, 'offline-timeout', `offline-${rel.binding}`);
    }
    return result.closed.length;
  };

  const sweeper = setInterval(sweepRooms, sweepIntervalMs);
  if (typeof sweeper.unref === 'function') sweeper.unref();

  const heartbeat = setInterval(() => {
    for (const conn of conns) {
      if (!conn.alive) { try { conn.ws.terminate(); } catch { /* closed */ } continue; }
      conn.alive = false;
      try { conn.ws.ping(); } catch { /* closed */ }
    }
  }, heartbeatIntervalMs);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  const started: StartedServer = {
    http, wss, rooms, port, listening,
    sweep: sweepRooms,
    close: async () => {
      clearInterval(sweeper);
      clearInterval(heartbeat);
      for (const conn of conns) { try { conn.ws.close(); } catch { /* closed */ } }
      conns.clear(); roomConns.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
  return started;
}

export async function startServer(options: ServerOptions = {}): Promise<StartedServer> {
  const server = createServer(options);
  await server.listening;
  const address = server.http.address();
  if (address && typeof address === 'object') server.port = address.port;
  return server;
}
