// 把素材库发布到阿里云 OSS，再由 CDN 分发。
//
// 输入：编辑器导出的 .tslib.zip（library.json + media/<id>.<ext>），或同结构的文件夹。
// 输出：不可变对象 assets/v1/<hash 前两位>/<sha256>.<ext> + 版本化目录 catalogs/<时间>.json。
//
// 用法：
//   node scripts/library.mjs publish 素材库-2026-12-05.tslib.zip
//   node scripts/library.mjs publish ./素材库文件夹 --dry-run
//
// 凭据只从环境变量读（不要写进仓库）：
//   ALIYUN_OSS_BUCKET / ALIYUN_OSS_REGION / ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET
//   ALIYUN_OSS_ENDPOINT（可选）/ PUBLIC_BASE_URL（默认 https://static.game.singularity7.fun）
//   ALIYUN_OSS_PREFIX（默认 assets/v1）/ ALIYUN_OSS_CATALOG_PREFIX（默认 catalogs）
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const KIND = 'ts-prefab-library';
const DEFAULT_BASE = 'https://static.game.singularity7.fun';
const DEFAULT_PREFIX = 'assets/v1';
const DEFAULT_CATALOG_PREFIX = 'catalogs';
const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable';
const CACHE_MANIFEST = 'no-cache';

const EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/svg+xml': 'svg',
  'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'video/mp4': 'mp4', 'application/pdf': 'pdf',
};

export function extForMime(mime) {
  return EXT[String(mime || '').toLowerCase()] ?? 'bin';
}

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function objectPath(prefix, sha256, mime, file = '') {
  const cleanPrefix = String(prefix || DEFAULT_PREFIX).replace(/^\/+|\/+$/g, '');
  const ext = extForMime(mime);
  return `${cleanPrefix}/${sha256.slice(0, 2)}/${sha256}.${ext === 'bin' ? (path.extname(file).slice(1) || 'bin') : ext}`;
}

function publicBase(baseUrl) {
  const raw = String(baseUrl || process.env.PUBLIC_BASE_URL || DEFAULT_BASE).trim();
  return raw.endsWith('/') ? raw : `${raw}/`;
}

function absoluteUrl(raw, base) {
  try { return new URL(String(raw), base).toString(); } catch { return undefined; }
}

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const safeRel = (rel) => typeof rel === 'string' && !!rel && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..');
const usedMedia = (p) => [p?.texture?.mediaId, p?.texture?.frontMediaId, p?.shadow?.mediaId].filter((x) => typeof x === 'string' && x);

/** 读 .tslib.zip 或文件夹，返回 library.json 和 id → 文件字节。 */
export async function readLibraryInput(input) {
  const stat = await fsp.stat(input);
  let data;
  const files = new Map();
  if (stat.isDirectory()) {
    const jsonPath = path.join(input, 'library.json');
    data = JSON.parse(await fsp.readFile(jsonPath, 'utf8'));
    for (const m of Array.isArray(data.media) ? data.media : []) {
      if (!isRecord(m) || typeof m.id !== 'string') continue;
      const rel = typeof m.file === 'string' ? m.file : `media/${m.id}.${extForMime(m.mime)}`;
      if (!safeRel(rel)) continue;
      try { files.set(m.id, { buffer: await fsp.readFile(path.join(input, rel)), file: rel }); } catch { /* 缺文件由 build 报告 */ }
    }
    return { data, files };
  }

  const zip = await JSZip.loadAsync(await fsp.readFile(input));
  const entry = zip.file('library.json');
  if (!entry) throw new Error('不是素材库文件：里面没有 library.json');
  data = JSON.parse(await entry.async('string'));
  for (const m of Array.isArray(data.media) ? data.media : []) {
    if (!isRecord(m) || typeof m.id !== 'string') continue;
    const rel = typeof m.file === 'string' ? m.file : `media/${m.id}.${extForMime(m.mime)}`;
    if (!safeRel(rel)) continue;
    const f = zip.file(rel);
    if (f) files.set(m.id, { buffer: Buffer.from(await f.async('uint8array')), file: rel });
  }
  return { data, files };
}

/** 生成远程目录：媒体条目改成 sha256 + 绝对 URL，去掉本地 file/key。 */
export function buildPublishedCatalog(library, files, opts = {}) {
  const baseUrl = publicBase(opts.baseUrl);
  const prefix = opts.prefix || process.env.ALIYUN_OSS_PREFIX || DEFAULT_PREFIX;
  const media = [];
  const objects = new Map();
  const missing = [];

  for (const m of Array.isArray(library?.media) ? library.media : []) {
    if (!isRecord(m) || typeof m.id !== 'string') continue;
    const remote = isRecord(m.remote) ? m.remote : undefined;
    const remoteUrl = m.url ?? remote?.url;
    const remoteSha = m.sha256 ?? remote?.sha256;
    if (typeof remoteUrl === 'string' && typeof remoteSha === 'string') {
      const url = absoluteUrl(remoteUrl, baseUrl);
      if (url) {
        const { remote: _remote, file: _file, key: _key, ...rest } = m;
        media.push({ ...rest, sha256: remoteSha.toLowerCase(), url });
      }
      continue;
    }
    const f = files.get(m.id);
    if (!f) { missing.push(m.id); continue; }
    const sha256 = sha256Hex(f.buffer);
    const key = objectPath(prefix, sha256, m.mime, f.file);
    const { file: _file, key: _key, ...rest } = m;
    objects.set(key, { buffer: f.buffer, mime: typeof m.mime === 'string' ? m.mime : 'application/octet-stream' });
    media.push({ ...rest, sha256, url: new URL(key, baseUrl).toString() });
  }

  const missingSet = new Set(missing);
  const prefabs = (Array.isArray(library?.prefabs) ? library.prefabs : []).filter((p) => !usedMedia(p).some((id) => missingSet.has(id)));
  const droppedPrefabs = (Array.isArray(library?.prefabs) ? library.prefabs : []).length - prefabs.length;

  return {
    catalog: {
      kind: KIND,
      version: 1,
      exportedAt: Date.now(),
      baseUrl,
      media,
      prefabs,
    },
    objects,
    missing,
    droppedPrefabs,
  };
}

async function ossClient() {
  const { default: OSS } = await import('ali-oss');
  const bucket = process.env.ALIYUN_OSS_BUCKET;
  const region = process.env.ALIYUN_OSS_REGION;
  const accessKeyId = process.env.ALIYUN_ACCESS_KEY_ID || process.env.ALIYUN_OSS_ACCESS_KEY_ID;
  const accessKeySecret = process.env.ALIYUN_ACCESS_KEY_SECRET || process.env.ALIYUN_OSS_ACCESS_KEY_SECRET;
  if (!bucket || !region || !accessKeyId || !accessKeySecret) {
    throw new Error('缺少 ALIYUN_OSS_BUCKET / ALIYUN_OSS_REGION / ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET');
  }
  return new OSS({
    bucket, region, accessKeyId, accessKeySecret, secure: true,
    ...(process.env.ALIYUN_OSS_ENDPOINT ? { endpoint: process.env.ALIYUN_OSS_ENDPOINT } : {}),
  });
}

async function exists(client, key) {
  try { await client.head(key); return true; }
  catch (e) {
    if (e && (e.status === 404 || e.code === 'NoSuchKey')) return false;
    throw e;
  }
}

async function putObject(client, key, buffer, mime, cacheControl) {
  await client.put(key, buffer, {
    headers: {
      'Content-Type': mime,
      'Cache-Control': cacheControl,
      'Content-Disposition': 'inline',
    },
  });
}

export async function publishLibrary(input, opts = {}) {
  const { data, files } = await readLibraryInput(input);
  if (data?.kind !== KIND) throw new Error(`不是 ${KIND} 库文件（读到 ${JSON.stringify(data?.kind)}）`);
  const built = buildPublishedCatalog(data, files, opts);
  const baseUrl = publicBase(opts.baseUrl);
  const catalogPrefix = (opts.catalogPrefix || process.env.ALIYUN_OSS_CATALOG_PREFIX || DEFAULT_CATALOG_PREFIX).replace(/^\/+|\/+$/g, '');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const catalogKey = opts.catalogKey || `${catalogPrefix}/library-${stamp}.json`;
  if (opts.dryRun) {
    return { ...built, catalogKey, uploaded: 0, skipped: 0, dryRun: true };
  }

  const client = await ossClient();
  let uploaded = 0, skipped = 0;
  for (const [key, obj] of built.objects) {
    if (await exists(client, key)) { skipped++; continue; }
    await putObject(client, key, obj.buffer, obj.mime, CACHE_IMMUTABLE);
    uploaded++;
  }
  await putObject(client, catalogKey, Buffer.from(JSON.stringify(built.catalog, null, 2)), 'application/json; charset=utf-8', CACHE_IMMUTABLE);
  if (!opts.noLatest) {
    await putObject(client, `${catalogPrefix}/latest.json`, Buffer.from(JSON.stringify(built.catalog)), 'application/json; charset=utf-8', CACHE_MANIFEST);
  }
  return { ...built, baseUrl, catalogKey, uploaded, skipped, dryRun: false };
}

function parseArgs(argv) {
  const [cmd, input, ...rest] = argv;
  const opts = { dryRun: false, noLatest: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-latest') opts.noLatest = true;
    else if (arg === '--base-url') opts.baseUrl = rest[++i];
    else if (arg === '--prefix') opts.prefix = rest[++i];
    else if (arg === '--catalog') opts.catalogKey = rest[++i];
    else if (arg === '--catalog-prefix') opts.catalogPrefix = rest[++i];
    else throw new Error(`不认识的参数：${arg}`);
  }
  return { cmd, input, opts };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const usage = [
    '用法：node scripts/library.mjs publish <素材库.tslib.zip|文件夹> [选项]',
    '  --dry-run        只算哈希和目录，不上传',
    '  --base-url URL   CDN 根地址（默认 https://static.game.singularity7.fun）',
    '  --prefix PATH    对象前缀（默认 assets/v1）',
    '  --catalog PATH   目录文件路径（默认 catalogs/library-<时间>.json）',
    '  --no-latest      不更新 catalogs/latest.json',
  ].join('\n');
  const { cmd, input, opts } = parseArgs(process.argv.slice(2));
  if (cmd !== 'publish' || !input) { console.error(usage); process.exit(1); }
  publishLibrary(path.resolve(input), opts).then((r) => {
    const verb = r.dryRun ? '预演' : '发布';
    console.log(`${verb}完成：${r.catalog.media.length} 张图、${r.catalog.prefabs.length} 件元件`);
    console.log(`对象：${r.objects.size} 个（上传 ${r.uploaded ?? 0}，已存在 ${r.skipped ?? 0}）`);
    console.log(`目录：${r.catalogKey}`);
    if (r.droppedPrefabs) console.warn(`跳过 ${r.droppedPrefabs} 件引用缺图的元件`);
    if (r.missing.length) console.warn(`缺文件 ${r.missing.length} 个：${r.missing.slice(0, 8).join('、')}${r.missing.length > 8 ? '…' : ''}`);
    if (r.dryRun) console.log('预演：没有上传。去掉 --dry-run 才会写 OSS。');
  }).catch((e) => {
    console.error('失败：' + (e instanceof Error ? e.message : e));
    process.exit(1);
  });
}
