import { useEffect, useRef, useState } from 'react';
import { listenAsPlayer, playerDiceMode, reportJudgmentRoll, send, type SyncMsg } from '../runtime/sync';
import { ensureOnlinePlayer, onlinePlayerInfo, onOnlinePlayerClosed, onOnlinePlayerLink, type PlayerLink } from '../runtime/onlineRoom';
import type { CodeRequest, CombatNotice, DiceRecord, Focus, PendingJudgment, PlayerLedger, PublicSkill, PublicSquadCard, SkillCast, Utterance, World } from '../core/types';
import { TIER_LABEL } from '../core/types';
import { MapCanvas } from './MapCanvas';
import { PlayerLedgerPanel } from './PlayerLedgerPanel';
import { UTTERANCE_MAX } from '../rules/dialogue';
import { MediaView } from './MediaPanel';
import { applyMediaIndex, mediaChanged, mediaIsRemote } from '../runtime/media';
import { assetKeyOf, createAssetReceiver, isAssetMessage, type AssetReceiver } from '../runtime/assets';
import { DiceTray, type DiceTrayRecord } from './DiceTray';
import { hpOf } from '../rules/combat';
import { groupPublicSkills } from '../core/skillTree';
import { damageLanded, damageLost } from '../runtime/trial';
import type { MoveToken } from '../runtime/messages';
import { applyMoveTokens } from '../runtime/worldPatch';
import { uid } from '../core/util';
import { SquadPanel } from './SquadPanel';
import { DicePanel } from './DicePanel';

/** 方向键/WASD → 四向一步。线上自由移动不在这里做斜走。 */
const MOVE_KEYS: Record<string, [number, number]> = {
  arrowup: [0, -1], arrowdown: [0, 1], arrowleft: [-1, 0], arrowright: [1, 0],
  w: [0, -1], a: [-1, 0], s: [0, 1], d: [1, 0],
};
/** 按住时走一格的节奏；慢一点也比把 30Hz 连发全灌给主持人好。 */
const MOVE_INTERVAL_MS = 110;
/** 回执一直没来就放掉在途请求，别让一次丢包卡死后面的按键。 */
const MOVE_REQUEST_TIMEOUT_MS = 1500;

export type PlayerMedia = { mediaId: string; label: string; mime: string; blob?: Blob; url?: string; failed?: boolean; progress?: { received: number; total?: number } };

/** 线上播放拿到的是内容 key，没有 Blob：交给宿主按 key 去要文件。远程素材给 URL，不再向主持端要。 */
export function requestPlayMedia(receiver: AssetReceiver | null, online: boolean, mediaId: string, blob?: Blob, url?: string): void {
  if (online && receiver && !blob && !url) void receiver.retry([mediaId]);
}

/** 玩家端媒体浮层：载入中、失败重试、成功后的视频/音频/图片/PDF。 */
export function PlayerMediaOverlay({ media, armed, onRetry, onEnded }: {
  media: PlayerMedia | null;
  armed: boolean;
  onRetry: () => void;
  onEnded: () => void;
}) {
  if (!media || !armed) return null;
  return (
    <div className={media.mime.startsWith('audio') ? 'player-audio' : 'player-media'}>
      {media.failed ? (
        <div className="player-media-error">
          <span>媒体没传过来。</span>
          <button className="small" onClick={onRetry}>重试</button>
        </div>
      ) : (
        <>
          {media.mime.startsWith('audio') && <span>♪ {media.label}</span>}
          <MediaView key={media.mediaId} mediaId={media.mediaId} blob={media.blob} url={media.url} mime={media.mime} autoPlay onEnded={onEnded} progress={media.progress} />
        </>
      )}
    </div>
  );
}

/** 玩家窗口：主持人共享这个窗口的屏幕给玩家。只显示玩家该看到的东西。 */
export function PlayerView() {
  const [world, setWorld] = useState<World | null>(null);
  const [media, setMedia] = useState<PlayerMedia | null>(null);
  const mediaRef = useRef<PlayerMedia | null>(null);
  useEffect(() => { mediaRef.current = media; }, [media]);
  const [armed, setArmed] = useState(false);
  const [nums, setNums] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [cast, setCast] = useState<SkillCast | null>(null);
  const [you, setYou] = useState<string | null>(null);
  const [skills, setSkills] = useState<PublicSkill[]>([]);
  const [pathway, setPathway] = useState<string | null>(null);
  const [avatar, setAvatar] = useState<string | null>(null);
  const [ledger, setLedger] = useState<PlayerLedger | null>(null);
  const [squad, setSquad] = useState<PublicSquadCard[]>([]);
  const [diceRecords, setDiceRecords] = useState<DiceRecord[]>([]);
  const skillTree = groupPublicSkills(skills);
  /** 技能发动中：玩家只能看，不能动。 */
  const held = focus?.kind === 'skill';
  /** 最新一份移动权限。键盘监听只挂一次，所以用 ref 跟着 world 更新。 */
  const moveFlagsRef = useRef<World['moveFlags']>(null);
  useEffect(() => { moveFlagsRef.current = world?.moveFlags ?? null; }, [world]);
  const heldRef = useRef(held);
  useEffect(() => { heldRef.current = held; }, [held]);
  /** 自己按方向键走格子的结果。没消息就是成了。 */
  const [moveNote, setMoveNote] = useState<{ ok: boolean; msg: string } | null>(null);

  // 方向键输入：固定节奏 + 只留一个在途请求。线上移动是主持人权威，
  // 但玩家的画面可以先用回执里的位置动起来，不用等整份 world。
  const heldKeysRef = useRef(new Map<string, [number, number]>());
  const wantDirRef = useRef<[number, number] | null>(null);
  const pendingMoveRef = useRef<{ id: string; at: number } | null>(null);
  const moveSeqRef = useRef(0);
  const moveTimerRef = useRef<number | undefined>(undefined);
  const lastMoveAtRef = useRef(0);
  const pumpMoveRef = useRef<() => void>(() => {});

  const clearMoveTimer = () => {
    if (moveTimerRef.current === undefined) return;
    window.clearTimeout(moveTimerRef.current);
    moveTimerRef.current = undefined;
  };
  const scheduleMovePump = (delay: number) => {
    clearMoveTimer();
    moveTimerRef.current = window.setTimeout(() => {
      moveTimerRef.current = undefined;
      pumpMoveRef.current();
    }, Math.max(0, delay));
  };
  const applyMoveToken = (token: MoveToken) => {
    setWorld((cur) => applyMoveTokens(cur, [token]));
  };

  const pumpMove = () => {
    const d = wantDirRef.current;
    if (!d) return;
    if (heldRef.current) return;
    const flags = moveFlagsRef.current;
    if (flags && !flags.allowed) {
      wantDirRef.current = null;
      setMoveNote({ ok: false, msg: flags.reason ?? '现在不能移动' });
      return;
    }
    const now = Date.now();
    const pending = pendingMoveRef.current;
    if (pending) {
      if (now - pending.at < MOVE_REQUEST_TIMEOUT_MS) { scheduleMovePump(40); return; }
      pendingMoveRef.current = null;
    }
    const wait = Math.max(0, MOVE_INTERVAL_MS - (now - lastMoveAtRef.current));
    if (wait > 0) { scheduleMovePump(wait); return; }
    const id = `mv${++moveSeqRef.current}`;
    pendingMoveRef.current = { id, at: now };
    lastMoveAtRef.current = now;
    send({ type: 'move', dx: d[0], dy: d[1], id });
    scheduleMovePump(MOVE_INTERVAL_MS);
  };
  pumpMoveRef.current = pumpMove;

  // 技能发动/主持人接管时停掉按住的方向，免得解除后突然接着冲出去。
  useEffect(() => {
    if (!held) return;
    heldKeysRef.current.clear();
    wantDirRef.current = null;
    clearMoveTimer();
  }, [held]);

  /** 轮到自己掷的判定。玩家不能拒掷，所以只给「掷」。 */
  const [pending, setPending] = useState<PendingJudgment | null>(null);
  /** 主持人叫到电子锁前输密码。只带门名，不带作者密码。 */
  const [codeRequest, setCodeRequest] = useState<CodeRequest | null>(null);
  const [codeText, setCodeText] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  /** 主持人推到屏幕上的反馈；口头反馈不经过这里。 */
  const [codeFeedback, setCodeFeedback] = useState<string | null>(null);
  /** 掷过的骰子。优势/劣势要两颗，所以这里是个数组。 */
  const [rolled, setRolled] = useState<{ sides: number; rolls: DiceTrayRecord[]; taken: number } | null>(null);
  /** 底部抽屉：一次只开一个。 */
  const [drawer, setDrawer] = useState<'clues' | 'skills' | 'notes' | 'talk' | 'ledger' | 'squad' | 'dice' | null>(null);
  /** 线上房间：连上了等主持人推地图；连不上就把原因显示出来。 */
  const [online, setOnline] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [link, setLink] = useState<PlayerLink>({ status: 'closed', hostOnline: false });
  /** 线上房间按需收媒体文件；本地窗口同源，不需要走这一层。 */
  const assets = useRef<AssetReceiver | null>(null);
  /** 笔记只存在这个浏览器里，不发给主持人。 */
  const [notes, setNotes] = useState(() => { try { return localStorage.getItem('ts-player-notes') ?? ''; } catch { return ''; } });
  /** 对话抽屉里正在打的那句话，和说给谁。 */
  const [draft, setDraft] = useState('');
  const [sayTo, setSayTo] = useState<string>('');
  const [sayErr, setSayErr] = useState<string | null>(null);
  /** 最近一次跟我有关的攻击：从底部弹一条，几秒后自己收。 */
  const [notice, setNotice] = useState<CombatNotice | null>(null);
  /** 换了一个新的判定：上一笔掷过的骰子必须清掉，否则会把旧骰子当新结果。 */
  useEffect(() => { setRolled(null); }, [pending?.id]);
  useEffect(() => { setCodeText(''); setCodeSent(!!codeRequest?.submitted); }, [codeRequest?.id]);
  useEffect(() => { if (codeRequest?.submitted) setCodeSent(true); }, [codeRequest?.submitted]);
  useEffect(() => {
    if (!codeFeedback) return;
    const t = window.setTimeout(() => setCodeFeedback(null), 12000);
    return () => window.clearTimeout(t);
  }, [codeFeedback]);
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [notice]);
  useEffect(() => {
    if (!moveNote) return;
    const t = window.setTimeout(() => setMoveNote(null), 6000);
    return () => window.clearTimeout(t);
  }, [moveNote]);
  const saveNotes = (v: string) => { setNotes(v); try { localStorage.setItem('ts-player-notes', v); } catch { /* 存不了也不影响看 */ } };

  useEffect(() => onOnlinePlayerClosed((reason) => {
    assets.current?.reset();
    applyMediaIndex(null);
    setWorld(null); setMedia(null); setPending(null); setRolled(null); setLedger(null);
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
        setFocus(m.focus ?? null);
        setCast(m.cast ?? null);
        setYou(m.you ?? null);
        setSkills(m.skills ?? []);
        setSquad(m.squad ?? []);
        setDiceRecords(m.world.diceRecords ?? []);
        setPathway(m.pathway ?? null);
        setAvatar(m.avatar ?? null);
        setLedger(m.ledger ?? null);
        if (m.world.combatNotice) setNotice((cur) => (cur?.id === m.world.combatNotice!.id ? cur : m.world.combatNotice!));
        // 世界推送里也带一份自己的待掷判定：刷新后不丢；
        // 推送里没有判定（或不是这一笔）说明已经结束，顺手收掉骰盘——兜住所有忘了发 judge-cancel 的路径。
        const pending = m.world.pendingJudgment;
        if (pending) setPending((cur) => (cur?.id === pending.id ? cur : pending));
        else { setPending(null); setRolled(null); }
        setCodeRequest(m.world.pendingCode ?? null);
        // 线上房间：本地贴图/物件媒体按存储名向主持人要；远程素材由玩家从 CDN 直接拉。
        if (onlineNow && assets.current) void assets.current.request((m.world.media ?? []).filter((mm) => !mediaIsRemote(mm)).map(assetKeyOf));
      } else if (m.type === 'world-patch') {
        setWorld((cur) => applyMoveTokens(cur, m.moves));
      } else if (m.type === 'judge-request') { setPending(m.judgment); setRolled(null); }
      else if (m.type === 'judge-cancel') { setPending(null); setRolled(null); }
      else if (m.type === 'code-request') { setCodeRequest(m.request); }
      else if (m.type === 'code-result') {
        setCodeRequest((cur) => cur?.id === m.id ? null : cur);
        if (m.text) setCodeFeedback(m.text);
      }
      else if (m.type === 'dice-result') {
        setDiceRecords((cur) => [m.record, ...cur.filter((r) => r.id !== m.record.id)].slice(0, 50));
      }
      else if (m.type === 'clear') { assets.current?.reset(); applyMediaIndex(null); setWorld(null); setMedia(null); setFocus(null); setCast(null); setPending(null); setRolled(null); setCodeRequest(null); setCodeSent(false); setCodeText(''); setCodeFeedback(null); setLedger(null); setSquad([]); setDiceRecords([]); }
      else if (m.type === 'move-result') {
        const waiting = pendingMoveRef.current;
        if (waiting && m.id && m.id !== waiting.id) return; // 过期回执：别拿旧位置盖掉新的
        if (waiting) pendingMoveRef.current = null;
        if (m.token) applyMoveToken(m.token);
        if (!m.ok) {
          // 走不通就停下：别按住键继续每 110ms 刷一次失败。坑/攀爬需要二次确认，也不能自动连发。
          wantDirRef.current = null;
          clearMoveTimer();
          setMoveNote({ ok: false, msg: m.msg });
        } else if (m.kind === 'prompt') {
          wantDirRef.current = null;
          clearMoveTimer();
          setMoveNote({ ok: true, msg: m.msg });
        } else {
          setMoveNote(null);
          if (wantDirRef.current) scheduleMovePump(0);
        }
      }
      else if (m.type === 'play') {
        if (mediaRef.current) assets.current?.cancel([mediaRef.current.mediaId]);
        setMedia({ mediaId: m.mediaId, label: m.label, mime: m.mime, blob: m.blob, url: m.url, failed: false, progress: undefined });
        // 线上没有 blob：按内容 key 向主持端要文件；远程 URL 直接加载；本地窗口直接读同源库。
        requestPlayMedia(assets.current, onlineNow, m.mediaId, m.blob, m.url);
      }
      else if (m.type === 'stop') {
        if (mediaRef.current) assets.current?.cancel([mediaRef.current.mediaId]);
        setMedia(null);
      }
    };
    document.title = '奇点之后 · 玩家端';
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
        off = listenAsPlayer(handle, isOnline ? { online: true, binding: onlinePlayerInfo()?.binding } : {});
      })
      .catch((e) => { if (!cancelled) setJoinError(e instanceof Error ? e.message : '线上房间连不上'); });
    return () => { cancelled = true; off?.(); assets.current?.reset(); assets.current = null; applyMediaIndex(null); };
  }, []);

  // 方向键/WASD 走一格，发给主持人执行。焦点在输入框里就不抢；⌘/Ctrl/Alt 组合键留给浏览器。
  // 不直接把浏览器的 30Hz 连发变成 30 次 move：第一次立即走，按住时按固定节奏走，
  // 且同一时间只留一个在途请求，避免网络慢时积出一长串补走。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      const d = MOVE_KEYS[key];
      if (!d) return;
      e.preventDefault();
      if (e.repeat) return; // 按住由下面的固定节奏接管
      if (heldRef.current) return;
      const flags = moveFlagsRef.current;
      if (flags && !flags.allowed) {
        // 主持人关了移动、暂停了你，或你不在这张图上：本地先给一句，不发无效请求。
        setMoveNote({ ok: false, msg: flags.reason ?? '现在不能移动' });
        return;
      }
      // 同一个键重新按下时挪到 Map 末尾，保证“最后按下的方向”优先。
      heldKeysRef.current.delete(key);
      heldKeysRef.current.set(key, d);
      wantDirRef.current = d;
      scheduleMovePump(0);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if (!MOVE_KEYS[key]) return;
      heldKeysRef.current.delete(key);
      if (heldKeysRef.current.size === 0) {
        wantDirRef.current = null;
        clearMoveTimer();
        return;
      }
      const dirs = [...heldKeysRef.current.values()];
      wantDirRef.current = dirs[dirs.length - 1];
      scheduleMovePump(0);
    };
    const onBlur = () => {
      heldKeysRef.current.clear();
      wantDirRef.current = null;
      clearMoveTimer();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      clearMoveTimer();
    };
  }, []);

  // 一直停在「等待推送」多半是主持人端刷新过：绑定还在，但窗口不再是它打开的那个。
  // 沉默等待最难受，六秒后给一句怎么恢复。
  const [waitedLong, setWaitedLong] = useState(false);
  useEffect(() => {
    if (world?.maps.some((m) => m.id === world.playerMapId)) return;
    const t = window.setTimeout(() => setWaitedLong(true), 6000);
    return () => window.clearTimeout(t);
  }, [world]);

  const map = world?.maps.find((m) => m.id === world.playerMapId);
  const says: Utterance[] = world?.utterances ?? [];
  const me = world?.party[0];
  const judgment = world?.judgments?.slice(-1)[0];
  const judgmentNotice = world?.judgmentNotice;
  const clues = [...(world?.clues ?? [])].sort((a, b) => b.at - a.at); // 公开过的线索单独带来，物件看不见了也还在
  const activeTraumaCount = me?.traumas?.filter((t) => t.status === 'active').length ?? 0;

  const iAmCaster = !!cast && !!you && cast.actorPcId === you;
  return (
    <div className="player">
      {online && link.status === 'reconnecting' && (
        <div className="online-banner">网络断了，正在重连……角色和席位都还保留着。</div>
      )}
      {online && link.status === 'online' && !link.hostOnline && (
        <div className="online-banner soft">主持端暂时离线，正在等他回来……</div>
      )}
      {map ? <MapCanvas world={world!} map={map} mode="player" playerNumbers={nums} viewer={undefined} /> : <div className="player-wait">
        <div>{joinError ? (online ? joinError : `加入线上房间失败：${joinError}`) : online ? '线上房间已连上，等待主持人推送地图……' : window.opener ? '等待主持人推送地图……' : '玩家端已就绪。请在创作者／见证者端选择「打开玩家窗口…」中的角色，建立专属视角。'}</div>
        {waitedLong && !online && <div className="muted">等了很久还没收到。如果主持人刷新过编辑器，请让他重新点「打开玩家窗口…」选你的角色。</div>}
      </div>}
      {map && <div className="player-title">{map.layer} · {map.name}</div>}


      {/* 底部状态条：自己的人、自己的血、自己的 ME。这一条始终在。 */}
      {map && (() => {
        const { hp, max } = hpOf(me ?? {});
        const credits = me?.credits;
        const activeTraumas = me?.traumas?.filter((t) => t.status === 'active').length ?? 0;
        return <div className="player-status">
          {avatar ? <img className="player-status-avatar" src={avatar} alt="" /> : <i className="dot" style={{ background: me?.color ?? '#fff' }} />}
          <span className="player-status-name">{me?.name ?? '你'}{world?.trialFlags && <span className="player-trial-badge" title="试玩占位角色，不是正式角色">试玩占位</span>}</span>
          <span className="player-status-hp" title="HP">
            <span className="bar"><span className="bar-fill" style={{ width: `${max ? Math.max(0, Math.min(100, (hp / max) * 100)) : 0}%` }} /></span>
            <b>{hp} / {max}</b>
          </span>
          {me?.me !== undefined && <span className="player-status-me" title="ME">ME {me.me}{me.meMax !== undefined ? ` / ${me.meMax}` : ''}</span>}
          {me && (credits !== undefined || ledger) && (
            <button
              className={`player-status-ledger ${drawer === 'ledger' ? 'on' : ''}`}
              onClick={() => setDrawer(drawer === 'ledger' ? null : 'ledger')}
              title={`信用点${credits !== undefined ? ` ${credits}` : ''}${activeTraumas > 0 ? ` · 心理创伤 ${activeTraumas}` : ''}`}
              aria-expanded={drawer === 'ledger'}
            >
              <span className="player-status-credit-label">信用点</span>
              <b className={`player-status-credit ${credits !== undefined && credits < 0 ? 'debt' : ''}`}>{credits ?? 0}</b>
              {activeTraumas > 0 && <span className="player-status-trauma">创伤 {activeTraumas}</span>}
            </button>
          )}
          <button
            className={`player-status-squad ${drawer === 'squad' ? 'on' : ''}`}
            onClick={() => setDrawer(drawer === 'squad' ? null : 'squad')}
            title="查看小队与角色详情"
            aria-expanded={drawer === 'squad'}
          >小队</button>
          <span className="spacer" />
          <button className="player-nums" onClick={() => setNums(!nums)}>{nums ? '隐藏编号' : '显示编号'}</button>
        </div>;
      })()}

      {/* 自己的处境：被暂停了、或者还没轮到自己。常驻，不用按键才知道。 */}
      {map && world?.trialFlags?.paused && (
        <div className="player-notice miss">见证者暂停了你的操作</div>
      )}
      {map && world?.trialFlags && !world.trialFlags.isCurrent && !world.trialFlags.paused && (
        <div className="player-notice">还没轮到你</div>
      )}

      {/* 走不过去的提示。几秒后自己收。 */}
      {map && moveNote && (
        <div className={moveNote.ok ? 'player-notice' : 'player-notice miss'} onClick={() => setMoveNote(null)}>{moveNote.msg}</div>
      )}

      {/* 跟我有关的攻击：状态条上方弹一条，几秒后自己收。 */}
      {map && notice && (
        <div className={`player-notice ${notice.kind === 'hit' ? 'hit' : 'miss'} ${notice.downed ? 'downed' : ''}`} onClick={() => setNotice(null)}>
          <b>{notice.role === 'attacker' ? `你打 ${notice.targetName}` : `${notice.attackerName} 打你`}</b>
          {notice.kind === 'miss'
            ? <span>没打中</span>
            : damageLanded(notice)
              ? <span>命中，掉了 {damageLost(notice)} 点血{notice.hpMax ? ` → ${notice.hpAfter} / ${notice.hpMax}` : ''}</span>
              : <span>{notice.note || `命中，但数值没有变化${notice.hpAfter !== null && notice.hpMax ? `（${notice.hpAfter} / ${notice.hpMax}）` : ''}`}</span>}
          {notice.downed === 'dying' && <span className="tag">濒死</span>}
          {notice.downed === 'down' && <span className="tag">昏厥</span>}
        </div>
      )}

      {/* 右上角：图标下带文字，避免新玩家找不到小队/掷骰入口。 */}
      {map && <div className="player-dock">
        <button className={`player-dock-btn ${drawer === 'clues' ? 'on' : ''}`} onClick={() => setDrawer(drawer === 'clues' ? null : 'clues')} title="线索" aria-label="线索">
          <span className="player-dock-icon">✦</span><span className="player-dock-label">线索</span>{clues.length > 0 && <span className="player-dock-badge">{clues.length}</span>}
        </button>
        <button className={`player-dock-btn ${drawer === 'skills' ? 'on' : ''}`} onClick={() => setDrawer(drawer === 'skills' ? null : 'skills')} title="技能" aria-label="技能">
          <span className="player-dock-icon">◇</span><span className="player-dock-label">技能</span>{skills.length > 0 && <span className="player-dock-badge">{skills.length}</span>}
        </button>
        <button className={`player-dock-btn ${drawer === 'squad' ? 'on' : ''}`} onClick={() => setDrawer(drawer === 'squad' ? null : 'squad')} title="小队与角色详情" aria-label="小队与角色详情">
          <span className="player-dock-icon">◉</span><span className="player-dock-label">小队</span>{squad.length > 0 && <span className="player-dock-badge">{squad.length}</span>}
        </button>
        <button className={`player-dock-btn ${drawer === 'dice' ? 'on' : ''}`} onClick={() => setDrawer(drawer === 'dice' ? null : 'dice')} title="掷骰与检定" aria-label="掷骰与检定">
          <span className="player-dock-icon">⚄</span><span className="player-dock-label">掷骰</span>{diceRecords.length > 0 && <span className="player-dock-badge">{diceRecords.length}</span>}
        </button>
        <button className={`player-dock-btn ${drawer === 'ledger' ? 'on' : ''}`} onClick={() => setDrawer(drawer === 'ledger' ? null : 'ledger')} title="我的角色 / 小队账本" aria-label="我的角色 / 小队账本">
          <span className="player-dock-icon">◎</span><span className="player-dock-label">账本</span>{activeTraumaCount > 0 && <span className="player-dock-badge">{activeTraumaCount}</span>}
        </button>
        <button className={`player-dock-btn ${drawer === 'talk' ? 'on' : ''}`} onClick={() => setDrawer(drawer === 'talk' ? null : 'talk')} title="说话" aria-label="说话">
          <span className="player-dock-icon">💬</span><span className="player-dock-label">说话</span>
        </button>
        <button className={`player-dock-btn ${drawer === 'notes' ? 'on' : ''}`} onClick={() => setDrawer(drawer === 'notes' ? null : 'notes')} title="笔记" aria-label="笔记">
          <span className="player-dock-icon">✎</span><span className="player-dock-label">笔记</span>
        </button>
      </div>}
      {/* 抽屉：从底部升起，一次只开一个。不点就一直不占地方。 */}
      {drawer && (
        <aside className={`player-drawer ${drawer}`}>
          <div className="player-drawer-head">
            <b>{drawer === 'clues' ? '线索' : drawer === 'skills' ? '我的技能' : drawer === 'talk' ? '说话' : drawer === 'ledger' ? '我的角色' : drawer === 'squad' ? '小队与角色详情' : drawer === 'dice' ? '掷骰与检定' : '我的笔记'}</b>
            {drawer === 'skills' && (
              <span className="muted player-skill-me">当前途径：{pathway ?? '—'} · ME {me?.me ?? '—'}{me?.meMax !== undefined ? ` / ${me.meMax}` : ''}</span>
            )}
            <span className="spacer" />
            <button className="small" onClick={() => setDrawer(null)}>收起</button>
          </div>
          <div className="player-drawer-body">
            {drawer === 'clues' && (clues.length === 0
              ? <div className="muted">还没有线索。看到、检查到的东西会记在这里。</div>
              : clues.map((c) => (
                <div key={c.id} className="clue">
                  <b>{c.object}·{c.label}</b> <span className="muted">{c.kind === 'auto' ? '看到' : `${c.check}${TIER_LABEL[c.tier]}`}</span>
                  <div>{c.text}</div>
                </div>
              )))}
            {drawer === 'skills' && (skills.length === 0
              ? <div className="muted">还没有解锁技能。</div>
              : skillTree.map((path) => (
                <div key={path.pathway} className="player-skill-pathway">
                  <div className="player-skill-pathway-head">
                    <b>{path.pathway}</b>
                    {pathway === path.pathway && <span className="badge">当前</span>}
                  </div>
                  {path.groups.map((group) => (
                    <div key={group.name} className="player-skill-group">
                      <div className="player-skill-group-name">{group.name}</div>
                      {group.skills.map((sk) => {
                        const cost = sk.me + (pathway && sk.pathway !== pathway ? 1 : 0);
                        const short = me?.me !== undefined && cost > me.me;
                        return (
                          <div key={sk.id} className={`player-skill ${short ? 'short' : ''}`}>
                            <b>【{sk.name}】</b>{' '}
                            <span className="muted">{sk.group} · 序列 {sk.sequence} · {cost} ME{cost !== sk.me ? '（含换途径 +1）' : ''}</span>
                            {short && <span className="badge warn">ME 不足</span>}
                            <div>{sk.desc}</div>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )))}
            {drawer === 'squad' && (squad.length === 0
              ? <div className="muted">还没拿到队伍资料。</div>
              : <SquadPanel cards={squad} ownId={you} />)}
            {drawer === 'dice' && (() => {
              const own = squad.find((c) => c.id === you);
              if (!own) return <div className="muted">还没拿到你的角色卡。</div>;
              return <DicePanel
                mode="player"
                cards={[own]}
                selectedActorId={own.id}
                scale={world?.diceScale ?? 20}
                records={diceRecords}
                onRequest={(request) => send({ type: 'dice-request', requestId: uid(), request: { ...request, actorPcId: you } })}
              />;
            })()}
            {drawer === 'talk' && <>
              <div className="player-talk-log">
                {says.length === 0 && <div className="muted">还没说过话。想干什么就直说——「我去跟这家伙评评理」也算。</div>}
                {says.slice(-30).map((u) => (
                  <div key={u.id} className={`player-say ${u.pcName === (me?.name ?? '') ? 'mine' : ''}`}>
                    <b>{u.pcName}</b>{u.targetName && <span className="muted"> → {u.targetName}</span>}
                    <div>{u.text}</div>
                    {u.resolution && <div className="player-say-res">见证者接成了「{u.resolution.label}」{u.resolution.outcome ? ` · ${u.resolution.outcome}` : ''}</div>}
                  </div>
                ))}
              </div>
              <div className="player-talk-in">
                <select value={sayTo} onChange={(e) => setSayTo(e.target.value)}>
                  <option value="">说给所有人</option>
                  {(map?.tokens ?? []).filter((x) => !x.corpse && x.status?.label !== '昏厥' && x.pcId !== you).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
                <textarea value={draft} maxLength={UTTERANCE_MAX} placeholder="想说什么就说什么。说完见证者会接住它。"
                  onChange={(e) => { setDraft(e.target.value); setSayErr(null); }} />
                <button className="small primary" disabled={!draft.trim()} onClick={() => {
                  const tok = map?.tokens.find((x) => x.pcId === you);
                  if (!you || !tok || !map) { setSayErr('还没拿到你的角色'); return; }
                  const text = draft.trim();
                  if (!text) return;
                  if (text.length > UTTERANCE_MAX) { setSayErr(`一次最多说 ${UTTERANCE_MAX} 个字`); return; }
                  // 玩家窗口不自己写 world：那份是见证者推过来的只读副本，
                  // 在这里 update 只会改本地影子，主持人根本不知道。只发消息，等它推回来。
                  send({ type: 'say', text, targetTokenId: sayTo || null });
                  setDraft(''); setSayTo(''); setSayErr(null);
                }}>说</button>
              </div>
              {sayErr && <div className="player-say-err">{sayErr}</div>}
            </>}
            {drawer === 'ledger' && <PlayerLedgerPanel ledger={ledger} pc={me ?? null} />}
            {drawer === 'notes' && <textarea className="player-notes" value={notes} placeholder="记下你想记的：谁说过什么、哪里去过、要办什么事。只存在这台电脑上，不发给主持人。"
              onChange={(e) => saveNotes(e.target.value)} />}
          </div>
        </aside>
      )}
      {pending && (() => {
        // 多属性判定（撬锁的 智慧＋敏捷 / 力量＋敏捷）：每个属性各掷一颗，一起送回主持人。
        // 优劣势的骰由发起者骰两次（作者 2026-11-10 定）：优势取高、劣势取低。见证者只管「这次算不算优劣势」。
        const checkAttrs = pending.check?.attrs ?? [];
        const isCheck = checkAttrs.length > 0;
        const diceMode = playerDiceMode(pending);
        const needTwo = !isCheck && diceMode !== 'single';
        const need = isCheck ? checkAttrs.length : needTwo ? 2 : 1;
        const throwDie = (r: DiceTrayRecord) => {
          const rolls = [...(rolled?.rolls ?? []), r];
          if (rolls.length < need) { setRolled({ sides: r.sides, rolls, taken: rolls[0].value }); return; }
          const taken = isCheck ? rolls[0].value
            : needTwo
              ? (diceMode === 'advantage' ? Math.max(...rolls.map((x) => x.value)) : Math.min(...rolls.map((x) => x.value)))
              : rolls[0].value;
          const chosen = isCheck ? rolls[0] : rolls.find((x) => x.value === taken)!;
          setRolled({ sides: r.sides, rolls, taken });
          reportJudgmentRoll({
            type: 'judge-roll', id: pending.id, title: pending.title, sides: chosen.sides,
            value: taken, values: rolls.map((x) => x.value),
            tens: chosen.tens, units: chosen.units, material: chosen.material, seed: chosen.seed, rollId: chosen.id,
          });
        };
        const fmt = (v: number) => (v === 100 ? '000' : String(v));
        const waitingSecond = !!rolled && rolled.rolls.length < need;
        return <div className="player-roll">
          <h3>轮到你了 · {pending.title}</h3>
          <div className="muted">
            见证者宣告了这个判定，骰子由你掷。掷了不能取消。
            {isCheck && `要过 ${checkAttrs.map((a) => a.attr).join('＋')}，都要过（DC ${pending.check!.dc}）。`}
            {needTwo && (diceMode === 'advantage' ? '这次是优势骰：掷两颗，取高的那颗。' : '这次是劣势骰：掷两颗，取低的那颗。')}
          </div>
          {waitingSecond
            ? <div>
                <div className="player-roll-result">{rolled!.rolls.map((r, i) => `${checkAttrs[i]?.attr ?? ''} D${rolled!.sides} = ${fmt(r.value)}`).join(' / ')}</div>
                <div className="muted">再掷一颗{isCheck ? `（${checkAttrs[rolled!.rolls.length].attr}）` : `，取${diceMode === 'advantage' ? '高' : '低'}`}。</div>
                <DiceTray persona="player" sides={pending.sides} onResult={throwDie} onError={() => {}} />
              </div>
            : rolled
              ? <div className="player-roll-result">
                  {isCheck
                    ? rolled.rolls.map((r, i) => `${checkAttrs[i].attr} D${rolled.sides} = ${fmt(r.value)}`).join(' / ')
                    : needTwo
                      ? `D${rolled.sides} = ${rolled.rolls.map((r) => fmt(r.value)).join(' / ')} → 采信 ${fmt(rolled.taken)}`
                      : `D${rolled.sides} = ${fmt(rolled.taken)}`}
                </div>
              : <DiceTray persona="player" sides={pending.sides} onResult={throwDie} onError={() => {}} />}
          {rolled && !waitingSecond && <div className="muted">已经送到见证者那边，等他确认后广播全队。</div>}
        </div>;
      })()}
      {codeRequest && <div className="player-code">
        <h3>输入密码 · {codeRequest.name}</h3>
        <div className="muted">把密码交给主持人。反馈由他给：可能口头说，也可能推到这里。</div>
        {codeSent
          ? <div className="muted">已经提交，等主持人反馈。</div>
          : <>
              <input className="player-code-input" value={codeText} autoComplete="off" autoFocus maxLength={256}
                placeholder="在这里输入密码" onChange={(e) => setCodeText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && codeText) { send({ type: 'code-submit', id: codeRequest.id, code: codeText }); setCodeSent(true); } }} />
              <button className="primary" disabled={!codeText} onClick={() => { send({ type: 'code-submit', id: codeRequest.id, code: codeText }); setCodeSent(true); }}>提交给主持人</button>
            </>}
      </div>}
      {codeFeedback && <div className="code-note">主持人反馈：{codeFeedback}</div>}
      {judgmentNotice && !judgment && <div className="player-judgment-notice">发生了一次判定</div>}
      {judgment && <button className="player-judgment-toggle" onClick={() => setDismissed(dismissed === judgment.id ? null : judgment.id)}>正式判定 · {judgment.title}</button>}
      {judgment && dismissed !== judgment.id && <aside className="player-judgment">
        <button onClick={() => setDismissed(judgment.id)}>收起</button><h3>{judgment.title}</h3>
        <strong>{judgment.roll.values && judgment.roll.attrs
          ? judgment.roll.attrs.map((a, i) => `${a} D${judgment.roll.sides} = ${judgment.roll.values![i] === 100 ? '000' : judgment.roll.values![i]}`).join(' / ')
          : `D${judgment.roll.sides} = ${judgment.roll.value === 100 ? '000' : judgment.roll.value}`}</strong><p>{judgment.ruling || '等待见证者解释判定'}</p>
        <DiceTray persona="player" sides={judgment.roll.sides} disabled displayResult={judgment.roll} onResult={() => {}} />
      </aside>}
      <PlayerMediaOverlay media={media} armed={armed}
        onRetry={() => { if (!media) return; setMedia({ ...media, failed: false, progress: undefined }); void assets.current?.retry([media.mediaId]); }}
        onEnded={() => { if (media && !media.mime.startsWith('image')) setMedia(null); }} />
      {held && (
        <div className="player-hold">
          <div className="player-hold-title">{focus?.label ?? '有人正在发动技能'}</div>
          {cast?.step === 'approval' && iAmCaster ? (
            <>
              <div className="muted">见证者要替你发动技能，需要你点头（60 秒内？）。</div>
              <div className="btns">
                <button onClick={() => send({ type: 'skill-decision', castId: cast.id, ok: true })}>同意</button>
                <button onClick={() => send({ type: 'skill-decision', castId: cast.id, ok: false })}>不同意</button>
              </div>
            </>
          ) : (
            <div className="muted">现在请先看着，等这一步结算完再操作。</div>
          )}
        </div>
      )}
      {!armed && (
        <div className="arm" onClick={() => setArmed(true)}>
          <div>点一下这里开始</div>
          <div className="muted">（浏览器要先点一下才允许自动播放声音）</div>
          {!map && <div className="muted">现在还没有地图：等创作者 / 见证者在编辑器里「推送当前地图」。</div>}
        </div>
      )}
    </div>
  );
}
