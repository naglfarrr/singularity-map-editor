import { useEffect, useState, useSyncExternalStore } from 'react';
import type { MediaMeta } from '../core/types';

// 媒体文件（音频/视频/图片）存在浏览器的 IndexedDB 里，世界 JSON 只存元数据。
// 主持人窗口和玩家窗口同源，所以玩家窗口可以直接读到同一份文件。
//
// 存储名（key）和媒体 ID 分开：写进去的文件永远不改。同一个 ID 换了内容（导入另一个版本的工程），
// 就用新的存储名（v:内容哈希）另存一份，旧的原样留着。所以导入、恢复、两个标签页开着不同版本，
// 谁都不会把别人正在用的文件换掉。旧数据没有 key，就按 ID 存取（老办法）。

const DB = 'ts-map-media';
const STORE = 'blobs';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** 读写都等整个事务提交完才算成功（只等单个请求成功的话，磁盘满、配额不够时可能报了成功却没存上）。 */
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => { db.close(); resolve(req.result); };
    t.onerror = () => { db.close(); reject(t.error ?? req.error); };
    t.onabort = () => { db.close(); reject(t.error ?? new Error('存储被中止（可能是空间不够）')); };
  });
}

/** 按存储名直接读写（导入时用；一般代码用下面按媒体 ID 的版本）。 */
export const putRaw = (key: string, blob: Blob) => tx('readwrite', (s) => s.put(blob, key));
export const getRaw = (key: string) => tx<Blob | undefined>('readonly', (s) => s.get(key));
export const delBlob = (key: string) => tx('readwrite', (s) => s.delete(key));

// 当前世界里媒体 ID → 存储名（世界一变，store 就调用 setMediaIndex）
let keyOf = new Map<string, string>();
let mimeOf = new Map<string, string>();
let remoteOf = new Map<string, string>();
let remoteShaOf = new Map<string, string>();

/** 远程条目必须至少有一个 http(s) 地址；坏的条目跳过，不让它把整页 render 抛掉。 */
function remoteUrlOfMeta(m: MediaMeta): string | undefined {
  const url = m?.remote?.url;
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : undefined;
}

export function setMediaIndex(list: MediaMeta[]) {
  keyOf = new Map(list.map((m) => [m.id, m.key ?? m.id]));
  mimeOf = new Map(list.map((m) => [m.id, m.mime]));
  remoteOf = new Map(list.filter((m) => remoteUrlOfMeta(m)).map((m) => [m.id, remoteUrlOfMeta(m)!]));
  remoteShaOf = new Map(list.filter((m) => remoteUrlOfMeta(m) && typeof m.remote?.sha256 === 'string')
    .map((m) => [m.id, m.remote!.sha256]));
}
/** 玩家窗口收到的世界也有自己的媒体表；不把这份索引换过来，贴图就会拿 mediaId 当存储名去找。 */
export function applyMediaIndex(world: { media?: MediaMeta[] } | null) {
  // 线上载荷坏掉时宁可清空/跳过坏条目，也不要让一个非数组或 null 元素把整页 render 抛掉。
  const list = Array.isArray(world?.media)
    ? world!.media.filter((m): m is MediaMeta =>
      !!m && typeof m.id === 'string' && m.id.length > 0 &&
      typeof m.mime === 'string' && (m.key === undefined || typeof m.key === 'string') &&
      (m.remote === undefined || !!remoteUrlOfMeta(m)))
    : [];
  setMediaIndex(list);
}
/** 当前世界之外的一份额外索引（全局物件库自己的媒体），找 blob 时先看世界再看它。 */
let extraKeyOf = new Map<string, string>();
let extraRemoteOf = new Map<string, string>();
let extraRemoteShaOf = new Map<string, string>();
export function setGlobalMediaIndex(list: MediaMeta[]) {
  extraKeyOf = new Map(list.map((m) => [m.id, m.key ?? m.id]));
  extraRemoteOf = new Map(list.filter((m) => remoteUrlOfMeta(m)).map((m) => [m.id, remoteUrlOfMeta(m)!]));
  extraRemoteShaOf = new Map(list.filter((m) => remoteUrlOfMeta(m) && typeof m.remote?.sha256 === 'string')
    .map((m) => [m.id, m.remote!.sha256]));
  mediaChanged();
}
/** 这个媒体 ID 存在哪：先查当前世界，再查全局库，最后按 ID 当老数据。 */
export const storageKey = (id: string) => keyOf.get(id) ?? extraKeyOf.get(id) ?? id;
/** 远程素材的不可变地址；没有就返回 null。本地有文件时调用方仍应先试本地。 */
export const remoteUrlOf = (id: string) => remoteOf.get(id) ?? extraRemoteOf.get(id) ?? null;
/** 远程素材的完整 SHA-256；没有就返回 null。 */
export const remoteSha256Of = (id: string) => remoteShaOf.get(id) ?? extraRemoteShaOf.get(id) ?? null;
/** 这条媒体是否可以由 CDN 直接提供（不向主持端要字节）。 */
export const mediaIsRemote = (m: MediaMeta | null | undefined): boolean => !!m && !!remoteUrlOfMeta(m);
/** 本地这份文件和远程条目是不是同一份内容（本地 key 是 v:<sha256 前 20 字节>）。 */
export function localMatchesRemote(id: string): boolean {
  const sha = remoteSha256Of(id)?.toLowerCase();
  if (!sha) return false;
  const key = storageKey(id).toLowerCase();
  return /^v:[0-9a-f]{40}$/.test(key) && key.slice(2) === sha.slice(0, 40);
}
export const getBlob = (id: string) => getRaw(storageKey(id));

/** 按内容算存储名：v: + SHA-256（同样的内容只存一份）。算不了哈希的环境就用随机名，照样不覆盖别的。 */
export async function contentKey(blob: Blob): Promise<string> {
  try {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    return 'v:' + Array.from(h.slice(0, 20), (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return 'v:r' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

/** 存一份新文件，返回存储名和这次是否真的新写了一份。已经有同样内容的就不再写。 */
export async function storeBlobStatus(blob: Blob): Promise<{ key: string; created: boolean }> {
  const key = await contentKey(blob);
  const existing = await getRaw(key);
  if (!existing) await putRaw(key, blob);
  return { key, created: !existing };
}


/** 浏览器里存着的全部文件的存储名，和每个的大小。 */
export async function listStored(): Promise<{ key: string; size: number }[]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const out: { key: string; size: number }[] = [];
    const t = db.transaction(STORE, 'readonly');
    const req = t.objectStore(STORE).openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return;
      out.push({ key: String(c.key), size: (c.value as Blob)?.size ?? 0 });
      c.continue();
    };
    t.oncomplete = () => { db.close(); resolve(out); };
    t.onerror = () => { db.close(); reject(t.error); };
    t.onabort = () => { db.close(); reject(t.error ?? new Error('读取被中止')); };
  });
}

/** 一批写入放在同一个事务里：要么全部生效，要么（任何一步出错、空间不够）一个都不生效。blob = null 表示删除。 */
export async function putBlobs(ops: { id: string; blob: Blob | null }[]): Promise<void> {
  if (!ops.length) return;
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, 'readwrite');
    const s = t.objectStore(STORE);
    try {
      for (const o of ops) { if (o.blob) s.put(o.blob, o.id); else s.delete(o.id); }
    } catch (e) { // 入队时就出错：主动中止，已经入队的也不生效
      try { t.abort(); } catch { /* 已经结束 */ }
      db.close();
      reject(e);
      return;
    }
    t.oncomplete = () => { db.close(); resolve(); };
    t.onerror = () => { db.close(); reject(t.error ?? new Error('写媒体文件失败')); };
    t.onabort = () => { db.close(); reject(t.error ?? new Error('写媒体文件被中止（可能是空间不够）')); };
  });
}

const urlCache = new Map<string, string>();
let version = 0;
const versionListeners = new Set<() => void>();
/** 文件被换掉以后（导入、恢复备份），把缓存的地址作废，并通知正在显示媒体的地方重新读取。 */
export function mediaChanged() {
  urlCache.forEach((u) => URL.revokeObjectURL(u));
  urlCache.clear();
  version++;
  versionListeners.forEach((l) => l());
}
/** 媒体文件变化（导入/恢复/清理）时通知，和 React 的 useMediaVersion 共用同一批监听者。 */
export function onMediaChanged(fn: () => void): () => void {
  versionListeners.add(fn);
  return () => versionListeners.delete(fn);
}
export async function blobUrl(id: string): Promise<string | null> {
  // 按存储名 + 类型缓存：同一个 ID 换了内容就是另一个存储名；同样的字节可能被当成不同类型导入过（比如先是未知类型、后来是 PDF），按当前的类型重新包一下
  const key = storageKey(id), mime = mimeOf.get(id);
  const ck = `${key}|${mime ?? ''}`;
  const hit = urlCache.get(ck);
  if (hit) return hit;
  const raw = await getRaw(key);
  if (!raw) return null;
  const b = mime && raw.type !== mime ? new Blob([raw], { type: mime }) : raw;
  const u = URL.createObjectURL(b);
  urlCache.set(ck, u);
  return u;
}
const useMediaVersion = () => useSyncExternalStore((l) => { versionListeners.add(l); return () => versionListeners.delete(l); }, () => version);

/** 有现成的 blob（玩家窗口收到的）就直接用；否则先本地存储，再退到远程 CDN。 */
export function useBlobUrl(id: string | null | undefined, blob?: Blob, remoteUrl?: string | null) {
  const [url, setUrl] = useState<string | null>(null);
  const v = useMediaVersion();
  useEffect(() => {
    let live = true;
    setUrl(null);
    if (blob) {
      const u = URL.createObjectURL(blob);
      setUrl(u);
      return () => { live = false; URL.revokeObjectURL(u); };
    }
    const explicit = typeof remoteUrl === 'string' && remoteUrl ? remoteUrl : null;
    const remote = explicit ?? (id ? remoteUrlOf(id) : null);
    const preferRemote = !!remote && !!id && /^v:/i.test(storageKey(id)) && !localMatchesRemote(id);
    if (id && !preferRemote) {
      blobUrl(id).then((u) => {
        if (!live) return;
        if (u) setUrl(u);
        else setUrl(remote);
      }).catch(() => { if (live) setUrl(remote); });
      return () => { live = false; };
    }
    if (remote) setUrl(remote);
    return () => { live = false; };
  }, [id, id && storageKey(id), id && remoteUrlOf(id), blob, remoteUrl, v]);
  return url;
}
