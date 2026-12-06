import { playerWindowBase, isPlayerEntry } from '../core/deployment';
import type { DiceRecord, DiceRequest, PublicSquadCard, World } from '../core/types';
import { say, utterancesFor } from '../rules/dialogue';
import { currentPathwayOf, publicSkillsOf } from '../rules/skills';
import { playerLedgerOf } from '../rules/playerLedger';
import { getRealWorld, getWorld, getUI, setUI, saveNow, worldContext, toast } from '../core/store';
import { hpOf, statusBlocksAction } from '../rules/combat';
import { SESSION, rand, renewSession } from '../core/session';
import { createLocalTransport } from './transportLocal';
import { createSwitchTransport, type Transport } from './transport';
import type { AssetBody, MoveOutcome, MoveToken, SyncBody, SyncMsg, TrialMoveSignal } from './messages';
import { ASSET_FLOW_IDLE_TIMEOUT_MS, ASSET_QUEUE_TIMEOUT_MS, serveAssetRequest, assetKeyOf, type ServeAssetOptions } from './assets';
import { getRaw } from './media';
import { ASSET_MAX_FLOWS, AssetSession } from './assetSessions';
export type { SyncBody, SyncMsg, TrialMoveSignal } from './messages';
import {
  combatNoticeFor, forPlayer, pendingFor, pendingForPlayer, codeForPlayer, trialFlagsFor,
  playerWorld, playerMap, playerDiceMode,
  bindPlayer, bindSpectator, setSpectatorTarget, viewerPcIdOf, isSpectatorBinding,
  unbindPlayer, clearPlayerBindings, playerEntry, hasPlayerBinding,
  playerEntries, playerBindingKeys, trialBindings, pcIdForBinding,
} from './hostSession';
export { playerWorld, playerMap, playerDiceMode, pcIdForBinding };
import { onProjectReplaced, projectContext } from '../core/store';
import { hostDice as settleDice } from './dice';

// 主持人窗口 ↔ 玩家窗口。线上入口还没接，现在本地窗口走 LocalTransport。
// world / 播放只经 Transport 发给已绑定窗口；广播只传会话占用与存活，不传 world、角色或绑定凭据。

export { SESSION };
const INST = rand(); // 这个页面实例（刷新就是新的实例，但会话标识不变）
const BORN = Date.now();
const pack = (body: SyncBody, to?: string): SyncMsg => ({
  ...body, __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN, ...(to ? { to } : {}),
});

/**
 * 玩家端能看到的公共小队卡。
 *
 * 只取旧房间允许队员互看的字段：姓名/头像/途径/等级/HP/ME/六维/技能/生活技能/背景。
 * 信用点、创伤流水不在这里下发；技能里的 `comment/effects` 随快照带过去，只是默认 UI 不展示。
 */
export function publicSquadOf(w: World): PublicSquadCard[] {
  return w.party.map((pc) => {
    const hp = hpOf(pc);
    return {
      id: pc.id,
      name: pc.name,
      avatar: pc.avatar,
      color: pc.color,
      tags: pc.tags,
      pathway: currentPathwayOf(pc) ?? pc.pathway ?? undefined,
      sequence: pc.tags[1],
      level: pc.level,
      hp: hp.hp,
      hpMax: hp.max,
      me: pc.me,
      meMax: pc.meMax,
      attributes: pc.attributes ? { ...pc.attributes } : undefined,
      skills: publicSkillsOf(pc),
      lifeSkill: pc.lifeSkill
        ? { title: pc.lifeSkill.title, description: pc.lifeSkill.description, effects: pc.lifeSkill.effects }
        : undefined,
      story: pc.story,
      dead: pc.dead,
    };
  });
}
const transport = createSwitchTransport(createLocalTransport(isPlayerEntry() ? 'player' : 'host'));

// 每个玩家窗口只允许拉它自己那份 world 里用到的媒体存储名；请求别的一律 forbidden。
// 世界一推就换一份，玩家换视角/换图后旧 key 也跟着收走。
const assetAllow = new Map<string, Map<string, { mime: string; size: number }>>();
/** 上一次真正发出去的世界；连续移动时用它判断这次是不是只改了棋子。 */
let lastBroadcastWorld: World | null = null;
/** 每个 binding 最近收到的完整投影里有哪些棋子可见；发 world-patch 前用它筛人，不用留整份地图。 */
const projectedTokens = new Map<string, { viewId: string | undefined; ids: Set<string> }>();
/** 按住方向键时也不要超过这个频率；玩家端本身约 9 次/秒。 */
const MOVE_RATE_MAX = 12;
const MOVE_RATE_WINDOW_MS = 1000;
const moveRates = new Map<string, { windowStart: number; count: number }>();
/** 玩家掷骰请求也限速：主持端算骰子，但没必要接无限连点。 */
const DICE_RATE_MAX = 10;
const DICE_RATE_WINDOW_MS = 1000;
const diceRates = new Map<string, { windowStart: number; count: number }>();
/** 移动补丁发完后，定期补一份完整 world，把迷雾、记忆、其他角色和线索补齐。
 *  10 个玩家/观众时，200ms 一份等于每秒 50 份完整 world；大图会直接把上行打满。
 *  这里放宽到 1 秒，手停后仍然会补最后一份。 */
const MOVE_SETTLE_MS = 1000;
/** 正在广播的媒体；只在这个 binding 的 world 之外额外允许这一个 key。 */
let broadcastAsset: { key: string; mime: string; size: number } | null = null;
/** 每条绑定的在途 asset 账本；重连/清空换新实例，旧 serve 还不到新账上。 */
const assetSessions = new Map<string, AssetSession>();
const assetRequestLog = new Map<string, number[]>();
/** 主持端 dock 用的聚合数：几个玩家、几条 serve、已发/总量/排队/均速。 */
export type AssetTransferBinding = { binding: string; pcId?: string; name?: string; bytes: number; totalBytes: number; queued: number; inFlight: number; rate: number };
export type AssetTransferStats = {
  players: number;
  requests: number;
  bytes: number;
  totalBytes: number;
  queued: number;
  inFlight: number;
  rate: number;
  bindings: AssetTransferBinding[];
};
type AssetFlow = {
  requestId: string;
  totalFiles: number;
  startedFiles: number;
  endedFiles: number;
  failedFiles: number;
  failedStartedFiles: number;
  totalBytes: number;
  bytes: number;
  startedAt: number;
  samples: { at: number; bytes: number }[];
  files: Map<string, { sent: number; total?: number }>;
  plannedKeys: Set<string>;
  endedKeys: Set<string>;
  failedKeys: Set<string>;
};
/** 每条 binding 的每个在途 request 一份；结束/断线/换工程就删。 */
const assetFlows = new Map<string, Map<string, AssetFlow>>();
/** 每条 binding 的超额请求先排队，等前一条结束再发；直接 forbidden 会让 33–64 个 media 的世界漏图。 */
const ASSET_MAX_QUEUED_REQUESTS = 8;
type QueuedAssetRequest = {
  m: Extract<AssetBody, { type: 'asset-request' }>;
  load: ServeAssetOptions['load'];
  meta: ServeAssetOptions['meta'];
  timer?: ReturnType<typeof setTimeout>;
};
const assetRequestQueues = new Map<string, QueuedAssetRequest[]>();
/** 速率只算最近 2 秒；长时间没新块就回 0，不拿累计平均冒充实时。 */
export const ASSET_RATE_WINDOW_MS = 2_000;
const ASSET_RATE_TICK_MS = 500;
const assetBindingNames = new Map<string, string>();
let assetTransferSnapshot: AssetTransferStats = { players: 0, requests: 0, bytes: 0, totalBytes: 0, queued: 0, inFlight: 0, rate: 0, bindings: [] };
const assetTransferListeners = new Set<() => void>();
/** base64 里真正解出来的字节数；不要用 data.length，服务端消息会多算 pad。 */
function base64Size(data: string): number {
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - pad);
}
function requestKeys(keys: unknown): string[] {
  return [...new Set((Array.isArray(keys) ? keys : []).filter((k) => typeof k === 'string' && k.length > 0))].slice(0, 32);
}
function beginAssetFlow(binding: string, requestId: string, keys: unknown): void {
  const unique = requestKeys(keys);
  let flows = assetFlows.get(binding);
  if (!flows) { flows = new Map(); assetFlows.set(binding, flows); }
  flows.set(requestId, { requestId, totalFiles: unique.length, startedFiles: 0, endedFiles: 0, failedFiles: 0, failedStartedFiles: 0, totalBytes: 0, bytes: 0, startedAt: Date.now(), samples: [], files: new Map(), plannedKeys: new Set(unique), endedKeys: new Set(), failedKeys: new Set() });
  refreshAssetTransferStats();
  scheduleAssetRateTick();
}
/** 玩家 cancel 后，账本立刻反映：整个请求删掉，单 key 从排队/在途里拿掉。 */
function cancelAssetFlow(binding: string, requestId: string, key?: string): void {
  const flow = assetFlows.get(binding)?.get(requestId);
  if (!flow) return;
  if (typeof key !== 'string' || !key) { endAssetFlow(binding, requestId); return; }
  if (!flow.plannedKeys.has(key) || flow.failedKeys.has(key) || flow.endedKeys.has(key)) return;
  flow.failedKeys.add(key);
  if (flow.files.has(key)) { flow.files.delete(key); flow.failedStartedFiles++; }
  else flow.failedFiles++;
  refreshAssetTransferStats();
}

function stopAssetRateTickIfIdle(): void {
  if (assetFlows.size || assetRateTimer === undefined) return;
  clearTimeout(assetRateTimer);
  assetRateTimer = undefined;
}
function endAssetFlow(binding: string, requestId: string): void {
  const flows = assetFlows.get(binding);
  if (!flows) return;
  flows.delete(requestId);
  if (!flows.size) assetFlows.delete(binding);
  stopAssetRateTickIfIdle();
  refreshAssetTransferStats();
}
function noteFlowSample(flow: AssetFlow): void {
  const now = Date.now();
  const last = flow.samples[flow.samples.length - 1];
  if (last && last.at === now) { last.bytes = flow.bytes; return; }
  flow.samples.push({ at: now, bytes: flow.bytes });
  const cutoff = now - ASSET_RATE_WINDOW_MS;
  while (flow.samples.length > 2 && flow.samples[1].at < cutoff) flow.samples.shift();
}

/** 纯函数：按最近 2 秒窗口算平均速率；超过 2 秒没新采样就回 0。
 *  分母取 max(窗口起点, 采样起点) 到现在的秒数，避免“两次采样只隔 1 秒”被当成 1 秒速率。 */
export function rateFromSamples(samples: { at: number; bytes: number }[], now: number): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1];
  if (now - last.at > ASSET_RATE_WINDOW_MS) return 0;
  const cutoff = now - ASSET_RATE_WINDOW_MS;
  let base = samples[0];
  for (const sample of samples) { if (sample.at > cutoff) break; base = sample; }
  const seconds = Math.min(ASSET_RATE_WINDOW_MS / 1000, Math.max(0, (now - base.at) / 1000));
  return seconds > 0 ? Math.max(0, (last.bytes - base.bytes) / seconds) : 0;
}

function flowRate(flow: AssetFlow, now: number): number {
  return rateFromSamples(flow.samples, now);
}

function noteAssetBody(binding: string, requestId: string, body: AssetBody): void {
  const flow = assetFlows.get(binding)?.get(requestId);
  if (!flow) return;
  if (body.type === 'asset-start') {
    if (!flow.plannedKeys.has(body.key) || flow.files.has(body.key)) return;
    flow.startedFiles++;
    const total = typeof body.bytes === 'number' && Number.isFinite(body.bytes) && body.bytes >= 0 ? body.bytes : undefined;
    flow.files.set(body.key, { sent: 0, total });
    if (total !== undefined) flow.totalBytes += total;
    noteFlowSample(flow);
  } else if (body.type === 'asset-chunk') {
    const file = flow.files.get(body.key);
    if (!file) return;
    const n = base64Size(body.data);
    file.sent += n;
    flow.bytes += n;
    noteFlowSample(flow);
  } else if (body.type === 'asset-end') {
    const file = flow.files.get(body.key);
    if (!file || flow.endedKeys.has(body.key)) return;
    const actual = typeof body.bytes === 'number' && body.bytes >= 0 ? body.bytes : file.sent;
    flow.bytes += actual - file.sent;
    if (file.total === undefined) flow.totalBytes += actual;
    file.sent = actual;
    file.total = actual;
    flow.endedKeys.add(body.key);
    flow.endedFiles++;
    noteFlowSample(flow);
  } else if (body.type === 'asset-fail') {
    if (!flow.plannedKeys.has(body.key) || flow.failedKeys.has(body.key)) return;
    flow.failedKeys.add(body.key);
    if (flow.files.has(body.key)) flow.failedStartedFiles++;
    else flow.failedFiles++;
  }
  refreshAssetTransferStats();
}
let assetRateTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleAssetRateTick(): void {
  if (assetRateTimer !== undefined || !assetFlows.size) return;
  assetRateTimer = setTimeout(() => {
    assetRateTimer = undefined;
    if (!assetFlows.size) return;
    refreshAssetTransferStats();
    scheduleAssetRateTick();
  }, ASSET_RATE_TICK_MS);
  (assetRateTimer as unknown as { unref?: () => void }).unref?.();
}

function refreshAssetTransferStats(): void {
  const now = Date.now();
  const bindings: AssetTransferBinding[] = [];
  let playerCount = 0;
  let requests = 0;
  let bytes = 0;
  let totalBytes = 0;
  let queued = 0;
  let inFlight = 0;
  let rate = 0;
  for (const [binding, flows] of assetFlows) {
    if (!flows.size) continue;
    let bBytes = 0;
    let bTotal = 0;
    let bQueued = 0;
    let bInFlight = 0;
    let bRate = 0;
    for (const flow of flows.values()) {
      bBytes += flow.bytes;
      bTotal += flow.totalBytes;
      bQueued += Math.max(0, flow.totalFiles - flow.startedFiles - flow.failedFiles);
      bInFlight += Math.max(0, flow.startedFiles - flow.endedFiles - flow.failedStartedFiles);
      bRate += flowRate(flow, now);
    }
    playerCount++;
    requests += flows.size;
    bytes += bBytes;
    totalBytes += bTotal;
    queued += bQueued;
    inFlight += bInFlight;
    rate += bRate;
    const pcId = playerEntry(binding)?.pcId;
    bindings.push({ binding, pcId, name: assetBindingNames.get(binding), bytes: bBytes, totalBytes: bTotal, queued: bQueued, inFlight: bInFlight, rate: bRate });
  }
  const prev = assetTransferSnapshot;
  const same = prev.players === playerCount && prev.requests === requests && prev.bytes === bytes && prev.totalBytes === totalBytes &&
    prev.queued === queued && prev.inFlight === inFlight && prev.rate === rate && prev.bindings.length === bindings.length &&
    bindings.every((b, i) => { const p = prev.bindings[i]; return p && p.binding === b.binding && p.bytes === b.bytes && p.totalBytes === b.totalBytes && p.queued === b.queued && p.inFlight === b.inFlight && p.rate === b.rate; });
  if (same) return;
  assetTransferSnapshot = { players: playerCount, requests, bytes, totalBytes, queued, inFlight, rate, bindings };
  for (const fn of [...assetTransferListeners]) { try { fn(); } catch { /* 一个订阅者坏掉别拖住其他订阅者 */ } }
}
export function subscribeAssetTransferStats(fn: () => void): () => void {
  assetTransferListeners.add(fn);
  return () => { assetTransferListeners.delete(fn); };
}
export function assetTransferStats(): AssetTransferStats { return assetTransferSnapshot; }
/** 本地窗口/线上房间切换；订阅者不用重挂。 */
const transportKindListeners = new Set<() => void>();
function notifyTransportKind(): void { for (const fn of [...transportKindListeners]) fn(); }
/** 给 UI 用：线上/本地切换时重新渲染（比如媒体同步按钮）。 */
export function subscribeTransportKind(fn: () => void): () => void {
  transportKindListeners.add(fn);
  return () => { transportKindListeners.delete(fn); };
}
export function setTransport(next: Transport): void { transport.use(next); notifyTransportKind(); }
/** 关掉线上房间后回本地窗口模式（新建一条本地传输，不重用已经关掉的）。 */
export function useLocalTransport(): void { transport.use(createLocalTransport(transport.role)); notifyTransportKind(); }
export function isOnlineTransport(): boolean { return transport.kind === 'ws'; }
/** 主持端从本地窗口切到线上房间时，旧的本地 binding 不再有意义，清掉。 */
export function resetPlayerBindings(): void {
  for (const binding of playerBindingKeys()) {
    transport.sendToPeer(binding, { type: 'clear', __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN });
    transport.dropPeer(binding);
  }
  clearPlayerBindings();
  projectedTokens.clear();
  moveRates.clear();
  diceRates.clear();
  lastBroadcastWorld = null;
  assetBindingNames.clear();
  broadcastAsset = null;
  assetAllow.clear();
  assetSessions.clear();
  assetRequestLog.clear();
  assetFlows.clear();
  clearAssetRequestQueues();
  stopAssetRateTickIfIdle();
  refreshAssetTransferStats();
}
/** 服务器告诉主持端某个 binding 认领了席位（或观众身份）；主持端把 binding 对到角色。 */
export function registerOnlinePlayer(binding: string, pcId: string, spectator = false): void {
  if (!binding || (!spectator && !pcId)) return;
  if (spectator) {
    bindSpectator(binding, pcId || playerEntry(binding)?.viewPcId);
  } else bindPlayer(binding, pcId);
  projectedTokens.delete(binding);
  moveRates.delete(binding);
  diceRates.delete(binding);
  assetAllow.delete(binding); clearAssetRequestQueues(binding);
  assetSessions.set(binding, AssetSession.fresh());
  assetRequestLog.delete(binding); assetFlows.delete(binding);
  stopAssetRateTickIfIdle();
  rememberAssetName(binding);
  refreshAssetTransferStats();
}
/** 媒体面板显示“观众 · 角色名”而不是空名字。 */
function rememberAssetName(binding: string): void {
  const p = playerEntry(binding);
  const name = getRealWorld().party.find((pc) => pc.id === (p ? viewerPcIdOf(p) : null))?.name;
  if (p?.role === 'spectator') assetBindingNames.set(binding, name ? `观众 · ${name}` : '观众');
  else if (name) assetBindingNames.set(binding, name);
  else assetBindingNames.delete(binding);
}
/**
 * 玩家暂时断线：清掉在传的媒体，但保留 binding/席位（以及观众的跟随目标）。
 * 重连时服务器会重新发 peer.joined，主持端不用重新分配角色。
 */
export function markOnlinePeerOffline(binding: string): void {
  if (!binding) return;
  clearAssetRequestQueues(binding);
  assetSessions.delete(binding);
  assetFlows.delete(binding);
  stopAssetRateTickIfIdle();
  refreshAssetTransferStats();
  dropPlayerAssets(binding);
}

/** 服务器告诉主持端这个 binding 真的被释放/踢掉：连同角色绑定一起清掉。 */
export function unregisterOnlinePlayer(binding: string): void {
  if (!binding) return;
  clearAssetRequestQueues(binding);
  assetSessions.delete(binding);
  unbindPlayer(binding);
  assetFlows.delete(binding);
  assetBindingNames.delete(binding);
  stopAssetRateTickIfIdle();
  refreshAssetTransferStats();
  dropPlayerAssets(binding);
}
export function openPlayerWindow(pcId?: string, trial = false) {
  if (transport.kind === 'ws') { toast('线上房间请用「线上房间」面板里的玩家链接'); return; }
  const w = trial ? getWorld() : getRealWorld(), id = pcId ?? w.party[0]?.id;
  if (!id || !w.party.some(p => p.id === id)) return;
  const binding = rand();
  const base = playerWindowBase();
  if (transport.openPeer(binding, `${base}?view=player&session=${SESSION}&binding=${binding}`)) {
    bindPlayer(binding, id, trial ? worldContext() : undefined);
  } else toast(`玩家窗口被浏览器拦截，请允许此站点弹出窗口，再点「${trial ? '打开试玩玩家端' : '打开玩家窗口…'}」`);
}
export function clearTrialWindows() {
  for (const [id] of trialBindings()) {
    transport.sendToPeer(id, { type: 'clear', __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN });
    transport.dropPeer(id);
    unbindPlayer(id);
    dropPlayerAssets(id);
  }
}
/**
 * 试玩里刷新一遍玩家窗口。
 *
 * 注意：这里**不改** p.pcId。一个玩家窗口开出去就绑死那个角色，
 * pcId 同时是身份（鉴权用）和视角（裁剪世界用），改它等于改身份——
 * 那样「不是你的回合」这条守卫永远不成立，被暂停的人也能操作别人的棋子。
 */
export function selectTrialViewer(_pcId?: string) {
  send({ type: 'world', world: getWorld() });
}

onProjectReplaced(() => {
  // 换工程：主持端还等着的判定跨工程没有意义，先收掉；下面会给所有窗口发 clear。
  resetBroadcastWorld();
  projectedTokens.clear();
  moveRates.clear();
  diceRates.clear();
  setUI({ pendingJudgment: null, judgmentResult: null, pendingCode: null, liveMove: { enabled: false, paused: [] } });
  for (const binding of playerBindingKeys()) {
    transport.sendToPeer(binding, { type: 'clear', __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN });
    transport.dropPeer(binding);
  }
  clearPlayerBindings(); assetBindingNames.clear(); broadcastAsset = null; assetAllow.clear(); assetSessions.clear(); assetRequestLog.clear(); assetFlows.clear(); clearAssetRequestQueues(); stopAssetRateTickIfIdle(); refreshAssetTransferStats();
});

let quietUntil = 0; // 编辑器刚启动、还在确认会话标识没撞车时，先不往外推

export function send(body: SyncBody, to?: string) {
  if ((body.type === 'world' || body.type === 'play' || body.type === 'stop') && Date.now() < quietUntil) {
    window.setTimeout(() => send(body, to), quietUntil - Date.now() + 5);
    return;
  }
  // 试玩期间不推新的播放；stop 仍要放行，否则试玩开始前延迟的 stop 会被拦，玩家停不下来。
  if (body.type === 'play' && getUI().trial) return;
  const msg = (out: SyncBody): SyncMsg => pack(out, to);
  if (body.type === 'world' || body.type === 'play' || body.type === 'stop' || body.type === 'clear') {
    if (body.type === 'world') lastBroadcastWorld = body.world;
    if (body.type === 'play') {
      // 远程素材直接走 CDN，不占主持端的分块 allow。
      broadcastAsset = body.url ? null : { key: body.mediaId, mime: body.mime, size: 0 };
      refreshPlayerAssets();
    } else if (body.type === 'stop' || body.type === 'clear') {
      broadcastAsset = null;
      refreshPlayerAssets();
    }
    for (const [binding, p] of playerEntries()) {
      // 观众只在正式带团里用：永远拿真实世界；试玩窗口才拿 getWorld()。
      const spectator = isSpectatorBinding(p);
      const w = spectator ? getRealWorld() : p.trialContext ? getWorld() : getRealWorld();
      const context = projectContext();
      const contextOk = p.context === context;
      // 观众的目标角色被删掉时自动退到队伍第一个；观众绑定本身保留，方便之后再选。
      const wanted = viewerPcIdOf(p);
      const target = spectator
        ? (wanted && w.party.some((pc) => pc.id === wanted) ? wanted : w.party[0]?.id ?? null)
        : p.pcId;
      if (spectator && target && target !== wanted) setSpectatorTarget(binding, target);
      const trialOk = spectator || !p.trialContext || (!!getUI().trial && p.trialContext === worldContext());
      const targetOk = !!target && w.party.some((pc) => pc.id === target);
      const valid = contextOk && trialOk && targetOk;
      if (!transport.hasPeer(binding)) {
        if (transport.peerClosed(binding) || !contextOk || (!spectator && !targetOk)) {
          unbindPlayer(binding); dropPlayerAssets(binding); transport.dropPeer(binding);
        }
        continue;
      }
      const mapId = spectator ? w.playerMapId : p.trialContext ? getUI().trial?.mapId ?? null : w.playerMapId;
      let out: SyncBody;
      if (!valid) out = { type: 'clear' };
      else if (body.type === 'world') {
        // 观众和试玩窗口只拿公开投影；只有正式玩家本人拿自己的余额/创伤和账本。
        const privateView = !spectator && !p.trialContext;
        const projected = playerWorld(w, mapId, target!, { private: privateView });
        if (spectator) {
          // 只发画面 + 可跟随名单；判定、密码、说话、技能同意等一概不给观众。
          setPlayerAssets(binding, projected, true);
          out = { type: 'world', world: projected, spectate: { roster: w.party.map((pc) => ({ id: pc.id, name: pc.name })), viewing: target } };
        } else {
          const pw = { ...projected, pendingJudgment: pendingForPlayer(p.pcId, p.trialContext), pendingCode: codeForPlayer(p.pcId), combatNotice: combatNoticeFor(p.pcId), utterances: utterancesFor(p.pcId), trialFlags: trialFlagsFor(p.pcId), moveFlags: p.trialContext ? null : liveMoveFlagsFor(p.pcId) } as World;
          setPlayerAssets(binding, pw, !p.trialContext);
          const ownPc = w.party.find((pc) => pc.id === p.pcId);
          out = { type: 'world', world: pw, focus: getUI().focus ?? null, cast: getUI().cast ?? null, you: p.pcId, skills: publicSkillsOf(ownPc ?? { skills: [] }),
            squad: p.trialContext ? undefined : publicSquadOf(w),
            pathway: currentPathwayOf(ownPc ?? { skills: [] }),
            avatar: ownPc?.avatar ?? null,
            ...(privateView ? { ledger: playerLedgerOf(w, p.pcId) } : {}) };
        }
      } else out = body;
      transport.sendToPeer(binding, msg(out));
      if (out.type === 'world') {
        projectedTokens.set(binding, {
          viewId: out.world.viewerId,
          ids: new Set(out.world.maps.flatMap((m) => m.tokens.map((t) => t.id))),
        });
      } else if (out.type === 'clear') projectedTokens.delete(binding);
      // 观众只是暂时没目标（比如队伍清空）时不踢掉；工程变了或玩家角色没了才清。
      if (!valid && (!contextOk || (!spectator && !targetOk))) { unbindPlayer(binding); dropPlayerAssets(binding); transport.dropPeer(binding); }
    }
    return;
  }
  const out = msg(body);
  if (body.type === 'hello') {
    transport.sendToHost(out);
    return;
  }
  if (body.type === 'alive') for (const binding of playerBindingKeys()) {
    if (transport.hasPeer(binding)) transport.sendToPeer(binding, out);
  }
  // 玩家端回传媒体请求：和判定/说话一样，只回给打开它的主持人窗口。
  if (body.type === 'asset-request' || body.type === 'asset-cancel') {
    transport.sendToHost(out);
    return;
  }
  // 玩家端回传判定的掷骰结果：直接回给打开它的那个主持人窗口。
  if (body.type === 'judge-roll' || body.type === 'say' || body.type === 'move' || body.type === 'code-submit' || body.type === 'skill-decision' || body.type === 'spectate' || body.type === 'dice-request') {
    transport.sendToHost(out);
    return;
  }
  transport.broadcast(out);
}

/** 守卫的入口里，binding 和窗口来源都可能传进来：测试传窗口，WebSocket 传 binding。 */
type PeerRef = string | MessageEventSource | null;
function bindingOf(ref: PeerRef): string | null {
  if (typeof ref === 'string') return hasPlayerBinding(ref) ? ref : null;
  return transport.bindingFor(ref);
}

/** 这条消息该发到哪一类窗口：试玩里的判定只发给试玩窗口，真实世界的判定只发给真实窗口。 */
function sameContextWindow(entry: { trialContext?: string }): boolean {
  return (entry.trialContext ?? null) === (getUI().trial ? worldContext() : null);
}

function setPlayerAssets(binding: string, w: World, allowBroadcast = false): void {
  const media = new Map<string, { mime: string; size: number }>();
  for (const m of w.media ?? []) {
    if (!m || typeof m.id !== 'string') continue;
    // 远程素材由玩家直接从 CDN 拉；不放进主持端 allow 表，免得白占分块预算。
    if (m.remote?.url) continue;
    const key = assetKeyOf(m);
    if (!key) continue;
    media.set(key, { mime: typeof m.mime === 'string' ? m.mime : 'application/octet-stream', size: typeof m.size === 'number' ? m.size : 0 });
  }
  if (allowBroadcast && broadcastAsset) media.set(broadcastAsset.key, { mime: broadcastAsset.mime, size: broadcastAsset.size });
  assetAllow.set(binding, media);
}

/** 广播开始/结束时重算所有窗口的 media allow：只多这一个文件，不放开媒体库。 */
function refreshPlayerAssets(): void {
  const w = getRealWorld();
  const context = projectContext();
  for (const [binding, p] of playerEntries()) {
    if (p.trialContext || p.context !== context) continue;
    let viewId = viewerPcIdOf(p);
    if (isSpectatorBinding(p) && (!viewId || !w.party.some((pc) => pc.id === viewId))) {
      viewId = w.party[0]?.id ?? null;
    }
    if (!viewId || !w.party.some((pc) => pc.id === viewId)) continue;
    setPlayerAssets(binding, playerWorld(w, w.playerMapId, viewId), true);
  }
}
function dropPlayerAssets(binding: string): void {
  clearAssetRequestQueues(binding);
  projectedTokens.delete(binding);
  moveRates.delete(binding);
  diceRates.delete(binding);
  assetAllow.delete(binding); assetSessions.delete(binding); assetRequestLog.delete(binding); assetFlows.delete(binding); assetBindingNames.delete(binding); stopAssetRateTickIfIdle(); refreshAssetTransferStats();
}

function assetMsg(binding: string, body: AssetBody): boolean {
  return transport.sendToPeer(binding, { ...body, __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN });
}

/** 拒绝也不留 active：最多 32 条 forbidden 在节流钟里发完，玩家收到后清 pending。 */
function rejectAssetRequest(m: Extract<AssetBody, { type: 'asset-request' }>, binding: string): void {
  void serveAssetRequest(m, {
    send: (body) => (hasPlayerBinding(binding) ? assetMsg(binding, body) : false),
    load: async () => undefined,
    meta: () => undefined,
    binding,
    flowTimeoutMs: 0,
  });
}

/** 一条 binding 最多 2 条在途 request；再多先排队（最多 8 条），不是直接 forbidden。 */
function assetFlowHasRoom(binding: string): boolean {
  const flows = assetFlows.get(binding);
  return !flows || flows.size < ASSET_MAX_FLOWS;
}

function clearQueuedAssetRequest(binding: string, requestId: string, key?: string): boolean {
  const queue = assetRequestQueues.get(binding);
  if (!queue) return false;
  const index = queue.findIndex((entry) => entry.m.requestId === requestId);
  if (index < 0) return false;
  const entry = queue[index];
  if (typeof key === 'string' && key) {
    if (!entry.m.keys.includes(key)) return false;
    const keys = entry.m.keys.filter((k) => k !== key);
    if (keys.length) { entry.m = { ...entry.m, keys }; return true; }
  }
  queue.splice(index, 1);
  if (entry.timer !== undefined) clearTimeout(entry.timer);
  if (!queue.length) assetRequestQueues.delete(binding);
  return true;
}

function clearAssetRequestQueues(binding?: string): void {
  const bindings = binding ? [binding] : [...assetRequestQueues.keys()];
  for (const key of bindings) {
    for (const entry of assetRequestQueues.get(key) ?? []) if (entry.timer !== undefined) clearTimeout(entry.timer);
    assetRequestQueues.delete(key);
  }
}

function queueAssetRequest(
  m: Extract<AssetBody, { type: 'asset-request' }>,
  binding: string,
  opts: Pick<ServeAssetOptions, 'load' | 'meta'>,
): void {
  const queue = assetRequestQueues.get(binding) ?? [];
  if (queue.some((entry) => entry.m.requestId === m.requestId) || queue.length >= ASSET_MAX_QUEUED_REQUESTS) {
    rejectAssetRequest(m, binding);
    return;
  }
  const entry: QueuedAssetRequest = { m, load: opts.load, meta: opts.meta };
  if (ASSET_QUEUE_TIMEOUT_MS) {
    entry.timer = setTimeout(() => {
      clearQueuedAssetRequest(binding, m.requestId);
      rejectAssetRequest(m, binding);
    }, ASSET_QUEUE_TIMEOUT_MS);
    (entry.timer as unknown as { unref?: () => void }).unref?.();
  }
  queue.push(entry);
  assetRequestQueues.set(binding, queue);
}

function drainAssetRequestQueue(binding: string): void {
  const queue = assetRequestQueues.get(binding);
  if (!queue || !queue.length) return;
  while (queue.length && assetFlowHasRoom(binding)) {
    const entry = queue.shift()!;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    beginAssetServe(entry.m, binding, { load: entry.load, meta: entry.meta });
  }
  if (!queue.length) assetRequestQueues.delete(binding);
}

function beginAssetServe(
  m: Extract<AssetBody, { type: 'asset-request' }>,
  binding: string,
  opts: Pick<ServeAssetOptions, 'load' | 'meta'> & { stats?: boolean },
): void {
  const session = assetSessions.get(binding) ?? AssetSession.fresh();
  assetSessions.set(binding, session);
  // 同 binding 同 requestId 在途时不能再开一条：否则后一条会覆盖账本，旧 serve 的块会串到新请求上。
  if (session.get(m.requestId) > 0) { rejectAssetRequest(m, binding); return; }
  if (opts.stats !== false && !assetFlowHasRoom(binding)) { queueAssetRequest(m, binding, opts); return; }
  // 超 refs / 超总量直接回 forbidden，不占引用；玩家收到 fail 会清 pending。
  if (!session.tryAcquire(m.requestId)) { rejectAssetRequest(m, binding); return; }
  if (opts.stats !== false) beginAssetFlow(binding, m.requestId, m.keys);
  else refreshAssetTransferStats();
  void serveAssetRequest(m, {
    binding,
    send: (body) => {
      const ok = hasPlayerBinding(binding) ? assetMsg(binding, body) : false;
      if (ok && opts.stats !== false) noteAssetBody(binding, m.requestId, body);
      return ok;
    },
    load: opts.load,
    meta: opts.meta,
    isCancelled: (key) => session.isCancelled(m.requestId, key),
    flowTimeoutMs: ASSET_FLOW_IDLE_TIMEOUT_MS,
    onFlowTimeout: () => {
      session.cancel(m.requestId);
      if (opts.stats !== false) endAssetFlow(binding, m.requestId);
    },
  }).finally(() => { if (opts.stats !== false) endAssetFlow(binding, m.requestId); session.release(m.requestId); refreshAssetTransferStats(); drainAssetRequestQueue(binding); });
}

/** 玩家窗口按 world.media 的存储名来要文件；主持端只发这个 binding 被允许的 key。 */
export function onAssetRequest(m: Extract<AssetBody, { type: 'asset-request' }>, ref: PeerRef): void {
  if (transport.kind !== 'ws') return;
  const binding = bindingOf(ref);
  if (!binding) return;
  if (!hasPlayerBinding(binding)) return;
  const now = Date.now();
  const log = (assetRequestLog.get(binding) ?? []).filter((t) => now - t < 10_000);
  if (log.length >= 30) {
    // 配额拒绝也要登记 active：玩家 reset 的 cancel 能停掉这串 forbidden。
    beginAssetServe(m, binding, { load: async () => undefined, meta: () => undefined, stats: false });
    return;
  }
  log.push(now);
  assetRequestLog.set(binding, log);
  beginAssetServe(m, binding, {
    load: (key) => getRaw(key),
    // 不缓存 allow 表：world 一换，正在传的旧 key 下一块就停。
    meta: (key) => assetAllow.get(binding)?.get(key),
  });
}

/** 玩家 clear/unmount / 单个 key 超时时，别让主持端把几十 MB 发完。 */
export function onAssetCancel(m: Extract<AssetBody, { type: 'asset-cancel' }>, ref: PeerRef): void {
  if (transport.kind !== 'ws') return;
  const binding = bindingOf(ref);
  if (!binding) return;
  if (!hasPlayerBinding(binding)) return;
  clearQueuedAssetRequest(binding, m.requestId, m.key);
  const session = assetSessions.get(binding);
  if (!session?.cancel(m.requestId, m.key)) return; // 迟到/木马 cancel 不留垃圾
  cancelAssetFlow(binding, m.requestId, m.key);
}

/** 让玩家窗口弹出密码输入。 */
export function pushCodeRequest(pcId: string): void {
  const request = codeForPlayer(pcId);
  if (!request) return;
  for (const [binding, entry] of playerEntries()) {
    if (isSpectatorBinding(entry) || entry.pcId !== pcId || !transport.hasPeer(binding) || !sameContextWindow(entry)) continue;
    const msg: SyncMsg = { type: 'code-request', request, __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN };
    transport.sendToPeer(binding, msg);
  }
}

/** 密码裁定完了：玩家窗口收到反馈并收掉输入框。只发文字，不发密码和门锁内部数据。 */
export function pushCodeResult(pcId: string, id: string, text?: string): void {
  for (const [binding, entry] of playerEntries()) {
    if (isSpectatorBinding(entry) || entry.pcId !== pcId || !transport.hasPeer(binding) || !sameContextWindow(entry)) continue;
    const msg: SyncMsg = { type: 'code-result', id, ...(text ? { text } : {}), __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN };
    transport.sendToPeer(binding, msg);
  }
}

/** 玩家窗口发来的密码：只认绑定给「这条等待」的那扇窗。 */
export function onCodeSubmit(m: Extract<SyncMsg, { type: 'code-submit' }>, ref: PeerRef): void {
  const p = getUI().pendingCode;
  if (!p || p.id !== m.id) return;
  const binding = bindingOf(ref);
  const entry = binding ? playerEntry(binding) : undefined;
  if (!entry || isSpectatorBinding(entry) || entry.pcId !== p.pcId) return;
  if (!sameContextWindow(entry)) return;
  if (m.from !== SESSION) return;
  if (typeof m.code !== 'string' || !m.code) return;
  if (m.code.length > 256) return;
  if (p.code !== null) return;
  setUI({ pendingCode: { ...p, code: m.code } });
}

/** 开出判定后，直接把「轮到你了」推到对应玩家的窗口。 */
/** 这个角色有没有开着的玩家窗口：有就让他自己掷，没有就见证者代掷。 */
export function playerWindowFor(pcId: string, trialContext: string | null = getUI().trial ? worldContext() : null): boolean {
  for (const [binding, e] of playerEntries()) {
    if (isSpectatorBinding(e) || e.pcId !== pcId || !transport.hasPeer(binding)) continue;
    // 试玩窗口和真实窗口不能互相冒充：只认当前上下文的那个。
    if ((e.trialContext ?? null) === trialContext) return true;
  }
  return false;
}

export function pushJudgmentRequest(pcId: string): void {
  // 只发「要掷什么」，不发主持端内部的结算数据：
  // jump 里带着落点、摔伤档，推给玩家等于把结果提前告诉他；context 也不给玩家。
  for (const [binding, entry] of playerEntries()) {
    if (isSpectatorBinding(entry) || entry.pcId !== pcId || !transport.hasPeer(binding) || !sameContextWindow(entry)) continue;
    const p = pendingFor(pcId, entry.trialContext);
    if (!p) continue;
    const judgment = forPlayer(p);
    const msg: SyncMsg = { type: 'judge-request', judgment, __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN };
    transport.sendToPeer(binding, msg);
  }
}

/** 取消判定时把「别等了」推到那个玩家的窗口：不然他的骰盘会一直挂着，掷了也没人接。 */
export function pushJudgeCancel(pcId: string, judgmentId: string): void {
  for (const [binding, entry] of playerEntries()) {
    if (isSpectatorBinding(entry) || entry.pcId !== pcId || !transport.hasPeer(binding) || !sameContextWindow(entry)) continue;
    const msg: SyncMsg = { type: 'judge-cancel', id: judgmentId, __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN };
    transport.sendToPeer(binding, msg);
  }
}

/** 一笔判定走完了（玩家掷完广播 / 见证者代掷结算）：清掉主持端的等待状态，并让还在等这颗骰子的窗口收掉骰盘。 */
export function closePendingJudgment(): void {
  const p = getUI().pendingJudgment;
  if (!p) return;
  setUI({ pendingJudgment: null, judgmentResult: null });
  if (p.subjectId) pushJudgeCancel(p.subjectId, p.id);
}

/** 玩家窗口掷完，主持人这边收下来，等着确认广播。 */
/**
 * 玩家窗口发来的一句话：落到主持人这边的 world 里，等见证者接。
 * 发言人和地图都用主持人这边的绑定信息，不信玩家自报的身份。
 */
function onSay(m: Extract<SyncMsg, { type: 'say' }>, ref: PeerRef): void {
  const binding = bindingOf(ref);
  const p = binding ? playerEntry(binding) : undefined;
  if (!p || isSpectatorBinding(p)) return;
  const t = getUI().trial;
  if (!t) return;
  const pl = t.players.find((x) => x.pcId === p.pcId);
  if (!pl) return;
  say(m.text, m.targetTokenId, { pcId: p.pcId, tokenId: pl.tokenId, mapId: t.mapId, name: pl.name });
}

/** 试玩执行一步移动。trial 和 sync 互相 import，用注册回调避开直接依赖。
 * 返回动作结果而不是“有没有 msg”：转身、起跳确认、跳过去成功都可能有提示，
 * 不能把提示本身当成失败。 */
let trialMoveHandler: ((dx: number, dy: number) => TrialMoveSignal) | null = null;
export function registerTrialMove(fn: (dx: number, dy: number) => TrialMoveSignal): void { trialMoveHandler = fn; }

/** 正式带团的移动引擎由 liveMove.ts 注册；和试玩一样，用注册避开 sync ↔ 规则/动作的循环。 */
let liveMoveHandler: ((pcId: string, dx: number, dy: number) => MoveOutcome) | null = null;
export function registerLiveMove(fn: (pcId: string, dx: number, dy: number) => MoveOutcome): void { liveMoveHandler = fn; }

export type LiveMoveFlags = NonNullable<World['moveFlags']>;

/**
 * 正式带团里这个角色现在能不能走一格。
 * 这个判断同时给玩家载荷（moveFlags）和 onMove 的守卫用，两边不会各说一套。
 */
export function liveMoveFlagsFor(pcId: string): LiveMoveFlags {
  const ui = getUI();
  if (ui.trial) return { allowed: false, reason: '主持人正在试玩，先等结束' };
  if (ui.mode !== 'run') return { allowed: false, reason: '现在不是带团模式' };
  if (!ui.liveMove.enabled) return { allowed: false, reason: '主持人关闭了玩家移动' };
  if (ui.liveMove.paused.includes(pcId)) return { allowed: false, reason: '主持人暂停了你的移动', paused: true };
  if (ui.focus || ui.cast) return { allowed: false, reason: '现在请先看着，等这一步结算完再操作' };
  if (ui.pendingJudgment?.subjectId === pcId) return { allowed: false, reason: '先掷完这次判定' };
  if (ui.pendingCode?.pcId === pcId) return { allowed: false, reason: '先输入密码' };
  const w = getRealWorld();
  const m = w.maps.find((x) => x.id === w.playerMapId);
  if (!m) return { allowed: false, reason: '当前没有玩家地图' };
  const tokens = m.tokens.filter((t) => t.pcId === pcId);
  if (!tokens.length) return { allowed: false, reason: '你的棋子不在当前地图上' };
  if (tokens.length > 1) return { allowed: false, reason: '你在当前地图上有多个棋子，请让主持人指定' };
  const t = tokens[0];
  if (t.corpse) return { allowed: false, reason: '你已经是一具尸体，不能自己移动' };
  if (t.down) return { allowed: false, reason: '你处于昏厥，不能自己移动' };
  if (statusBlocksAction(t.status)) return { allowed: false, reason: `你处于「${t.status?.label ?? '状态'}」，不能自己移动` };
  if (t.stance === '躺' || t.stance === '趴') return { allowed: false, reason: `你正${t.stance}着，先让主持人处理起身/翻身` };
  return { allowed: true };
}

/** 线上房间开关：允许/禁止玩家自己移动。开关一变就立刻推一份 world，玩家端的按键提示跟着变。 */
export function setLiveMoveEnabled(enabled: boolean): void {
  const cur = getUI().liveMove;
  setUI({ liveMove: { ...cur, enabled } });
  send({ type: 'world', world: getWorld() });
}

/** 按角色暂停/恢复移动。按 pcId 记，重连后同一角色仍然保持暂停。 */
export function setLivePlayerPaused(pcId: string, paused: boolean): void {
  const cur = getUI().liveMove;
  const next = paused ? [...cur.paused.filter((x) => x !== pcId), pcId] : cur.paused.filter((x) => x !== pcId);
  setUI({ liveMove: { ...cur, paused: next } });
  send({ type: 'world', world: getWorld() });
}

/** 关房/换工程时把正式移动权限收干净，别把上一场的开关带到下一场。 */
export function resetLiveMove(): void {
  moveRates.clear();
  diceRates.clear();
  setUI({ liveMove: { enabled: false, paused: [] } });
}

function replyMove(
  binding: string, ok: boolean, msg: string, kind: TrialMoveSignal,
  extra: { id?: string; token?: MoveOutcome['token'] } = {},
): void {
  transport.sendToPeer(binding, {
    type: 'move-result', ok, msg, kind,
    ...(extra.id ? { id: extra.id } : {}),
    ...(extra.token ? { token: extra.token } : {}),
    __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN,
  });
}

/** 每个绑定每秒最多接这么多步；玩家端按住约 9 步/秒，留一点余量。 */
function allowMove(binding: string): boolean {
  const now = Date.now();
  const cur = moveRates.get(binding);
  if (!cur || now - cur.windowStart >= MOVE_RATE_WINDOW_MS) {
    moveRates.set(binding, { windowStart: now, count: 1 });
    return true;
  }
  if (cur.count >= MOVE_RATE_MAX) return false;
  cur.count++;
  return true;
}

/** 每个绑定每秒最多 10 次掷骰请求；正常点击远远用不到。 */
function allowDice(binding: string): boolean {
  const now = Date.now();
  const cur = diceRates.get(binding);
  if (!cur || now - cur.windowStart >= DICE_RATE_WINDOW_MS) {
    diceRates.set(binding, { windowStart: now, count: 1 });
    return true;
  }
  if (cur.count >= DICE_RATE_MAX) return false;
  cur.count++;
  return true;
}

/**
 * 玩家窗口按了方向键。
 * 身份用主持人这边的绑定反查，不信玩家自报；观众不认。
 * 试玩里只认当前玩家；正式带团里按角色自己的移动权限走，默认非战斗、不限步数。
 */
export function onMove(m: Extract<SyncMsg, { type: 'move' }>, ref: PeerRef): void {
  const binding = bindingOf(ref);
  if (!binding) return;
  const entry = playerEntry(binding);
  if (!entry || isSpectatorBinding(entry)) return;
  if (!Number.isInteger(m.dx) || !Number.isInteger(m.dy)) return;
  if (Math.abs(m.dx) + Math.abs(m.dy) !== 1) return; // 只认一格一步
  const id = typeof m.id === 'string' ? m.id : undefined;
  if (!allowMove(binding)) return replyMove(binding, false, '操作太快，稍等一下', 'failed', { id });
  const t = getUI().trial;
  if (t) {
    if (!trialMoveHandler) return;
    const pl = t.players[t.current];
    if (!pl || pl.pcId !== entry.pcId) return replyMove(binding, false, '现在不是你的回合', 'failed', { id });
    if (pl.paused) return replyMove(binding, false, '见证者暂停了你的操作', 'failed', { id });
    const outcome = trialMoveHandler(m.dx, m.dy);
    const msg = getUI().trial?.msg ?? '';
    // 转身、起跳确认、跳过去成功都不是失败；只有 failed 才弹红条。
    const ok = outcome === 'turn' || outcome === 'move' || outcome === 'prompt';
    replyMove(binding, ok, msg, outcome, { id });
    return;
  }
  // 正式带团：玩家只能动自己的棋子；能不能动统一由 liveMoveFlagsFor 判断。
  const flags = liveMoveFlagsFor(entry.pcId);
  if (!flags.allowed) return replyMove(binding, false, flags.reason ?? '现在不能移动', 'failed', { id });
  if (!liveMoveHandler) return replyMove(binding, false, '移动功能还没加载', 'failed', { id });
  const outcome = liveMoveHandler(entry.pcId, m.dx, m.dy);
  replyMove(binding, outcome.ok, outcome.msg, outcome.kind, { id, token: outcome.token });
}

/** 公开骰点：广播给正式玩家窗口；观众和试玩窗口不掺和。 */
export function broadcastDiceRecord(record: DiceRecord): void {
  for (const [binding, entry] of playerEntries()) {
    if (isSpectatorBinding(entry) || entry.trialContext || !sameContextWindow(entry)) continue;
    if (!transport.hasPeer(binding)) continue;
    transport.sendToPeer(binding, pack({ type: 'dice-result', record }));
  }
}

/** GM 在本机掷：主持端算，然后广播。 */
export function rollAsHost(request: DiceRequest): DiceRecord | null {
  const record = settleDice(request, 'gm');
  if (record) broadcastDiceRecord(record);
  return record;
}

/** 玩家点「掷骰/检定」：只允许结算自己的绑定角色，骰点由主持端生成。 */
export function onDiceRequest(m: Extract<SyncBody, { type: 'dice-request' }>, ref: PeerRef): void {
  const binding = bindingOf(ref);
  if (!binding) return;
  const entry = playerEntry(binding);
  if (!entry || isSpectatorBinding(entry) || entry.trialContext) return;
  if (!m.request || typeof m.request !== 'object') return;
  if (!allowDice(binding)) return;
  const record = settleDice(m.request, 'player', entry.pcId);
  if (record) broadcastDiceRecord(record);
}

export function onJudgeRoll(m: Extract<SyncMsg, { type: 'judge-roll' }>, ref: PeerRef): void {
  const p = getUI().pendingJudgment;
  if (!p || p.id !== m.id) return;
  // 这颗骰子必须来自绑给「判定角色」的那个窗口：别的玩家窗口、甚至别的标签页塞来的都不算。
  const binding = bindingOf(ref);
  if (!binding) return;
  const entry = playerEntry(binding);
  if (!entry || isSpectatorBinding(entry) || entry.pcId !== p.subjectId) return;
  // 也不能跨上下文：判定自己的上下文要对，来源窗口也得是同一类窗口——
  // 试玩窗口不能替真实判定掷，真实窗口也不能替试玩判定掷。
  if (p.context !== worldContext()) return;
  if (!sameContextWindow(entry)) return;
  // 这里以前只比一个 id：任何同源标签页（甚至 BroadcastChannel，source 是 null 会跳过来源检查）
  // 都能往待掷判定里塞一颗骰子，包括不可能的 D20=999。骰子是这个程序最核心的承诺，得验。
  if (m.from !== SESSION) return;
  if (!Number.isInteger(m.sides) || m.sides !== p.sides) return;
  if (!Number.isInteger(m.value) || m.value < 1 || m.value > m.sides) return;
  const maxValues = p.check?.attrs.length ?? (p.attack ? 1 : 2);
  if (m.values !== undefined) {
    if (!Array.isArray(m.values) || m.values.length > maxValues) return;
    if (m.values.some((v) => !Number.isInteger(v) || v < 1 || v > m.sides)) return;
    if (!m.values.includes(m.value)) return; // 采信值必须是掷出来的其中一颗
  }
  // 多属性判定必须把每个属性那颗都送齐；缺一颗别让它进结果、到结算才报错。
  if (p.check && (!m.values || m.values.length !== p.check.attrs.length)) return;
  // 百分骰的 tens/units 必须和采信值一致；D20 等别的骰面不能塞百分位字段。
  if (m.sides === 100) {
    if (m.tens == null || m.units == null
      || !Number.isInteger(m.tens) || m.tens < 0 || m.tens > 90 || m.tens % 10 !== 0
      || !Number.isInteger(m.units) || m.units < 0 || m.units > 9
      || ((m.tens + m.units) || 100) !== m.value) return;
  } else if (m.tens != null || m.units != null) return;
  setUI({
    judgmentResult: {
      judgmentId: m.id, title: m.title, sides: m.sides, value: m.value, values: m.values, tens: m.tens, units: m.units,
      material: m.material, seed: m.seed, rollId: m.rollId, byStandIn: false,
    },
  });
}

/** 玩家掷完：把结果送到见证者那边等他确认。 */
export function reportJudgmentRoll(body: Extract<SyncBody, { type: 'judge-roll' }>): void {
  send({ ...body });
}

/** 观众切换跟随角色：只接受当前工程里的观众绑定；目标必须在队伍里。 */
function onSpectate(m: Extract<SyncMsg, { type: 'spectate' }>, ref: PeerRef): void {
  const binding = bindingOf(ref);
  if (!binding) return;
  const entry = playerEntry(binding);
  if (!entry || !isSpectatorBinding(entry) || entry.context !== projectContext()) return;
  if (typeof m.pcId !== 'string' || !m.pcId) return;
  if (!getRealWorld().party.some((pc) => pc.id === m.pcId)) return;
  setSpectatorTarget(binding, m.pcId);
  pushSpectatorWorld(binding);
}

/** 只给一条观众绑定重推当前跟随角色的画面，不动其他玩家窗口。 */
function pushSpectatorWorld(binding: string): void {
  const entry = playerEntry(binding);
  if (!entry || !isSpectatorBinding(entry) || !transport.hasPeer(binding)) return;
  const w = getRealWorld();
  const target = viewerPcIdOf(entry) ?? w.party[0]?.id;
  if (!target || !w.party.some((pc) => pc.id === target)) return;
  const projected = playerWorld(w, w.playerMapId, target);
  setPlayerAssets(binding, projected, true);
  const name = w.party.find((pc) => pc.id === target)?.name;
  assetBindingNames.set(binding, name ? `观众 · ${name}` : '观众');
  refreshAssetTransferStats();
  transport.sendToPeer(binding, {
    type: 'world', world: projected,
    spectate: { roster: w.party.map((pc) => ({ id: pc.id, name: pc.name })), viewing: target },
    __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN,
  });
}

/** 订阅消息（两条路都听，按编号去重）。 */
export function listen(fn: (m: SyncMsg, source: MessageEventSource | null, from?: string | null) => void, _player = isPlayerEntry()) {
  return transport.onMessage((m, meta) => fn(m, meta.source, meta.from));
}

/**
 * 编辑器这边：
 * - 启动时先问一句会话标识有没有人在用（复制标签页），有就换新的；
 * - 别的编辑器来问、而且问的正是自己的标识，就回答"在用"；
 * - 只回应找自己的玩家窗口（没指定找谁的也回应），顺便记下它，之后直接 postMessage。
 */
export function listenAsEditor(onHello: () => void) {
  const off = transport.onMessage((m, meta) => {
    // 另一个编辑器实例在用同一个会话标识（复制了标签页）：不管消息来得多晚，都按"后打开的让"处理
    // 玩家窗口的 judge-roll 也带同一个 SESSION，但那是绑定窗口发的，不是复制出来的编辑器，得放行。
    // skill-decision / asset 也要放行：玩家点「同意/不同意」或要媒体时同源部署下玩家窗口的 sessionStorage 是主持人的副本，
    // 不排除它就会命中这个分支去 renewSession()，所有玩家窗口会永久掉线。
    const playerAsset = m.type === 'asset-request' || m.type === 'asset-cancel';
    if (!playerAsset && m.type !== 'hello' && m.type !== 'judge-roll' && m.type !== 'say' && m.type !== 'move'
      && m.type !== 'code-submit' && m.type !== 'skill-decision' && m.type !== 'spectate' && m.type !== 'dice-request'
      && m.from === SESSION && m.inst !== INST) {
      const iAmNewer = m.born < BORN || (m.born === BORN && m.inst < INST);
      if (iAmNewer) renewSession();
      else { send({ type: 'taken' }); onHello(); saveNow(); } // 我是原来那个：叫对方换号，重推一次世界（万一玩家窗口刚才收到了对方的），并重存一次自己的槽（万一对方存进来过）
      return;
    }
    if (m.type === 'claim' || m.type === 'taken' || m.type === 'alive') return;
    if (m.type === 'judge-roll') { onJudgeRoll(m, meta.from ?? meta.source); return; }
    if (m.type === 'dice-request') { onDiceRequest(m, meta.from ?? meta.source); return; }
    if (m.type === 'spectate') { onSpectate(m, meta.from ?? meta.source); return; }
    if (m.type === 'code-submit') { onCodeSubmit(m, meta.from ?? meta.source); return; }
    if (m.type === 'say') { onSay(m, meta.from ?? meta.source); return; }
    if (m.type === 'move') { onMove(m, meta.from ?? meta.source); return; }
    if (m.type === 'asset-request') { onAssetRequest(m, meta.from ?? meta.source); return; }
    if (m.type === 'asset-cancel') { onAssetCancel(m, meta.from ?? meta.source); return; }
    if (m.type !== 'hello' || (m.to && m.to !== SESSION)) return;
    const p = m.binding && playerEntry(m.binding);
    if (!p) return;
    // 线上房间的绑定由服务器和 onlineRoom 维护，没有本地 window 可绑。
    if (transport.kind !== 'ws' && !transport.bindPeer(m.binding!, meta.source)) return;
    onHello();
  });
  if (transport.hasBroadcast) { quietUntil = Date.now() + 250; send({ type: 'claim' }); }
  const beat = window.setInterval(() => send({ type: 'alive' }), 2000);
  return () => { off(); clearInterval(beat); };
}

/**
 * 玩家窗口这边：只接收绑定的那个编辑器的世界和播放。
 * 网址带会话和主持人创建的绑定凭据；不提供玩家端换角色或全队总览。
 * 一段时间没收到消息就再打个招呼（编辑器刷新过、只能走 postMessage 时靠这个重新连上）。
 */
export interface PlayerListenOptions { session?: string | null; binding?: string | null; online?: boolean }

export function listenAsPlayer(fn: (m: SyncMsg) => void, opts: PlayerListenOptions = {}) {
  const url = new URL(location.href);
  let bound = opts.online ? opts.session ?? null : opts.session ?? url.searchParams.get('session');
  const binding = opts.binding ?? url.searchParams.get('binding');
  // 只认一个编辑器实例：同一个会话标识出现第二个实例（复制了标签页、还没来得及换号）时不理它；
  // 只有原来那个实例安静了一阵（关了、刷新了），才改认新的实例
  let inst: string | null = null;
  let lastHeard = 0;
  const QUIET = 5000;
  if (!binding) return () => {};
  const off = transport.onMessage((m, meta) => {
    if (m.type !== 'world' && m.type !== 'world-patch' && m.type !== 'play' && m.type !== 'stop' && m.type !== 'clear' && m.type !== 'alive' && m.type !== 'judge-request' && m.type !== 'judge-cancel' && m.type !== 'code-request' && m.type !== 'code-result' && m.type !== 'move-result' && m.type !== 'asset-start' && m.type !== 'asset-chunk' && m.type !== 'asset-end' && m.type !== 'asset-fail') return;
    if (m.type !== 'alive' && meta.from !== 'host') return;
    // 线上第一份 world 到了才知道主持人的 SESSION；本地 URL 里已经钉死。
    if (bound && m.from !== bound) return;
    if (!bound) bound = m.from;
    // 线上房间只有一个主持连接；主持刷新后实例号会变，必须直接认新实例。
    // 本地窗口才需要防“复制标签页”的双编辑器。
    if (!opts.online && inst && m.inst !== inst) {
      if (Date.now() - lastHeard < QUIET) return; // 原来那个还活着：这是复制出来的，不认
      if (m.type !== 'world' && m.type !== 'clear') { send({ type: 'hello', binding: binding ?? undefined }, bound); return; } // 换认新实例：先请它推一整份世界，从世界开始认
    }
    inst = m.inst;
    lastHeard = Date.now();
    if (m.type !== 'alive') fn(m);
  });
  send({ type: 'hello', binding: binding ?? undefined }, bound ?? undefined);
  const beat = window.setInterval(() => {
    if (lastHeard && Date.now() - lastHeard > 10000) fn({ type: 'clear', __ts: 'ts-map', seq: rand(), from: bound ?? '', inst: INST, born: BORN });
    if (Date.now() - lastHeard > 10000 || !inst) send({ type: 'hello', binding: binding ?? undefined }, bound ?? undefined);
  }, 5000);
  return () => { off(); clearInterval(beat); };
}

/** focus / 技能发动状态变了要立刻推一次：玩家窗口靠它暂停（只能看不能动）。 */
export function pushFocus() {
  send({ type: 'world', world: getWorld() });
}

let timer: number | undefined;
/** 连续移动时攒着的最新世界；广播按固定间隔发，不能每来一次更新就把 100ms 往后推。 */
let pendingWorld: World | null = null;
let lastBroadcastAt = 0;
/** 100ms 一帧，既不会把每步都推一遍，也不会在连续按键时永远发不出去。 */
const BROADCAST_MIN_GAP_MS = 100;
let settleTimer: number | undefined;
let settleWorld: World | null = null;

/** 把棋子最后一帧的位置/朝向贴到玩家已有的 world 上；只给看得见这枚棋子的人。 */
function sendMovePatch(w: World, moves: MoveToken[]): void {
  for (const [binding, p] of playerEntries()) {
    if (p.trialContext || !transport.hasPeer(binding)) continue;
    const spectator = isSpectatorBinding(p);
    const target = spectator ? viewerPcIdOf(p) : p.pcId;
    if (!target) continue;
    const projected = projectedTokens.get(binding);
    if (!projected) continue;
    // 投影里的棋子是已经按这个人的视野筛过的；以前看不见的人这次也不发。
    if (projected.viewId && projected.viewId !== target) continue;
    const visible = moves.filter((mv) => projected.ids.has(mv.id));
    if (!visible.length) continue;
    transport.sendToPeer(binding, {
      type: 'world-patch', moves: visible,
      __ts: 'ts-map', seq: rand(), from: SESSION, inst: INST, born: BORN,
    });
  }
}

const MOVE_TOKEN_FIELDS = new Set(['x', 'y', 'subcell', 'facing']);
const sameRef = (a: unknown, b: unknown) => Object.is(a, b);

/** 地图上除了迷雾/记忆以外，玩家看得到的内容有没有变。 */
function mapStructureSame(a: World['maps'][number], b: World['maps'][number]): boolean {
  if (a.id !== b.id || a.name !== b.name || a.layer !== b.layer || a.floor !== b.floor
    || a.width !== b.width || a.height !== b.height || a.cellCm !== b.cellCm) return false;
  const refs = [
    a.wallSkin, a.cells, a.fineCells, a.d100, a.heights, a.rooms, a.roomCells,
    a.objects, a.materialCells, a.fineMaterials, a.groups, a.architecture,
    a.architectureFragments, a.slidingPuzzles, a.autoFog, a.spawn,
  ] as const;
  const other = [
    b.wallSkin, b.cells, b.fineCells, b.d100, b.heights, b.rooms, b.roomCells,
    b.objects, b.materialCells, b.fineMaterials, b.groups, b.architecture,
    b.architectureFragments, b.slidingPuzzles, b.autoFog, b.spawn,
  ] as const;
  return refs.every((v, i) => sameRef(v, other[i]));
}

const moveSnapshot = (t: World['maps'][number]['tokens'][number]): MoveToken => ({
  id: t.id, x: t.x, y: t.y,
  ...(t.subcell ? { subcell: { x: t.subcell.x, y: t.subcell.y } } : {}),
  ...(t.facing ? { facing: t.facing } : {}),
});

/**
 * 这次变化能不能只用 world-patch 表达。
 * 只允许棋子位置/朝向变；地形、物件、队伍、判定、观众名单等任何结构变化都返回 null，走完整 world。
 */
function movePatchOf(prev: World | null, next: World): MoveToken[] | null {
  if (!prev || getUI().trial) return null;
  if (prev.version !== next.version || prev.name !== next.name || prev.playerMapId !== next.playerMapId
    || prev.visionMode !== next.visionMode || prev.session !== next.session
    || !sameRef(prev.terrains, next.terrains) || !sameRef(prev.materials, next.materials)
    || !sameRef(prev.party, next.party) || !sameRef(prev.connections, next.connections)
    || !sameRef(prev.marks, next.marks) || !sameRef(prev.media, next.media)
    || !sameRef(prev.judgments, next.judgments) || !sameRef(prev.visionGroups, next.visionGroups)) return null;
  if (prev.maps.length !== next.maps.length) return null;
  const moves: MoveToken[] = [];
  for (const nm of next.maps) {
    const pm = prev.maps.find((m) => m.id === nm.id);
    if (!pm || !mapStructureSame(pm, nm)) return null;
    if (pm.tokens.length !== nm.tokens.length) return null;
    const oldTokens = new Map(pm.tokens.map((t) => [t.id, t]));
    for (const nt of nm.tokens) {
      const ot = oldTokens.get(nt.id);
      if (!ot) return null;
      // 除了 x/y/subcell/facing，任何字段变了都说明不只是走路（HP、状态、名字、立绘……）。
      const keys = new Set([...Object.keys(ot), ...Object.keys(nt)]);
      for (const key of keys) {
        if (MOVE_TOKEN_FIELDS.has(key)) continue;
        if (!sameRef((ot as unknown as Record<string, unknown>)[key], (nt as unknown as Record<string, unknown>)[key])) return null;
      }
      if (ot.x !== nt.x || ot.y !== nt.y || ot.facing !== nt.facing
        || (ot.subcell?.x ?? null) !== (nt.subcell?.x ?? null)
        || (ot.subcell?.y ?? null) !== (nt.subcell?.y ?? null)) {
        moves.push(moveSnapshot(nt));
      }
    }
  }
  return moves.length ? moves : null;
}

function clearSettleTimer(): void {
  if (settleTimer === undefined) return;
  window.clearTimeout(settleTimer);
  settleTimer = undefined;
  settleWorld = null;
}

/** 移动期间每 1s 补一份完整 world，把迷雾、记忆、其他角色和线索补齐。 */
function scheduleSettleWorld(w: World): void {
  settleWorld = w;
  if (settleTimer !== undefined) return; // 连续移动时也有固定节奏，不无限往后推
  settleTimer = window.setTimeout(() => {
    settleTimer = undefined;
    const out = settleWorld;
    settleWorld = null;
    if (!out) return;
    lastBroadcastWorld = out;
    send({ type: 'world', world: out });
  }, MOVE_SETTLE_MS);
}

function flushBroadcast(): void {
  timer = undefined;
  const next = pendingWorld;
  pendingWorld = null;
  if (!next) return;
  lastBroadcastAt = Date.now();
  const moves = movePatchOf(lastBroadcastWorld, next);
  if (moves) {
    sendMovePatch(next, moves);
    lastBroadcastWorld = next;
    scheduleSettleWorld(next);
    return;
  }
  clearSettleTimer();
  lastBroadcastWorld = next;
  send({ type: 'world', world: next });
}

export function broadcastWorld(w: World) {
  // 原来的写法是纯 debounce：按住方向键时每 30ms 一次更新会把定时器不断往后推，
  // 60ms 永远到不了，玩家松手后才看到一次大跳。这里改成 leading + throttled trailing。
  pendingWorld = w;
  if (timer !== undefined) return;
  const wait = Math.max(0, BROADCAST_MIN_GAP_MS - (Date.now() - lastBroadcastAt));
  timer = window.setTimeout(flushBroadcast, wait);
}

/** 换工程/关房时把还没发出去的那份旧世界扔掉，别把上一场的位置推给下一场。 */
export function resetBroadcastWorld(): void {
  if (timer !== undefined) window.clearTimeout(timer);
  timer = undefined;
  clearSettleTimer();
  pendingWorld = null;
  lastBroadcastWorld = null;
  lastBroadcastAt = 0;
}
