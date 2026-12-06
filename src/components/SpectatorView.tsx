import { useEffect, useRef, useState } from 'react';
import type { World } from '../core/types';
import { MapCanvas } from './MapCanvas';
import { PlayerMediaOverlay, requestPlayMedia, type PlayerMedia } from './PlayerView';
import { ensureOnlinePlayer, onlinePlayerInfo, onOnlinePlayerClosed, onOnlinePlayerLink, setOnlineSpectatorTarget, type PlayerLink } from '../runtime/onlineRoom';
import { listenAsPlayer, send, type SyncMsg } from '../runtime/sync';
import { applyMediaIndex, mediaChanged, mediaIsRemote } from '../runtime/media';
import { assetKeyOf, createAssetReceiver, isAssetMessage, type AssetReceiver } from '../runtime/assets';
import { applyMoveTokens } from '../runtime/worldPatch';

/**
 * 线上观众端：只读跟随某位角色的视野。
 * 没有移动、说话、判定、密码、技能同意；只有画面、跟随名单和同步媒体。
 */
export function SpectatorView() {
  const [world, setWorld] = useState<World | null>(null);
  const [roster, setRoster] = useState<{ id: string; name: string }[]>([]);
  const [viewing, setViewing] = useState<string | null>(null);
  const [media, setMedia] = useState<PlayerMedia | null>(null);
  const mediaRef = useRef<PlayerMedia | null>(null);
  useEffect(() => { mediaRef.current = media; }, [media]);
  const [armed, setArmed] = useState(false);
  const [online, setOnline] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [link, setLink] = useState<PlayerLink>({ status: 'closed', hostOnline: false });
  const assets = useRef<AssetReceiver | null>(null);

  useEffect(() => onOnlinePlayerClosed((reason) => {
    assets.current?.reset();
    applyMediaIndex(null);
    setWorld(null); setMedia(null); setViewing(null); setRoster([]);
    setJoinError(`房间已关闭：${reason}`);
  }), []);
  useEffect(() => onOnlinePlayerLink(setLink), []);

  useEffect(() => {
    let off: (() => void) | undefined;
    let cancelled = false;
    let onlineNow = false;
    const handle = (m: SyncMsg) => {
      if (isAssetMessage(m)) { assets.current?.handle(m); return; }
      if (m.type === 'world') {
        applyMediaIndex(m.world);
        setWorld(m.world);
        if (m.spectate) {
          setRoster(m.spectate.roster);
          setViewing(m.spectate.viewing);
        } else {
          setViewing(m.world.viewerId ?? null);
        }
        // 线上房间：按存储名向主持端要贴图和物件媒体；远程素材由观众直接从 CDN 拉。
        if (onlineNow && assets.current) void assets.current.request((m.world.media ?? []).filter((mm) => !mediaIsRemote(mm)).map(assetKeyOf));
      } else if (m.type === 'world-patch') {
        setWorld((cur) => applyMoveTokens(cur, m.moves));
      } else if (m.type === 'clear') {
        assets.current?.reset(); applyMediaIndex(null);
        setWorld(null); setMedia(null); setViewing(null); setRoster([]);
      } else if (m.type === 'play') {
        if (mediaRef.current) assets.current?.cancel([mediaRef.current.mediaId]);
        setMedia({ mediaId: m.mediaId, label: m.label, mime: m.mime, blob: m.blob, url: m.url, failed: false, progress: undefined });
        requestPlayMedia(assets.current, onlineNow, m.mediaId, m.blob, m.url);
      } else if (m.type === 'stop') {
        if (mediaRef.current) assets.current?.cancel([mediaRef.current.mediaId]);
        setMedia(null);
      }
    };
    document.title = '奇点之后 · 观众端';
    ensureOnlinePlayer()
      .then((isOnline) => {
        if (cancelled) return;
        onlineNow = isOnline;
        const receiver = createAssetReceiver({
          send,
          onReady: (key) => {
            mediaChanged();
            setMedia((cur) => (cur?.mediaId === key ? { ...cur, failed: false } : cur));
          },
          onFail: (key) => setMedia((cur) => (cur?.mediaId === key ? { ...cur, failed: true } : cur)),
          onProgress: (key, received, total) => setMedia((cur) => (cur?.mediaId === key ? { ...cur, progress: { received, total } } : cur)),
        });
        assets.current = receiver;
        setOnline(isOnline);
        if (!isOnline) { setJoinError('观众端需要先凭房间码进入线上房间。'); return; }
        off = listenAsPlayer(handle, { online: true, binding: onlinePlayerInfo()?.binding });
      })
      .catch((e) => { if (!cancelled) setJoinError(e instanceof Error ? e.message : '线上房间连不上'); });
    return () => { cancelled = true; off?.(); assets.current?.reset(); assets.current = null; applyMediaIndex(null); };
  }, []);

  // 重连/刷新后回到原来跟随的角色；没有记录就默认第一个。
  useEffect(() => {
    if (!online || !roster.length) return;
    const saved = onlinePlayerInfo()?.viewPcId;
    // 本机保存的跟随对象优先：主持刷新后可能先按默认目标推了一份世界。
    // 用户手动切换时 setOnlineSpectatorTarget 已经同步保存，所以这里不会把新选择改回去。
    const target = saved && roster.some((p) => p.id === saved)
      ? saved
      : viewing && roster.some((p) => p.id === viewing) ? viewing : roster[0]?.id;
    if (!target || target === viewing) return;
    setViewing(target);
    setOnlineSpectatorTarget(target);
    send({ type: 'spectate', pcId: target });
  }, [online, roster, viewing]);

  const map = world?.maps.find((m) => m.id === world.playerMapId);
  const followToken = map?.tokens.find((t) => t.pcId === viewing);
  const viewerName = roster.find((p) => p.id === viewing)?.name ?? (viewing ? '未知角色' : '还没选择');
  const options = roster.length
    ? roster
    : viewing ? [{ id: viewing, name: viewerName }] : [];

  return (
    <div className="player spectator">
      {online && link.status === 'reconnecting' && (
        <div className="online-banner">网络断了，正在重连……观众身份还保留着。</div>
      )}
      {online && link.status === 'online' && !link.hostOnline && (
        <div className="online-banner soft">主持端暂时离线，正在等他回来……</div>
      )}
      {map
        ? <MapCanvas world={world!} map={map} mode="player" playerNumbers={false} viewer={undefined} follow={followToken?.id} />
        : <div className="player-wait">
          <div>{joinError ?? (online ? '观众端已连上，等待主持端推送画面……' : '观众端已就绪。请用主持端给的房间码或观众链接打开。')}</div>
        </div>}

      {map && (
        <div className="spectator-bar">
          <span className="spectator-badge">观众</span>
          <label>
            跟随
            <select value={viewing ?? ''} onChange={(e) => {
              setViewing(e.target.value);
              setOnlineSpectatorTarget(e.target.value);
              send({ type: 'spectate', pcId: e.target.value });
            }}>
              {options.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <span className="muted">{map.layer} · {map.name}</span>
        </div>
      )}

      <PlayerMediaOverlay media={media} armed={armed}
        onRetry={() => { if (!media) return; setMedia({ ...media, failed: false, progress: undefined }); void assets.current?.retry([media.mediaId]); }}
        onEnded={() => { if (media && !media.mime.startsWith('image')) setMedia(null); }} />

      {!armed && (
        <div className="arm" onClick={() => setArmed(true)}>
          <div>点一下这里开始观看</div>
          <div className="muted">（浏览器要先点一下才允许自动播放声音）</div>
        </div>
      )}
    </div>
  );
}
