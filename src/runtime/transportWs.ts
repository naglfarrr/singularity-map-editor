// WebSocket 传输：主持端发 room.relay 到某个 binding，玩家端发 room.relay 回主持。
// 服务器只传 payload，业务消息仍然是现有 SyncMsg。
import { isPeerJoinedPayload, isPeerLeftPayload, isRoomClosedPayload, type Envelope, type PeerJoinedPayload } from '../protocol';
import { isSyncMsg, type SyncMsg } from './messages';
import type { RelaySocket } from './wsSocket';
import type { Transport, TransportMessageMeta, TransportRole } from './transport';

export interface WsTransportOptions {
  role: TransportRole;
  socket: RelaySocket;
  roomId: string;
  token: string;
  /** 主持端：peer.joined 时把席位/角色交回 onlineRoom。 */
  onPeerJoined?: (binding: string, info: PeerJoinedPayload) => void;
  /** 主持端：玩家连接断了，标记离线但保留席位。 */
  onPeerLeft?: (binding: string) => void;
  /** 底层 socket 断了（可能可以重连）；不是房间关闭。 */
  onSocketClosed?: (reason: string, code?: number) => void;
  /** 服务器明确关房/踢人；这是终止状态。 */
  onRoomClosed?: (reason: string) => void;
  /** 主持端恢复快照时，服务器不会再发 peer.joined；已有在线绑定要先登记进 peers。 */
  knownPeers?: Iterable<string>;
}

export class WsTransport implements Transport {
  readonly role: TransportRole;
  readonly kind = 'ws' as const;
  readonly hasBroadcast = false;
  private readonly socket: RelaySocket;
  private readonly roomId: string;
  private readonly token: string;
  private readonly peers = new Set<string>();
  private readonly handlers: Array<(msg: SyncMsg, meta: TransportMessageMeta) => void> = [];
  private readonly offEnvelope: () => void;
  private readonly offClose: () => void;
  private readonly onPeerJoined?: (binding: string, info: PeerJoinedPayload) => void;
  private readonly onPeerLeft?: (binding: string) => void;
  private readonly onSocketClosed?: (reason: string, code?: number) => void;
  private readonly onRoomClosed?: (reason: string) => void;
  private closedNotified = false;
  private roomClosed = false;

  constructor(o: WsTransportOptions) {
    this.role = o.role;
    this.socket = o.socket;
    this.roomId = o.roomId;
    this.token = o.token;
    this.onPeerJoined = o.onPeerJoined;
    this.onPeerLeft = o.onPeerLeft;
    this.onSocketClosed = o.onSocketClosed;
    this.onRoomClosed = o.onRoomClosed;
    if (o.knownPeers) for (const binding of o.knownPeers) this.peers.add(binding);
    this.offEnvelope = this.socket.onEnvelope((e) => this.handle(e));
    this.offClose = this.socket.onClose((reason, code) => this.notifyClosed(reason, code));
  }

  openPeer(): boolean { return false; }
  bindPeer(): boolean { return false; }
  bindingFor(): string | null { return null; }
  hasPeer(binding: string): boolean { return this.role === 'host' && this.peers.has(binding); }
  peerClosed(): boolean { return false; }
  dropPeer(binding: string): void { this.peers.delete(binding); }

  sendToPeer(binding: string, msg: SyncMsg): boolean {
    if (this.role !== 'host' || !this.socket.open) return false;
    this.socket.send({ type: 'room.relay', roomId: this.roomId, token: this.token, to: binding, payload: msg });
    return true;
  }

  sendToHost(msg: SyncMsg): boolean {
    if (this.role !== 'player' || !this.socket.open) return false;
    this.socket.send({ type: 'room.relay', roomId: this.roomId, token: this.token, payload: msg });
    return true;
  }

  broadcast(): void { /* 线上没有同源广播；心跳走 sendToPeer */ }

  onMessage(fn: (msg: SyncMsg, meta: TransportMessageMeta) => void): () => void {
    this.handlers.push(fn);
    return () => {
      const i = this.handlers.indexOf(fn);
      if (i >= 0) this.handlers.splice(i, 1);
    };
  }

  close(): void {
    this.closedNotified = true;
    this.offEnvelope();
    this.offClose();
    this.handlers.length = 0;
    this.peers.clear();
    this.socket.close();
  }

  private notifyClosed(reason: string, code?: number): void {
    if (this.closedNotified) return;
    this.closedNotified = true;
    if (this.roomClosed) {
      this.onRoomClosed?.(reason);
    } else {
      this.onSocketClosed?.(reason, code);
    }
  }

  private handle(e: Envelope): void {
    if (e.type === 'peer.joined' && isPeerJoinedPayload(e.payload)) {
      if (this.role !== 'host') return;
      this.peers.add(e.payload.binding);
      this.onPeerJoined?.(e.payload.binding, e.payload);
      return;
    }
    if (e.type === 'peer.left' && isPeerLeftPayload(e.payload)) {
      if (this.role !== 'host') return;
      this.peers.delete(e.payload.binding);
      this.onPeerLeft?.(e.payload.binding);
      return;
    }
    if (e.type === 'room.closed') {
      if (this.roomClosed) return;
      this.roomClosed = true;
      this.closedNotified = true; // 只通知一次；socket close 的回调不再重复报
      const reason = isRoomClosedPayload(e.payload) ? e.payload.reason ?? 'closed' : 'closed';
      this.onRoomClosed?.(reason);
      try { this.socket.close(); } catch { /* closed */ }
      return;
    }
    if (e.type !== 'room.relay' || !isSyncMsg(e.payload)) return;
    if (this.role === 'player') {
      if (e.from !== 'host') return;
    } else if (typeof e.from !== 'string' || !e.from || !this.peers.has(e.from)) return;
    const meta: TransportMessageMeta = { from: this.role === 'player' ? 'host' : e.from, source: null };
    for (const fn of [...this.handlers]) fn(e.payload, meta);
  }
}

export function createWsTransport(o: WsTransportOptions): Transport {
  return new WsTransport(o);
}
