// 全局物件库的搬家文件：一个 zip，里面是 library.json + media/<id>.<ext>。
// 用来换电脑、给另一台机器同步：A 导出，B 导入合并（同 id 覆盖，图片按内容哈希去重）。
import type { MediaMeta, ObjectPrefab } from '../core/types';
import { isTextureRotation } from '../core/texture';
import { getRaw, storeBlobStatus } from './media';

export interface LibrarySnapshot { prefabs: ObjectPrefab[]; media: MediaMeta[] }
export interface LibraryIO {
  loadBlob?: (key: string) => Promise<Blob | undefined>;
  storeBlob?: (blob: Blob) => Promise<{ key: string }>;
}
export interface LibraryBuildResult { blob: Blob; prefabs: number; media: number; missing: string[]; droppedPrefabs: string[] }
export interface LibraryImportResult { prefabs: ObjectPrefab[]; media: MediaMeta[]; missing: string[]; droppedPrefabs: string[] }
export interface LibraryInfo { prefabs: number; media: number; images: number }

const KIND = 'ts-prefab-library';
const MAX_JSON = 5_000_000;
const MAX_FILES = 5000;
const MEDIA_LIMIT = 2000;

const extOf = (mime: string) => ({
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif',
  'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'video/mp4': 'mp4',
}[mime] ?? 'bin');

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function cleanPrefab(v: unknown): ObjectPrefab | null {
  if (!isRecord(v) || typeof v.id !== 'string' || typeof v.name !== 'string' || typeof v.w !== 'number' || typeof v.h !== 'number'
    || typeof v.height !== 'number' || typeof v.color !== 'string') return null;
  const p = v as unknown as ObjectPrefab;
  if (!Number.isFinite(p.w) || !Number.isFinite(p.h) || p.w < 1 || p.h < 1 || p.w > 200 || p.h > 200) return null;
  if (p.texture && (typeof p.texture.mediaId !== 'string'
    || (p.texture.rotate !== undefined && !isTextureRotation(p.texture.rotate))
    || (p.texture.flipX !== undefined && typeof p.texture.flipX !== 'boolean'))) return null;
  return p;
}

function cleanMedia(v: unknown): MediaMeta | null {
  if (!isRecord(v) || typeof v.id !== 'string' || typeof v.name !== 'string' || typeof v.mime !== 'string' || typeof v.size !== 'number') return null;
  return v as unknown as MediaMeta;
}

/** 打出库文件。missing 是磁盘上找不到的图片；引用了它们的元件会被跳过（不导出坏图）。 */
export async function buildLibraryZip(catalog: LibrarySnapshot, io: LibraryIO = {}): Promise<LibraryBuildResult> {
  const exportPrefabs = catalog.prefabs.slice(0, MAX_FILES);
  const exportMedia = catalog.media.slice(0, MEDIA_LIMIT);
  const load = io.loadBlob ?? ((key: string) => getRaw(key));
  const files = new Map<string, Blob>();
  const missing: string[] = [];
  type LibraryMedia = MediaMeta & { file?: string };
  const keptMedia: LibraryMedia[] = [];
  for (const m of exportMedia) {
    // 远程引用不需要本地文件：目录里保留 URL + 哈希即可。
    if (m.remote?.url) { keptMedia.push({ ...m }); continue; }
    const blob = await load(m.key ?? m.id);
    if (!blob) { missing.push(m.id); continue; }
    const file = `media/${m.id}.${extOf(m.mime)}`;
    files.set(file, blob);
    keptMedia.push({ ...m, file });
  }
  const missingSet = new Set(missing);
  const used = (p: ObjectPrefab) => [p.texture?.mediaId, p.texture?.frontMediaId, p.shadow?.mediaId].filter((x): x is string => !!x);
  const droppedPrefabs = exportPrefabs.filter((p) => used(p).some((id) => missingSet.has(id))).map((p) => p.name);
  const prefabs = exportPrefabs.filter((p) => !used(p).some((id) => missingSet.has(id)));
  const json = {
    kind: KIND, version: 1, exportedAt: Date.now(),
    prefabs: prefabs.map((p) => ({ ...p })),
    media: keptMedia.map(({ file, ...m }) => (file ? { ...m, file } : m)),
  };
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  zip.file('library.json', JSON.stringify(json));
  for (const [name, blob] of files) zip.file(name, await blob.arrayBuffer());
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  return { blob, prefabs: prefabs.length, media: keptMedia.length, missing, droppedPrefabs };
}

/** 只看目录：是不是库文件、里面大概多少件。用来在「导入」时决定走哪条流程。 */
export async function inspectLibraryZip(file: Blob): Promise<LibraryInfo | null> {
  if (file.size > 300_000_000) throw new Error('库文件太大（超过 300 MB）');
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const entry = zip.file('library.json');
  if (!entry) return null;
  const text = await entry.async('string');
  if (text.length > MAX_JSON) throw new Error('素材库目录太大');
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new Error('素材库目录不是合法 JSON'); }
  if (!isRecord(data) || data.kind !== KIND || data.version !== 1) throw new Error('不是这个编辑器导出的素材库（或版本不认识）');
  const prefabs = Array.isArray(data.prefabs) ? data.prefabs.filter(cleanPrefab).length : 0;
  const media = Array.isArray(data.media) ? data.media.filter(isRecord).filter((m) =>
    typeof m.file === 'string' || (!!m.remote && typeof m.remote === 'object' && typeof (m.remote as { url?: unknown }).url === 'string')).length : 0;
  return { prefabs, media, images: media };
}

/** 读库文件并把图片存进本机；不认识的/缺文件的 id 会列出来。 */
export async function readLibraryZip(file: Blob, io: LibraryIO = {}): Promise<LibraryImportResult> {
  if (file.size > 300_000_000) throw new Error('库文件太大（超过 300 MB）');
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const entry = zip.file('library.json');
  if (!entry) throw new Error('不是素材库文件：里面没有 library.json');
  const text = await entry.async('string');
  if (text.length > MAX_JSON) throw new Error('素材库目录太大');
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new Error('素材库目录不是合法 JSON'); }
  if (!isRecord(data) || data.kind !== KIND || data.version !== 1) throw new Error('不是这个编辑器导出的素材库（或版本不认识）');
  const prefabs = Array.isArray(data.prefabs) ? data.prefabs.map(cleanPrefab).filter((p): p is ObjectPrefab => !!p).slice(0, MAX_FILES) : [];
  const rawMedia = Array.isArray(data.media) ? data.media.filter(isRecord).slice(0, MEDIA_LIMIT) : [];
  const store = io.storeBlob ?? storeBlobStatus;
  const media: MediaMeta[] = [];
  const missing: string[] = [];
  for (const m of rawMedia) {
    const meta = cleanMedia(m);
    const path = typeof m.file === 'string' ? m.file : '';
    if (!meta) continue;
    // 远程条目没有文件：直接把 URL + 哈希收进库，不要求本地字节。
    if (!path) {
      if (meta.remote?.url) media.push(meta);
      else missing.push(meta.id);
      continue;
    }
    const fileEntry = zip.file(path);
    if (!fileEntry) { missing.push(meta.id); continue; }
    const buffer = await fileEntry.async('uint8array');
    if (buffer.byteLength > 50_000_000) { missing.push(meta.id); continue; }
    const blob = new Blob([buffer], { type: meta.mime });
    const { key } = await store(blob);
    media.push({ ...meta, key });
  }
  const available = new Set(media.map((m) => m.id));
  const used = (p: ObjectPrefab) => [p.texture?.mediaId, p.texture?.frontMediaId, p.shadow?.mediaId].filter((x): x is string => !!x);
  const droppedPrefabs = prefabs.filter((p) => used(p).some((id) => !available.has(id))).map((p) => p.name);
  return { prefabs: prefabs.filter((p) => used(p).every((id) => available.has(id))), media, missing, droppedPrefabs };
}
