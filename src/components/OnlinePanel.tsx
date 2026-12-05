import { useEffect, useState } from 'react';
import { useWorld } from '../core/store';
import { closeOnlineHostRoom, createOnlineHostRoom, inviteOnlinePlayer, inviteOnlineSpectator, onOnlineHostClosed, onOnlinePeers, onlineHostInfo } from '../runtime/onlineRoom';

/**
 * 线上房间入口：主持端开房、给每个角色发一次性邀请链接。
 * 本地窗口按钮仍然保留；线上时点它会提示改用这里的链接。
 */
export function OnlinePanel() {
  const world = useWorld();
  const [roomId, setRoomId] = useState<string | null>(() => onlineHostInfo()?.roomId ?? null);
  const [link, setLink] = useState<{ pcId: string; name: string; url: string } | null>(null);
  const [watchLink, setWatchLink] = useState<string | null>(null);
  const [watchTarget, setWatchTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [peers, setPeers] = useState(0);

  useEffect(() => onOnlinePeers(setPeers), []);

  // 房间开着的时候刷新，会把所有玩家踢下线。拦住这一下，让人先关房。
  useEffect(() => {
    if (!roomId) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '线上房间还开着，刷新会让玩家掉线。要刷新先把房间关掉。';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [roomId]);

  useEffect(() => onOnlineHostClosed((reason) => {
    setRoomId(null); setLink(null); setWatchLink(null); setErr(`房间已关闭：${reason}`);
  }), []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await fn(); } catch (e) { setErr(e instanceof Error ? e.message : '操作失败'); }
    finally { setBusy(false); }
  };

  const open = () => run(async () => {
    const r = await createOnlineHostRoom();
    setRoomId(r.roomId);
  });
  const invite = (pcId: string, name: string) => run(async () => {
    const url = await inviteOnlinePlayer(pcId);
    setLink({ pcId, name, url });
  });
  const inviteWatch = () => run(async () => {
    const pcId = watchTarget || world.party[0]?.id;
    if (!pcId) { setErr('队伍里还没有角色'); return; }
    const url = await inviteOnlineSpectator(pcId);
    setWatchLink(url);
  });
  const close = () => run(async () => {
    await closeOnlineHostRoom();
    setRoomId(null); setLink(null); setWatchLink(null);
  });
  const copy = async () => {
    if (!link) return;
    try { await navigator.clipboard.writeText(link.url); setErr('已复制'); } catch { setErr('复制失败，请手动选中链接'); }
  };
  const copyWatch = async () => {
    if (!watchLink) return;
    try { await navigator.clipboard.writeText(watchLink); setErr('已复制观众链接'); } catch { setErr('复制失败，请手动选中链接'); }
  };

  return <details className="menu">
    <summary>{roomId ? '线上房间 · 已开' : '线上房间'}</summary>
    <div className="menu-body">
      {!roomId ? <>
        <button disabled={busy} onClick={open}>{busy ? '正在建房…' : '开一个线上房间'}</button>
        <div className="menu-ver">先启动「线上带团」（发布包里双击 <code>启动线上带团</code>，仓库里 <code>npm run online</code>），
          再用这台机器的局域网地址打开本页。本地的「打开玩家窗口」不受影响。</div>
      </> : <>
        <div className="menu-ver">房间号：<b>{roomId}</b>　已连接 <b>{peers}</b> 人</div>
        <div className="menu-ver">给每个角色发一张一次性邀请；玩家打开链接就进这个房间。
          链接里是这台机器的局域网地址——玩家要在同一个网络里（或用你的内网地址）才打得开。
          主持人刷新页面会关掉房间，先关房再刷新。</div>
        {(world.party.length ? world.party : []).map((p) => <button key={p.id} disabled={busy} onClick={() => invite(p.id, p.name)}>
          生成 {p.name} 的邀请链接
        </button>)}
        {!world.party.length && <div className="menu-ver">队伍里还没有角色。</div>}
        <div className="menu-ver">观众链接：只读，跟随某位角色的视野，可以自己缩放和切换跟随对象；也会看到同步播放的媒体。</div>
        <div className="inline">
          <select value={watchTarget} onChange={(e) => setWatchTarget(e.target.value)} disabled={busy || !world.party.length}>
            <option value="">默认跟随第一位角色</option>
            {world.party.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button disabled={busy || !world.party.length} onClick={inviteWatch}>生成观众邀请链接</button>
        </div>
        {link && <div className="online-link">
          <input readOnly value={link.url} />
          <button className="small" onClick={copy}>复制</button>
        </div>}
        {watchLink && <div className="online-link">
          <input readOnly value={watchLink} />
          <button className="small" onClick={copyWatch}>复制</button>
        </div>}
        {err && <div className="menu-ver">{err}</div>}
        <button disabled={busy} onClick={close}>关房，切回本地窗口</button>
      </>}
      {!roomId && err && <div className="menu-ver">{err}</div>}
    </div>
  </details>;
}
