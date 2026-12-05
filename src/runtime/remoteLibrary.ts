// 远程素材库：CDN 上的 library.json（不可变对象 + 版本化目录）。
// 这里只做「读目录、转成本地 MediaMeta」；上传由 scripts/library.mjs 负责。
// 目录里每条素材都带内容哈希和不可变 URL，引用进工程后就是快照，不会跟着目录更新而变。
import type { MediaMeta, MediaRole, ObjectPrefab } from '../core/types';
import { isTextureRotation } from '../core/texture';
import { normalizeCategory } from '../core/util';
import { prefabUsedMediaIds } from './prefabMedia';

export const REMOTE_LIBRARY_URL_KEY = 'ts-remote-library-url';
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/i;
const ROLES = new Set<MediaRole>(['top', 'front', 'shadow', 'wall', 'floor', 'token']);
const KINDS = new Set(['ts-prefab-library', 'ts-remote-library', 'singularity-library']);
const MAX_MEDIA = 20_000;
const MAX_PREFABS = 5_000;

export interface RemoteMediaEntry {
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  /** 已解析成绝对地址；相对地址会按目录的 baseUrl 补全。 */
  url: string;
  role?: MediaRole;
  w?: number;
  h?: number;
  category?: string;
  author?: string;
  license?: string;
}

export interface RemoteCatalog {
  kind: string;
  version: number;
  /** 目录的基准地址（可选）：manifest 里的相对路径按它补全。 */
  baseUrl?: string;
  exportedAt?: number;
  media: RemoteMediaEntry[];
  prefabs: ObjectPrefab[];
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const asText = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined;
const asNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

function absoluteUrl(raw: unknown, base?: string): string | undefined {
  const text = asText(raw, 2048);
  if (!text) return undefined;
  try {
    const url = new URL(text, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url.toString();
  } catch { return undefined; }
}

function cleanPrefab(v: unknown): ObjectPrefab | null {
  if (!isRecord(v)) return null;
  const id = asText(v.id, 64);
  const name = asText(v.name, 120);
  const w = asNum(v.w);
  const h = asNum(v.h);
  const height = asNum(v.height);
  if (!id || !SAFE_ID.test(id) || !name || !w || !h || height === undefined) return null;
  if (w < 1 || h < 1 || w > 200 || h > 200 || height < 0) return null;
  const p = { ...v } as unknown as ObjectPrefab;
  p.id = id;
  p.name = name;
  p.w = Math.round(w);
  p.h = Math.round(h);
  p.height = height;
  if (typeof p.icon !== 'string') p.icon = '';
  if (typeof p.color !== 'string') p.color = '#7a8190';
  if (p.thumbMediaId !== undefined && (typeof p.thumbMediaId !== 'string' || !SAFE_ID.test(p.thumbMediaId))) return null;
  if (p.texture && (typeof p.texture.mediaId !== 'string' || !SAFE_ID.test(p.texture.mediaId))) return null;
  if (p.texture?.frontMediaId && !SAFE_ID.test(p.texture.frontMediaId)) return null;
  if (p.texture?.rotate !== undefined && !isTextureRotation(p.texture.rotate)) return null;
  if (p.texture?.flipX !== undefined && typeof p.texture.flipX !== 'boolean') return null;
  if (p.texture?.topMissing !== undefined && typeof p.texture.topMissing !== 'boolean') return null;
  if (p.shadow?.mediaId && !SAFE_ID.test(p.shadow.mediaId)) return null;
  const cat = normalizeCategory(typeof p.category === 'string' ? p.category : undefined);
  if (cat) p.category = cat; else delete p.category;
  return p;
}

function cleanMedia(v: unknown, base?: string): RemoteMediaEntry | null {
  if (!isRecord(v)) return null;
  const id = asText(v.id, 64);
  const name = asText(v.name, 200);
  const mime = asText(v.mime, 100);
  const size = asNum(v.size);
  const nested = isRecord(v.remote) ? v.remote : undefined;
  const sha256 = asText(v.sha256 ?? nested?.sha256, 64);
  const url = absoluteUrl(v.url ?? nested?.url, base);
  if (!id || !SAFE_ID.test(id) || !name || !mime || size === undefined || size < 0 || !sha256 || !SHA256.test(sha256) || !url) return null;
  const role = typeof v.role === 'string' && ROLES.has(v.role as MediaRole) ? v.role as MediaRole : undefined;
  const w = asNum(v.w);
  const h = asNum(v.h);
  const category = normalizeCategory(typeof v.category === 'string' ? v.category : undefined);
  const author = asText(v.author, 120);
  const license = asText(v.license, 80);
  return {
    id, name, mime, size, sha256: sha256.toLowerCase(), url,
    ...(role ? { role } : {}),
    ...(w && w > 0 ? { w: Math.round(w) } : {}),
    ...(h && h > 0 ? { h: Math.round(h) } : {}),
    ...(category ? { category } : {}),
    ...(author ? { author } : {}),
    ...(license ? { license } : {}),
  };
}

/** 把 CDN 上的 library.json 解析成可用的远程目录；坏条目跳过，不整页失败。 */
export function parseRemoteCatalog(input: unknown, catalogUrl?: string): RemoteCatalog {
  if (!isRecord(input)) throw new Error('远程库不是对象');
  const kind = asText(input.kind, 64);
  if (!kind || !KINDS.has(kind)) throw new Error('不是这个编辑器的远程素材库目录');
  const version = asNum(input.version);
  if (version !== 1) throw new Error('远程素材库版本不认识');
  const base = absoluteUrl(input.baseUrl, catalogUrl) ?? (catalogUrl ? absoluteUrl('/', catalogUrl) : undefined);
  const mediaMap = new Map<string, RemoteMediaEntry>();
  if (Array.isArray(input.media)) {
    for (const m of input.media.slice(0, MAX_MEDIA)) {
      const clean = cleanMedia(m, base);
      if (clean && !mediaMap.has(clean.id)) mediaMap.set(clean.id, clean);
    }
  }
  const prefabMap = new Map<string, ObjectPrefab>();
  if (Array.isArray(input.prefabs)) {
    for (const p of input.prefabs.slice(0, MAX_PREFABS)) {
      const clean = cleanPrefab(p);
      if (clean && !prefabMap.has(clean.id)) prefabMap.set(clean.id, clean);
    }
  }
  const media = [...mediaMap.values()];
  const prefabs = [...prefabMap.values()];
  const exportedAt = asNum(input.exportedAt);
  return {
    kind, version,
    ...(base ? { baseUrl: base } : {}),
    ...(exportedAt !== undefined ? { exportedAt } : {}),
    media, prefabs,
  };
}

/** 远程目录条目 → 工程里的 MediaMeta：只带引用，不复制字节。 */
export function remoteMediaToMeta(m: RemoteMediaEntry): MediaMeta {
  return {
    id: m.id,
    name: m.name,
    mime: m.mime,
    size: m.size,
    ...(m.role ? { role: m.role } : {}),
    ...(m.w ? { w: m.w } : {}),
    ...(m.h ? { h: m.h } : {}),
    ...(m.category ? { category: m.category } : {}),
    remote: { url: m.url, sha256: m.sha256 },
  };
}

export function remoteMediaMap(catalog: RemoteCatalog): Map<string, RemoteMediaEntry> {
  return new Map(catalog.media.map((m) => [m.id, m]));
}

/** 一件元件用到的媒体 id（缩略图 / 贴图 / 立面 / 影子）。 */
export function remotePrefabMediaIds(p: ObjectPrefab): string[] {
  return prefabUsedMediaIds(p, { includeThumb: true });
}

/** 把一件远程元件引用进工程时，要一起补进来的媒体元数据。 */
export function mediaForRemotePrefab(p: ObjectPrefab, catalog: RemoteCatalog): MediaMeta[] {
  const map = remoteMediaMap(catalog);
  return remotePrefabMediaIds(p)
    .map((id) => map.get(id))
    .filter((m): m is RemoteMediaEntry => !!m)
    .map(remoteMediaToMeta);
}

export function loadRemoteLibraryUrl(): string {
  try { return localStorage.getItem(REMOTE_LIBRARY_URL_KEY) ?? ''; } catch { return ''; }
}

/** 记住目录地址；空字符串等于清掉。返回是否写成功（无痕模式可能失败）。 */
export function saveRemoteLibraryUrl(url: string): boolean {
  try {
    if (!url.trim()) { localStorage.removeItem(REMOTE_LIBRARY_URL_KEY); return true; }
    localStorage.setItem(REMOTE_LIBRARY_URL_KEY, url.trim());
    return true;
  } catch { return false; }
}

export async function fetchRemoteCatalog(url: string, signal?: AbortSignal, fetchImpl: FetchLike = fetch): Promise<RemoteCatalog> {
  const target = url.trim();
  if (!target) throw new Error('先填远程库地址');
  let res: Response;
  try {
    res = await fetchImpl(target, { cache: 'no-cache', credentials: 'omit', signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error('连不上远程素材库（检查地址 / CORS / 网络）');
  }
  if (!res.ok) throw new Error(`远程素材库读不了（HTTP ${res.status}）`);
  let data: unknown;
  try { data = await res.json(); } catch { throw new Error('远程素材库不是合法 JSON'); }
  return parseRemoteCatalog(data, target);
}
