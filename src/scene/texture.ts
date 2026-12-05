import { getBlob, localMatchesRemote, onMediaChanged, remoteUrlOf, storageKey } from '../runtime/media';
import { onProjectReplaced } from '../core/store';

// 贴图按媒体 ID 懒加载。世界 JSON 里只有 mediaId，真正的图片在浏览器 IndexedDB；
// 同一个媒体 ID 换了内容时存储名会变，所以缓存键带上 storageKey，不会拿旧图。
const images = new Map<string, HTMLImageElement>();
const pending = new Set<string>();
const pendingUrls = new Map<string, string>();
const failed = new Set<string>();
const listeners = new Set<() => void>();
// 一张图通常几十个组；留足余量，避免渲染时反复淘汰正在用的图。
export const TEXTURE_CACHE_LIMIT = 256;
let revision = 0;
let generation = 0;

export type TextureLoader = (mediaId: string) => Promise<Blob | null>;
const defaultLoader: TextureLoader = async (mediaId) => (await getBlob(mediaId)) ?? null;

const keyOf = (mediaId: string) => {
  const remote = remoteUrlOf(mediaId);
  return remote ? `${mediaId}@r:${remote}` : `${mediaId}@${storageKey(mediaId)}`;
};

function notify() { revision++; for (const fn of listeners) fn(); }

function trimCache() {
  while (images.size > TEXTURE_CACHE_LIMIT) {
    const oldest = images.keys().next().value;
    if (oldest === undefined) return;
    images.delete(oldest);
  }
}

/** 清空贴图画布缓存：切工程、媒体文件变化、手动清理时用；正在飞的加载回来不再落地。 */
export function clearTextureCache() {
  generation++;
  pendingUrls.forEach((url) => URL.revokeObjectURL(url));
  pendingUrls.clear();
  images.clear();
  pending.clear();
  failed.clear();
  notify();
}

function revokePending(key: string, url: string) {
  if (pendingUrls.get(key) !== url) return;
  pendingUrls.delete(key);
  URL.revokeObjectURL(url);
}

async function load(key: string, mediaId: string, loader: TextureLoader, gen: number) {
  let objectUrl: string | null = null;
  let src: string | null = null;
  const remote = remoteUrlOf(mediaId);
  // 本地旧文件如果和远程快照的哈希对不上，就不能拿它冒充远程内容。
  const preferRemote = !!remote && /^v:/i.test(storageKey(mediaId)) && !localMatchesRemote(mediaId);
  try {
    const blob = preferRemote ? null : await loader(mediaId);
    if (gen !== generation) return;
    if (blob) {
      objectUrl = URL.createObjectURL(blob);
      src = objectUrl;
    } else {
      src = remote;
    }
  } catch {
    if (gen !== generation) return;
    src = remote;
  }
  if (!src) { failed.add(key); pending.delete(key); return; }

  const isRemote = !objectUrl;
  if (objectUrl) pendingUrls.set(key, objectUrl);

  const finish = (img: HTMLImageElement) => {
    if (gen !== generation) { if (objectUrl) revokePending(key, objectUrl); return; }
    if (objectUrl) pendingUrls.delete(key);
    images.delete(key);
    images.set(key, img);
    trimCache();
    pending.delete(key);
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    notify();
  };
  const fail = () => {
    if (gen !== generation) { if (objectUrl) revokePending(key, objectUrl); return; }
    if (objectUrl) pendingUrls.delete(key);
    failed.add(key);
    pending.delete(key);
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  };

  const img = new Image();
  if (isRemote) img.crossOrigin = 'anonymous';
  img.onload = () => finish(img);
  img.onerror = () => {
    // CDN 没配 CORS 时 crossOrigin 会让整张图加载失败；退回普通加载，
    // 至少能画出来（透明边自动裁剪会因为 canvas 被污染而退回整张图）。
    if (gen !== generation) { if (objectUrl) revokePending(key, objectUrl); return; }
    if (isRemote && img.crossOrigin === 'anonymous') {
      const fallback = new Image();
      fallback.onload = () => finish(fallback);
      fallback.onerror = fail;
      fallback.src = src!;
      return;
    }
    fail();
  };
  img.src = src;
}

/** 这个媒体是否已经加载好；没加载就顺手发起一次。loader 只给测试用，生产走默认 getBlob。 */
export function textureImage(mediaId: string, loader: TextureLoader = defaultLoader): HTMLImageElement | null {
  if (!mediaId || typeof Image === 'undefined') return null;
  // 本地媒体必须有 IndexedDB 才能读；远程媒体不需要。
  if (typeof indexedDB === 'undefined' && !remoteUrlOf(mediaId)) return null;
  const key = keyOf(mediaId);
  const hit = images.get(key);
  if (hit) {
    images.delete(key);
    images.set(key, hit);
    return hit;
  }
  if (!pending.has(key) && !failed.has(key)) {
    const gen = generation;
    pending.add(key);
    void load(key, mediaId, loader, gen);
  }
  return null;
}

/** 图片加载完会通知一次；画布用它触发重画。 */
export function subscribeTexture(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export const textureRevision = () => revision;

// 切工程、媒体文件变化：旧工程/旧文件名的图不能留着被新工程误用。
onProjectReplaced(clearTextureCache);
onMediaChanged(clearTextureCache);
