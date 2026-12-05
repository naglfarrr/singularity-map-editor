// 主站（tts-mono / Singularity）的最小客户端。
//
// 只做三件事：
//   1. 用 PAT 读角色卡、余额、创伤；
//   2. 用约定空模组 O-000 建场次，并把参与角色挂进去；
//   3. 把本场收支/创伤写回主站，返回主站 ID 和版本供本地镜像。
//
// 这里不碰 world。PAT 只放 sessionStorage，绝不进存档、邀请或日志。
import type { ExternalSessionRef, PC, PublicSkill, TraumaInstance } from '../core/types';
import { uid } from '../core/util';

/** 和 tts-mono 的 DEFAULT_MODULE_CODE 对齐；创建场次时按 code 找 moduleId。 */
export const DEFAULT_MODULE_CODE = 'O-000';

const API_KEY = 'singularity.apiBase';
const TOKEN_KEY = 'singularity.pat';

export interface SingularityConfig {
  baseUrl: string;
  token: string;
}

export class SingularityError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'SingularityError';
    this.status = status;
  }
}

function storageGet(storage: Storage | undefined, key: string): string {
  try { return storage?.getItem(key) ?? ''; } catch { return ''; }
}

function storageSet(storage: Storage | undefined, key: string, value: string): void {
  try {
    if (value) storage?.setItem(key, value);
    else storage?.removeItem(key);
  } catch { /* 隐私模式 / 沙箱里不持久化 */ }
}

/** 只用于弹窗回填；凭据仍然只存在 sessionStorage。 */
export function storedConfig(): SingularityConfig {
  return {
    baseUrl: storageGet(typeof localStorage === 'undefined' ? undefined : localStorage, API_KEY),
    token: storageGet(typeof sessionStorage === 'undefined' ? undefined : sessionStorage, TOKEN_KEY),
  };
}

export function saveConfig(config: SingularityConfig): void {
  storageSet(typeof localStorage === 'undefined' ? undefined : localStorage, API_KEY, config.baseUrl.trim().replace(/\/+$/, ''));
  storageSet(typeof sessionStorage === 'undefined' ? undefined : sessionStorage, TOKEN_KEY, config.token.trim());
}

export function readConfig(): SingularityConfig | null {
  const config = storedConfig();
  const baseUrl = normalizeBase(config.baseUrl);
  const token = config.token.trim();
  return baseUrl && token ? { baseUrl, token } : null;
}

export function normalizeBase(raw: string): string {
  let base = raw.trim().replace(/\/+$/, '');
  if (!base) return '';
  // 让“只填站点根地址”也能用；已经带 /api 的不重复加。
  if (!/\/api$/.test(base)) base += '/api';
  return base;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const config = readConfig();
  if (!config) throw new SingularityError('还没有配置主站地址和 PAT');
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${config.token}`);
  headers.set('Accept', 'application/json');
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  let response: Response;
  try {
    response = await fetch(config.baseUrl + path, { ...init, headers });
  } catch (error) {
    throw new SingularityError(`连不上主站：${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  let payload: unknown = undefined;
  if (text) {
    try { payload = JSON.parse(text); } catch { payload = text; }
  }
  if (!response.ok) {
    const message = payload && typeof payload === 'object' && 'error' in payload
      ? String((payload as { error?: unknown }).error ?? '')
      : '';
    throw new SingularityError(
      message || (response.status === 401 ? 'PAT 无效或已过期' : response.status === 403 ? '这个账号没有权限' : `主站接口失败（${response.status}）`),
      response.status,
    );
  }
  return payload as T;
}

/** tts-mono 导入接口返回的公开技能快照；`comment/effects` 保留但默认不显示。 */
export interface RemoteSkill {
  id: string;
  name?: string | null;
  orientation?: string | null;
  tags?: string[] | null;
  summary?: string | null;
  detail?: string | null;
  judge?: string | null;
  meCost?: string | null;
  range?: string | null;
  target?: string | null;
  delay?: string | null;
  duration?: string | null;
  enhancement?: string | null;
  actions?: string[] | null;
  comment?: string | null;
  effects?: Record<string, unknown> | null;
}
export interface RemoteTrauma {
  id: string;
  definitionId: string | null;
  definitionVersion: number | null;
  description: string;
  status: TraumaInstance['status'];
  acquiredSessionId?: string | null;
  acquiredAt: string;
  acquiredReason: string;
  healedSessionId?: string | null;
  healedAt?: string | null;
  healingReason?: string | null;
}
export interface RemoteCard {
  id: string;
  playerId: string;
  playerName?: string | null;
  name: string;
  pathwayName?: string | null;
  sequenceName?: string | null;
  hp?: number | null;
  me?: number | null;
  gender?: string | null;
  str?: number | null;
  agi?: number | null;
  wil?: number | null;
  will?: number | null;
  obs?: number | null;
  wis?: number | null;
  cha?: number | null;
  /** 兼容少数旧接口命名。 */
  dex?: number | null;
  int?: number | null;
  skills?: RemoteSkill[] | null;
  /** 背景故事；按房间规则公开。 */
  story?: string | null;
  /** 等级 / 序列等级，用于小队卡展示。 */
  level?: number | null;
  /** 主站头像文件 id；fork 用 `/storage/files/:guid` 显示。 */
  avatarGuid?: string | null;
  /** 生活技能快照。 */
  lifeSkill?: { title?: string | null; description?: string | null; effects?: Record<string, unknown> | null } | null;
  version: number;
  credits?: number;
  traumas?: RemoteTrauma[];
}
export interface RemoteCreditState {
  credits: number;
  version: number;
  entries: unknown[];
  nextCursor?: number | null;
}
export interface RemoteTraumaState {
  cards: { id: string; name: string; version: number; eligible: boolean }[];
  traumas: RemoteTrauma[];
  history?: unknown[];
}
export interface RemoteSessionCard {
  id: string;
  name: string;
  credits: number;
  version: number;
  eligible: boolean;
}
export interface RemoteSessionState {
  sessionVersion: number;
  sessionStatus: 'scheduled' | 'completed' | 'cancelled';
  cards: RemoteSessionCard[];
  entries: unknown[];
}
export interface RemoteModule { id: string; name: string; code: string }

export interface RemoteCardBundle {
  card: RemoteCard;
  credits: RemoteCreditState;
  traumas: RemoteTraumaState;
}

/** GM 优先；非 GM 退回自己的角色列表。返回的 role 决定能不能记账。 */
export async function loadCards(): Promise<{ role: 'gm' | 'player'; cards: RemoteCard[] }> {
  try {
    const cards = await request<RemoteCard[]>('/gm/characters');
    return { role: 'gm', cards };
  } catch (error) {
    if (error instanceof SingularityError && error.status === 403) {
      const cards = await request<RemoteCard[]>('/player/characters');
      return { role: 'player', cards };
    }
    throw error;
  }
}

/** 详情接口优先 `/import`；旧版主站没有这条路由时退回已有的单角色详情，导入不会因此失败。 */
async function fetchCharacterDetail(paths: string[]): Promise<RemoteCard> {
  let last: unknown;
  for (const path of paths) {
    try { return await request<RemoteCard>(path); }
    catch (error) {
      last = error;
      if (!(error instanceof SingularityError && error.status === 404)) throw error;
    }
  }
  throw last;
}

export async function getCharacterBundle(card: RemoteCard, role: 'gm' | 'player'): Promise<RemoteCardBundle> {
  const prefix = role === 'gm' ? '/gm' : '/player';
  const id = encodeURIComponent(card.id);
  // 列表接口只有摘要；导入时再拉一次完整角色，保证技能文本/背景故事是这一刻的快照。
  const detailPaths = role === 'gm'
    ? [`${prefix}/characters/${id}/import`, `${prefix}/characters/${id}`]
    : [`${prefix}/characters/${id}`];
  const [detail, credits, traumas] = await Promise.all([
    fetchCharacterDetail(detailPaths),
    request<RemoteCreditState>(`${prefix}/characters/${id}/credits`),
    request<RemoteTraumaState>(`${prefix}/characters/${id}/traumas`),
  ]);
  return { card: detail, credits, traumas };
}

function epoch(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
}

function sexOf(gender: string | null | undefined): PC['sex'] {
  if (gender === 'male') return '男';
  if (gender === 'female') return '女';
  return '其他';
}

function localTraumas(traumas: RemoteTrauma[]): TraumaInstance[] {
  return traumas.map((t) => {
    const acquiredAt = epoch(t.acquiredAt) ?? 0;
    const healedAt = epoch(t.healedAt);
    return {
      id: t.id,
      definitionId: t.definitionId ?? null,
      definitionVersion: t.definitionVersion ?? null,
      description: t.description,
      status: t.status,
      acquiredSessionId: t.acquiredSessionId ?? null,
      acquiredAt,
      acquiredReason: t.acquiredReason,
      healedSessionId: t.healedSessionId ?? null,
      healedAt,
      healingReason: t.healingReason ?? null,
    };
  });
}

function sequenceNumber(name: string | null | undefined): number {
  const match = /(\d+)/.exec(name ?? '');
  return match ? Number(match[1]) : 0;
}

function skillMe(value: string | null | undefined): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : 1;
}

/** 主站公开技能 → 玩家端快照。缺字段的旧列表卡不生成快照，继续回退本地技能库。 */
function publicSkillOf(skill: RemoteSkill, card: RemoteCard): PublicSkill {
  const summary = skill.summary ?? '';
  const detail = skill.detail ?? '';
  return {
    id: skill.id,
    name: skill.name ?? skill.id,
    pathway: card.pathwayName ?? '通用',
    group: skill.tags?.[0] ?? skill.orientation ?? '通用',
    sequence: sequenceNumber(card.sequenceName),
    desc: summary || detail,
    me: skillMe(skill.meCost),
    orientation: skill.orientation ?? undefined,
    tags: skill.tags ?? undefined,
    summary: summary || undefined,
    detail: detail || undefined,
    judge: skill.judge ?? undefined,
    range: skill.range ?? undefined,
    target: skill.target ?? undefined,
    delay: skill.delay ?? undefined,
    duration: skill.duration ?? undefined,
    enhancement: skill.enhancement ?? undefined,
    actions: skill.actions ?? undefined,
    comment: skill.comment ?? undefined,
    effects: skill.effects ?? undefined,
  };
}

function remoteAvatarUrl(guid: string | null | undefined): string | undefined {
  if (!guid) return undefined;
  const base = normalizeBase(storedConfig().baseUrl);
  return base ? `${base}/storage/files/${encodeURIComponent(guid)}` : undefined;
}

/** 主站卡 → fork PC。保留主站角色 UUID 和玩家 UUID，PC.id 仍是本地 ID。 */
export function mapRemoteCard(
  bundle: RemoteCardBundle,
  color: string,
  now = Date.now(),
): PC {
  const { card, credits, traumas } = bundle;
  const attributes = {
    力量: card.str ?? 0,
    敏捷: card.agi ?? card.dex ?? 0,
    意志: card.wil ?? card.will ?? 0,
    观察: card.obs ?? 0,
    智慧: card.wis ?? card.int ?? 0,
    魅力: card.cha ?? 0,
  };
  const skills = card.skills ?? [];
  // 只有完整导入接口才带说明文本；旧摘要接口的 {id} 不覆盖本地技能库。
  const skillCards = skills.some((s) => !!(s.name || s.summary || s.detail))
    ? skills.map((s) => publicSkillOf(s, card))
    : undefined;
  return {
    id: uid(),
    name: card.name,
    color,
    tags: [card.pathwayName, card.sequenceName].filter((x): x is string => !!x),
    sex: sexOf(card.gender),
    skills: skills.map((s) => s.id),
    skillCards,
    pathway: card.pathwayName ?? undefined,
    story: card.story ?? undefined,
    level: card.level ?? undefined,
    avatarGuid: card.avatarGuid ?? undefined,
    lifeSkill: card.lifeSkill
      ? {
          title: card.lifeSkill.title ?? '',
          description: card.lifeSkill.description ?? '',
          effects: card.lifeSkill.effects ?? undefined,
        }
      : undefined,
    avatar: remoteAvatarUrl(card.avatarGuid),
    hp: card.hp ?? 0,
    hpMax: card.hp ?? 0,
    me: card.me ?? 0,
    meMax: card.me ?? 0,
    attributes,
    credits: credits.credits,
    ledgerVersion: 0,
    traumas: localTraumas(traumas.traumas),
    source: {
      provider: 'singularity',
      characterId: card.id,
      playerId: card.playerId,
      version: card.version,
      fetchedAt: now,
    },
  };
}

export async function refreshPcFromMain(pc: PC): Promise<{ credits: number; traumas: TraumaInstance[]; version: number }> {
  if (!pc.source) throw new SingularityError('这个角色不是从主站导入的');
  const role = await requireGm();
  const bundle = await getCharacterBundle(
    { id: pc.source.characterId, playerId: pc.source.playerId, name: pc.name, version: pc.source.version },
    role,
  );
  return {
    credits: bundle.credits.credits,
    traumas: localTraumas(bundle.traumas.traumas),
    version: bundle.credits.version,
  };
}

async function requireGm(): Promise<'gm'> {
  const { role } = await loadCards();
  if (role !== 'gm') throw new SingularityError('同步记账需要 GM 账号');
  return 'gm';
}

export async function defaultModuleId(): Promise<string> {
  const modules = await request<RemoteModule[]>('/gm/play-sessions/options/modules');
  const module = modules.find((m) => m.code === DEFAULT_MODULE_CODE || m.id === DEFAULT_MODULE_CODE);
  if (!module) throw new SingularityError(`主站没有启用约定空模组 ${DEFAULT_MODULE_CODE}`);
  return module.id;
}

/** 当前 GM 的待进行场次，用于排查是否已经建过。 */
export async function listScheduledSessions(): Promise<{ id: string; title?: string; status: string }[]> {
  return request('/gm/play-sessions?status=scheduled');
}

export async function getSessionState(sessionId: string): Promise<RemoteSessionState> {
  return request<RemoteSessionState>(`/gm/play-sessions/${encodeURIComponent(sessionId)}/credits`);
}

export async function createSession(title: string): Promise<string> {
  const moduleId = await defaultModuleId();
  const created = await request<{ id: string }>('/gm/play-sessions', {
    method: 'POST',
    body: JSON.stringify({ moduleId, title }),
  });
  if (!created?.id) throw new SingularityError('主站建场次没有返回 id');
  return created.id;
}

export async function addSessionParticipant(sessionId: string, playerId: string): Promise<void> {
  await request(`/gm/play-sessions/${encodeURIComponent(sessionId)}/participants/${encodeURIComponent(playerId)}`, { method: 'PUT' });
}

export async function assignSessionCharacter(sessionId: string, playerId: string, characterId: string): Promise<void> {
  await request(`/gm/play-sessions/${encodeURIComponent(sessionId)}/participants/${encodeURIComponent(playerId)}/character`, {
    method: 'PUT',
    body: JSON.stringify({ characterId }),
  });
}

export async function bindSessionCharacters(sessionId: string, pcs: PC[]): Promise<RemoteSessionState> {
  const players = new Set<string>();
  for (const pc of pcs) {
    if (!pc.source) continue;
    if (players.has(pc.source.playerId)) throw new SingularityError('同一玩家在同一场只能有一个 PC');
    players.add(pc.source.playerId);
    await addSessionParticipant(sessionId, pc.source.playerId);
    await assignSessionCharacter(sessionId, pc.source.playerId, pc.source.characterId);
  }
  return getSessionState(sessionId);
}

/** 建主站场次并挂好参与角色；失败时尽量取消刚建的空场。 */
export async function startMainSession(title: string, pcs: PC[]): Promise<ExternalSessionRef> {
  if (!pcs.length) throw new SingularityError('没有可同步的角色');
  await requireGm();
  const sessionId = await createSession(title);
  try {
    const state = await bindSessionCharacters(sessionId, pcs);
    return { provider: 'singularity', sessionId, version: state.sessionVersion };
  } catch (error) {
    await finishMainSession(sessionId, 'cancelled').catch(() => undefined);
    throw error;
  }
}

export async function finishMainSession(sessionId: string, status: 'completed' | 'cancelled'): Promise<void> {
  await request(`/gm/play-sessions/${encodeURIComponent(sessionId)}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  });
}

/** 往已有主站场次追加一个角色；用于开场后追加 PC。 */
interface RemoteSessionDetail {
  id: string;
  status: 'scheduled' | 'completed' | 'cancelled';
  participants: Array<{ playerId: string; characterId: string | null }>;
}

async function getRemoteSessionDetail(sessionId: string): Promise<RemoteSessionDetail> {
  return request<RemoteSessionDetail>(`/gm/play-sessions/${encodeURIComponent(sessionId)}`);
}

export async function addPcToMainSession(pc: PC, sessionId: string): Promise<number> {
  if (!pc.source) throw new SingularityError('这个角色没有主站来源');
  await requireGm();
  const detail = await getRemoteSessionDetail(sessionId);
  if (detail.status === 'cancelled') throw new SingularityError('主站场次已取消，不能追加角色');
  const seated = detail.participants.find((p) => p.playerId === pc.source!.playerId);
  if (seated?.characterId && seated.characterId !== pc.source.characterId)
    throw new SingularityError('这个玩家在本场已经有角色，同一场只能有一个 PC');

  const state = await getSessionState(sessionId);
  const existing = state.cards.find((c) => c.id === pc.source!.characterId && c.eligible);
  if (existing) return state.sessionVersion;
  if (!seated) await addSessionParticipant(sessionId, pc.source.playerId);
  await assignSessionCharacter(sessionId, pc.source.playerId, pc.source.characterId);
  const after = await getSessionState(sessionId);
  return after.sessionVersion;
}

/** 主站要求命令号是 UUID；fork 的 uid() 只有 8 位，不能直接拿去用。 */
export function newCommandId(): string {
  try { return crypto.randomUUID(); } catch { return uid(); }
}

export interface RemoteEntryResult {
  entryId: string;
  credits: number;
  version: number;
  /** 记账前主站余额；客户端从场次快照/角色账本带回来，供本地核对。 */
  before: number;
}

export async function postSessionCredit(input: {
  pc: PC;
  sessionId: string;
  kind: 'income' | 'expense';
  amount: number;
  reason: string;
  commandId?: string;
  occurredAt?: number;
}): Promise<RemoteEntryResult> {
  if (!input.pc.source) throw new SingularityError('这个角色没有主站来源');
  const state = await getSessionState(input.sessionId);
  if (state.sessionStatus === 'cancelled') throw new SingularityError('主站场次已取消，不能记新账');
  const card = state.cards.find((c) => c.id === input.pc.source!.characterId);
  if (!card?.eligible) throw new SingularityError('这个角色不在主站本场参与名单里');
  const result = await request<Omit<RemoteEntryResult, 'before'>>(`/gm/play-sessions/${encodeURIComponent(input.sessionId)}/credits`, {
    method: 'POST',
    body: JSON.stringify({
      commandId: input.commandId ?? newCommandId(),
      characterId: input.pc.source.characterId,
      expectedVersion: card.version,
      expectedSessionVersion: state.sessionVersion,
      kind: input.kind,
      amount: input.amount,
      reason: input.reason,
      occurredAt: new Date(input.occurredAt ?? Date.now()).toISOString(),
    }),
  });
  return { ...result, before: card.credits };
}

export async function reverseSessionCredit(input: {
  pc: PC;
  remoteEntryId: string;
  reason: string;
  commandId?: string;
  occurredAt?: number;
}): Promise<RemoteEntryResult> {
  if (!input.pc.source) throw new SingularityError('这个角色没有主站来源');
  const current = await request<RemoteCreditState>(`/gm/characters/${encodeURIComponent(input.pc.source.characterId)}/credits`);
  const result = await request<Omit<RemoteEntryResult, 'before'>>('/gm/credit-entries/reverse', {
    method: 'POST',
    body: JSON.stringify({
      commandId: input.commandId ?? newCommandId(),
      characterId: input.pc.source.characterId,
      expectedVersion: current.version,
      entryId: input.remoteEntryId,
      reason: input.reason,
      occurredAt: new Date(input.occurredAt ?? Date.now()).toISOString(),
    }),
  });
  return { ...result, before: current.credits };
}

export interface RemoteTraumaResult {
  traumaId: string;
  definitionId?: string;
  version: number;
}

export async function acquireSessionTrauma(input: {
  pc: PC;
  sessionId: string;
  description: string;
  reason: string;
  commandId?: string;
  occurredAt?: number;
}): Promise<RemoteTraumaResult> {
  if (!input.pc.source) throw new SingularityError('这个角色没有主站来源');
  const state = await getSessionState(input.sessionId);
  if (state.sessionStatus === 'cancelled') throw new SingularityError('主站场次已取消，不能记新创伤');
  const card = state.cards.find((c) => c.id === input.pc.source!.characterId);
  if (!card?.eligible) throw new SingularityError('这个角色不在主站本场参与名单里');
  return request<RemoteTraumaResult>(`/gm/play-sessions/${encodeURIComponent(input.sessionId)}/traumas`, {
    method: 'POST',
    body: JSON.stringify({
      commandId: input.commandId ?? newCommandId(),
      characterId: input.pc.source.characterId,
      expectedVersion: card.version,
      expectedSessionVersion: state.sessionVersion,
      reason: input.reason,
      occurredAt: new Date(input.occurredAt ?? Date.now()).toISOString(),
      definition: { mode: 'new', description: input.description },
    }),
  });
}

export async function healSessionTrauma(input: {
  pc: PC;
  sessionId: string;
  traumaId: string;
  reason: string;
  commandId?: string;
  occurredAt?: number;
}): Promise<RemoteTraumaResult> {
  if (!input.pc.source) throw new SingularityError('这个角色没有主站来源');
  const state = await getSessionState(input.sessionId);
  const card = state.cards.find((c) => c.id === input.pc.source!.characterId);
  if (!card?.eligible) throw new SingularityError('这个角色不在主站本场参与名单里');
  return request<RemoteTraumaResult>(`/gm/play-sessions/${encodeURIComponent(input.sessionId)}/traumas/heal`, {
    method: 'POST',
    body: JSON.stringify({
      commandId: input.commandId ?? newCommandId(),
      characterId: input.pc.source.characterId,
      traumaId: input.traumaId,
      expectedVersion: card.version,
      expectedSessionVersion: state.sessionVersion,
      reason: input.reason,
      occurredAt: new Date(input.occurredAt ?? Date.now()).toISOString(),
    }),
  });
}

export async function correctTrauma(input: {
  pc: PC;
  traumaId: string;
  action: 'void' | 'restore';
  reason: string;
  commandId?: string;
  occurredAt?: number;
}): Promise<RemoteTraumaResult> {
  if (!input.pc.source) throw new SingularityError('这个角色没有主站来源');
  const traumas = await request<RemoteTraumaState>(`/gm/characters/${encodeURIComponent(input.pc.source.characterId)}/traumas`);
  return request<RemoteTraumaResult>('/gm/traumas/correct', {
    method: 'POST',
    body: JSON.stringify({
      commandId: input.commandId ?? newCommandId(),
      characterId: input.pc.source.characterId,
      traumaId: input.traumaId,
      action: input.action,
      expectedVersion: traumas.cards[0]?.version ?? input.pc.source.version,
      reason: input.reason,
      occurredAt: new Date(input.occurredAt ?? Date.now()).toISOString(),
    }),
  });
}


