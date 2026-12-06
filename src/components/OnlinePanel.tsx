import { useEffect, useRef, useState } from 'react';
import { useUI, useWorld } from '../core/store';
import { setLiveMoveEnabled, setLivePlayerPaused } from '../runtime/sync';
import {
  closeOnlineHostRoom, createOnlineHostRoom, onOnlineHostClosed, onOnlineHostStatus,
  onOnlinePeers, onOnlineSeats, onlineHostInfo, onlineHostStatus, onlinePeerCount, onlineSeats,
  publishOnlineSeats, releaseOnlineSeat, resumeOnlineHostRoom, type OnlineHostStatus,
} from '../runtime/onlineRoom';

/**
 * 线上房间入口：主持端开房、公布房间码、实时维护角色席位。
 * 玩家凭码在大厅里选角色；观众不占座。
 */
export function OnlinePanel() {
  const world = useWorld();
  const ui = useUI();
  const [info, setInfo] = useState(() => onlineHostInfo());
  const [status, setStatus] = useState<OnlineHostStatus>(() => onlineHostStatus());
  const [seats, setSeats] = useState(() => onlineSeats());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [peers, setPeers] = useState(() => onlinePeerCount());
  const lastPublished = useRef<string | null>(null);

  const roster = world.party.map((p) => ({ id: p.id, label: p.name }));
  const rosterSig = roster.map((s) => `${s.id}\u0001${s.label}`).join('\u0002');

  useEffect(() => onOnlinePeers(setPeers), []);
  useEffect(() => onOnlineSeats(() => setSeats(onlineSeats())), []);
  useEffect(() => onOnlineHostStatus(setStatus), []);
  useEffect(() => onOnlineHostClosed((reason) => {
    setInfo(null); setSeats([]); lastPublished.current = null;
    setErr(`房间已关闭：${reason}`);
  }), []);

  // 刷新后主持端自己回来；服务器保留房间和席位，不用玩家重新加。
  useEffect(() => {
    if (onlineHostInfo()) { setInfo(onlineHostInfo()); setStatus(onlineHostStatus()); setSeats(onlineSeats()); return; }
    let cancelled = false;
    void resumeOnlineHostRoom().then((ok) => {
      if (cancelled || !ok) return;
      setInfo(onlineHostInfo()); setStatus(onlineHostStatus()); setSeats(onlineSeats());
    }).catch((e) => { if (!cancelled) setErr(e instanceof Error ? e.message : '主持端恢复失败'); });
    return () => { cancelled = true; };
  }, []);

  // 队伍/角色名变了就全量发布名单；服务器会释放被删掉的席位。
  useEffect(() => {
    if (!info) { lastPublished.current = null; return; }
    if (rosterSig === lastPublished.current) return;
    lastPublished.current = rosterSig;
    void publishOnlineSeats(roster).catch((e) => {
      lastPublished.current = null;
      setErr(e instanceof Error ? e.message : '名单更新失败');
    });
  }, [info?.roomId, rosterSig, status]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await fn(); } catch (e) { setErr(e instanceof Error ? e.message : '操作失败'); }
    finally { setBusy(false); }
  };

  const open = () => run(async () => {
    const r = await createOnlineHostRoom(roster);
    lastPublished.current = roster.map((s) => `${s.id}\u0001${s.label}`).join('\u0002');
    setInfo({ roomId: r.roomId, code: r.code, joinUrl: r.joinUrl });
    setStatus(onlineHostStatus()); setSeats(onlineSeats());
  });
  const close = () => run(async () => {
    await closeOnlineHostRoom();
    setInfo(null); setSeats([]); lastPublished.current = null;
  });
  const release = (seatId: string) => run(async () => { await releaseOnlineSeat(seatId); });

  const copyText = async (text: string, what: string) => {
    try { await navigator.clipboard.writeText(text); setErr(`已复制${what}`); }
    catch { setErr('复制失败，请手动选中'); }
  };

  const joinUrl = info?.joinUrl || (info ? `${location.origin}${location.pathname}?view=player&room=${encodeURIComponent(info.code)}` : '');
  const watchUrl = info ? (() => {
    try { const u = new URL(joinUrl, location.href); u.searchParams.set('spectate', '1'); return u.toString(); }
    catch { return `${joinUrl}&spectate=1`; }
  })() : '';

  return <details className="menu">
    <summary>{info ? `线上房间 · ${info.code}` : '线上房间'}</summary>
    <div className="menu-body">
      {!info ? <>
        <button disabled={busy} onClick={open}>{busy ? '正在建房…' : '开一个线上房间'}</button>
        <div className="menu-ver">先启动「线上带团」（发布包里双击 <code>启动线上带团</code>，仓库里 <code>npm run online</code>），
          再用这台机器的局域网地址打开本页。本地的「打开玩家窗口」不受影响。</div>
        {status === 'reconnecting' && <div className="menu-ver">主持端正在重连……</div>}
      </> : <>
        <div className="menu-ver">房间码：<b className="room-code">{info.code}</b>　在线 <b>{peers}</b> 人（观众不计席位）</div>
        <div className="online-link">
          <input readOnly value={joinUrl} />
          <button className="small" onClick={() => copyText(joinUrl, '玩家链接')}>复制</button>
          <button className="small" onClick={() => copyText(info.code, '房间码')}>复制码</button>
        </div>
        <div className="menu-ver">把房间码发给玩家；玩家打开链接后选一个角色，或点「成为观众」。
          刷新/断线会自动回到原来的角色；换设备时你可以手动释放席位。</div>
        {status === 'reconnecting' && <div className="menu-ver">网络断了，正在自动重连……房间和席位会保留几分钟。</div>}
        <div className="inline">
          <label>
            <input type="checkbox" checked={ui.liveMove.enabled} onChange={(e) => setLiveMoveEnabled(e.target.checked)} />
            {' '}允许玩家自己移动
          </label>
        </div>
        <div className="menu-ver">自由走动，不限步数；走一格、转身和碰撞由主持人端裁决。
          推箱、跳跃、攀爬、高低差和战斗回合仍由主持人处理。</div>
        {ui.liveMove.enabled && world.party.length > 0 && <>
          <div className="menu-ver">按角色暂停移动：</div>
          <div className="move-pause-list">
            {world.party.map((p) => (
              <label key={p.id}>
                <input type="checkbox" checked={ui.liveMove.paused.includes(p.id)}
                  onChange={(e) => setLivePlayerPaused(p.id, e.target.checked)} />
                {' '}{p.name}
              </label>
            ))}
          </div>
        </>}
        <div className="menu-ver">角色席位（名单随队伍实时更新）：</div>
        {seats.length ? seats.map((s) => {
          return <div key={s.id} className={`room-seat ${s.taken ? (s.online ? 'on' : 'off') : ''}`}>
            <span className="room-seat-name">{s.label}</span>
            <span className="room-seat-state">{s.taken ? (s.online ? '在线' : '离线，等待重连') : '未占用'}</span>
            {s.taken && <button className="small" disabled={busy} onClick={() => release(s.id)}>释放</button>}
          </div>;
        }) : <div className="menu-ver">队伍里还没有角色。</div>}
        <div className="menu-ver">观众链接：只读，跟随某位角色的视野，可以自己切换跟随对象；也会看到同步播放的媒体。</div>
        <div className="online-link">
          <input readOnly value={watchUrl} />
          <button className="small" onClick={() => copyText(watchUrl, '观众链接')}>复制</button>
        </div>
        {err && <div className="menu-ver">{err}</div>}
        <button disabled={busy} onClick={close}>关房，切回本地窗口</button>
      </>}
      {!info && err && <div className="menu-ver">{err}</div>}
    </div>
  </details>;
}
