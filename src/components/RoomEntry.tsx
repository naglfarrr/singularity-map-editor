import { useEffect, useState } from 'react';
import { PlayerView } from './PlayerView';
import { SpectatorView } from './SpectatorView';
import {
  OLD_LINK_MESSAGE, joinOnlinePlayer, joinOnlineSpectator, latestSavedSession, lookupOnlineRoom, relayUrl,
  restoreOnlinePlayer, type OnlineSession,
} from '../runtime/onlineRoom';
import type { LobbySeat } from '../protocol';

type Phase = 'checking' | 'lobby' | 'player' | 'spectator' | 'error';

/**
 * 玩家/观众入口。
 *
 * - 本地窗口（?view=player&session=&binding=）直接交给 PlayerView，保持旧行为；
 * - 线上：先按房间码恢复这台设备保存的会话，没有就进大厅选角色；
 * - 旧邀请链接（?invite=）明确拒绝，不再悄悄失败。
 */
export function RoomEntry() {
  const params = new URLSearchParams(location.search);
  const localWindow = params.has('binding') && !params.has('room');
  const invited = params.has('invite');
  const spectatorParam = params.get('spectate') === '1';
  const initialCode = (params.get('room') ?? '').trim().toUpperCase();

  const [phase, setPhase] = useState<Phase>(localWindow ? 'player' : 'checking');
  const [code, setCode] = useState(initialCode);
  const [lobbyCode, setLobbyCode] = useState('');
  const [seats, setSeats] = useState<LobbySeat[]>([]);
  const [error, setError] = useState<string | null>(invited ? OLD_LINK_MESSAGE : null);
  const [busy, setBusy] = useState(false);

  const showError = (e: unknown) => {
    setError(e instanceof Error ? e.message : '连不上房间');
    setPhase('error');
  };

  const enterLobby = async (value: string) => {
    const wanted = value.trim().toUpperCase();
    if (!wanted) { setError('请输入房间码'); setPhase('error'); return; }
    setBusy(true); setError(null);
    try {
      const lobby = await lookupOnlineRoom(wanted);
      setCode(lobby.code); setLobbyCode(lobby.code); setSeats(lobby.seats);
      setPhase('lobby');
    } catch (e) { showError(e); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    if (localWindow) return;
    if (invited) { setPhase('error'); return; }
    // 直接打开玩家页、地址里没带房间码时，也优先回到这台设备上次加入的房间。
    const targetCode = initialCode || latestSavedSession()?.roomCode || '';
    if (!targetCode) { setPhase('lobby'); return; }
    let cancelled = false;
    (async () => {
      setBusy(true);
      try {
        setCode(targetCode);
        const restored = await restoreOnlinePlayer(targetCode, relayUrl(), spectatorParam ? 'spectator' : undefined);
        if (cancelled) return;
        if (restored) { setPhase(restored.role === 'spectator' ? 'spectator' : 'player'); return; }
        if (spectatorParam) {
          await joinOnlineSpectator(targetCode);
          if (!cancelled) setPhase('spectator');
          return;
        }
        const lobby = await lookupOnlineRoom(targetCode);
        if (cancelled) return;
        setCode(lobby.code); setLobbyCode(lobby.code); setSeats(lobby.seats);
        setPhase('lobby');
      } catch (e) { if (!cancelled) showError(e); }
      finally { if (!cancelled) setBusy(false); }
    })();
    return () => { cancelled = true; };
  }, []);

  // 大厅停留时轮询席位；有人选了/释放了能马上看到。
  useEffect(() => {
    if (phase !== 'lobby' || !lobbyCode) return;
    const t = window.setInterval(() => {
      void lookupOnlineRoom(lobbyCode).then((lobby) => {
        setSeats(lobby.seats); setCode(lobby.code);
      }).catch(() => { /* 下一次轮询再试 */ });
    }, 2500);
    return () => window.clearInterval(t);
  }, [phase, lobbyCode]);

  const pickSeat = async (seatId: string) => {
    setBusy(true); setError(null);
    try {
      const session: OnlineSession = await joinOnlinePlayer(lobbyCode, seatId);
      setPhase(session.role === 'spectator' ? 'spectator' : 'player');
    } catch (e) {
      // 席位刚被抢：刷新大厅，让玩家选别的；其他错误直接展示。
      await lookupOnlineRoom(lobbyCode).then((lobby) => setSeats(lobby.seats)).catch(() => {});
      showError(e);
      setPhase('lobby');
    } finally { setBusy(false); }
  };

  const watch = async () => {
    setBusy(true); setError(null);
    try {
      await joinOnlineSpectator(lobbyCode);
      setPhase('spectator');
    } catch (e) { showError(e); }
    finally { setBusy(false); }
  };

  if (phase === 'player') return <PlayerView />;
  if (phase === 'spectator') return <SpectatorView />;

  if (phase === 'checking') {
    return <div className="room-entry"><div className="room-card"><div className="room-title">正在进入房间……</div></div></div>;
  }

  return <div className="room-entry">
    <div className="room-card">
      <div className="room-title">加入跑团房间</div>
      <p className="room-hint">向 GM 要一个房间码。选一个角色加入；只是围观就点「成为观众」。</p>
      {error && <div className="room-error">{error}</div>}
      {phase === 'lobby' && lobbyCode ? <>
        <div className="room-code-line">房间码 <b className="room-code">{lobbyCode}</b>
          <button className="small" onClick={() => { setLobbyCode(''); setSeats([]); setPhase('lobby'); }}>换房间</button>
        </div>
        <div className="room-seats">
          {seats.length ? seats.map((s) => <button key={s.id} className={`room-seat ${s.taken ? 'taken' : ''}`}
            disabled={busy || s.taken} onClick={() => void pickSeat(s.id)}>
            <span className="room-seat-name">{s.label}</span>
            <span className="room-seat-state">{s.taken ? (s.online ? '已加入' : '离线，等待重连') : '选择这个角色'}</span>
          </button>) : <div className="room-hint">GM 还没导入角色卡，稍后再刷新看看。</div>}
        </div>
        <button className="room-watch" disabled={busy} onClick={() => void watch()}>成为观众</button>
      </> : <>
        <div className="inline">
          <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="房间码，例如 ABC234" maxLength={12}
            onKeyDown={(e) => { if (e.key === 'Enter') void enterLobby(code); }} />
          <button disabled={busy} onClick={() => void enterLobby(code)}>{busy ? '查询中…' : '进入房间'}</button>
        </div>
      </>}
    </div>
  </div>;
}
