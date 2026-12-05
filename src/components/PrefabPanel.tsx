import { useEffect, useMemo, useRef, useState } from 'react';
import { canEditMap, getUI, selectedObjectIds, setUI, toast, useUI, useWorld } from '../core/store';
import {
  addRemoteMediaToProject, addRemotePrefabsToGlobal, addRemotePrefabsToProject,
  copyGlobalPrefabToProject, copyPrefabToGlobal, deletePrefab, exportGlobalLibrary, importGlobalLibrary, refreshGlobalFromObject, refreshPrefabFromObject,
  renamePrefab, renameCombo, saveObjectToGlobal, savePrefabFromObject, setMediaCategory, setPrefabCategory, deleteCombo, saveComboFromSelection,
  transformObjects, type ComboRotation,
} from '../runtime/actions';
import { applyGlobalAssignments, removeGlobalPrefab, setGlobalMediaCategory, updateGlobalPrefab, usePrefabCatalog } from '../runtime/prefabLib';
import {
  assignImportRole, commonRootOf, commitImport, draftIsComplete, draftNeedsCategory, draftNeedsName, draftPaths, importStats, makeThumbnail,
  parseImportFiles, planDraftAI, ROLE_LABEL, suggestStripRoot,
  type ImportDraft, type ImportFile, type ImportRole,
} from '../runtime/prefabImport';
import { inspectLibraryZip, type LibraryInfo } from '../runtime/prefabFile';
import {
  fetchRemoteCatalog, loadRemoteLibraryUrl, mediaForRemotePrefab, remoteMediaToMeta,
  saveRemoteLibraryUrl, type RemoteCatalog,
} from '../runtime/remoteLibrary';
import {
  applyIndexReply, buildIndexContext, buildIndexContextFor, collectCategories, collectCategoriesOf, isWeakCategory,
  mergeDraftSuggestion, parseIndexReply, requestDraftClassify, requestFolderClassify, requestIndexAI, requestRoleClassify,
  type DraftGuessItem, type FolderGuessItem, type RoleGuessGroup,
} from '../runtime/indexAI';
import { loadAdvisorSettings, saveAdvisorSettings, type AdvisorSettings } from '../runtime/sessionAI';
import { useBlobUrl } from '../runtime/media';
import { prefabThumbnailMediaId } from '../runtime/prefabMedia';
import type { ComboTemplate, MediaMeta, ObjectPrefab } from '../core/types';
import { objectRect } from '../scene/architecture';
import { CS } from '../core/util';
import { Row, Section } from './fields';
import { useModalEscape } from './useModalEscape';

/** 左栏「素材索引」：成型的物件（拖到地图上）+ 贴图归类 + 交给 AI 分类。 */

function Thumb({ mediaId, icon, color, url: remoteUrl }: { mediaId?: string; icon?: string; color?: string; url?: string }) {
  const url = useBlobUrl(mediaId, undefined, remoteUrl);
  if (url) return <img className="pf-thumb" src={url} alt="" draggable={false} loading="lazy" decoding="async" />;
  return <span className="pf-thumb pf-thumb-empty" style={{ borderColor: color ?? undefined }}>{icon || '□'}</span>;
}

/** 组合模板的小地图预览：普通物件画色块，墙画线段，门画在墙上的开口位置。
 *  只做辨识用的示意图，不加载贴图，也不参与点选；卡片本身仍然是按钮。 */
function ComboThumb({ combo }: { combo: ComboTemplate }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const W = 168, H = 96, pad = 10;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#14151a';
    ctx.fillRect(0, 0, W, H);

    const scale = Math.max(0.05, Math.min((W - pad * 2) / (combo.w * CS), (H - pad * 2) / (combo.h * CS)));
    const ox = (W - combo.w * CS * scale) / 2;
    const oy = (H - combo.h * CS * scale) / 2;
    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(scale, scale);

    // 一格一条很淡的网格线，先让人看出模板占了几格。
    ctx.strokeStyle = 'rgba(255,255,255,.07)';
    ctx.lineWidth = 1 / scale;
    for (let x = 0; x <= combo.w; x++) {
      ctx.beginPath(); ctx.moveTo(x * CS, 0); ctx.lineTo(x * CS, combo.h * CS); ctx.stroke();
    }
    for (let y = 0; y <= combo.h; y++) {
      ctx.beginPath(); ctx.moveTo(0, y * CS); ctx.lineTo(combo.w * CS, y * CS); ctx.stroke();
    }

    for (const o of combo.objects) {
      if (o.geometry || o.opening) continue;
      const r = objectRect(o);
      ctx.fillStyle = o.color || '#7a8190';
      ctx.fillRect(r.x * CS + 1, r.y * CS + 1, Math.max(2, r.w * CS - 2), Math.max(2, r.h * CS - 2));
      ctx.strokeStyle = 'rgba(0,0,0,.45)';
      ctx.lineWidth = 1 / scale;
      ctx.strokeRect(r.x * CS + 1, r.y * CS + 1, Math.max(2, r.w * CS - 2), Math.max(2, r.h * CS - 2));
    }

    for (const o of combo.objects) {
      const g = o.geometry;
      if (!g) continue;
      ctx.strokeStyle = o.color || '#a8adb8';
      ctx.lineWidth = Math.max(1.2, Math.min(4, (g.thickness ?? 100) / 750 * CS));
      ctx.lineCap = 'butt';
      ctx.beginPath();
      ctx.moveTo(g.a.x / 3 * CS, g.a.y / 3 * CS);
      ctx.lineTo(g.b.x / 3 * CS, g.b.y / 3 * CS);
      ctx.stroke();
    }

    for (const o of combo.objects) {
      const op = o.opening;
      if (!op) continue;
      const wall = combo.objects.find((x) => x.id === op.wallId && x.geometry);
      if (!wall?.geometry) continue;
      const g = wall.geometry;
      const len = Math.hypot(g.b.x - g.a.x, g.b.y - g.a.y);
      if (len <= 0) continue;
      const t0 = Math.max(0, Math.min(1, op.offset / len));
      const t1 = Math.max(0, Math.min(1, (op.offset + op.width) / len));
      ctx.strokeStyle = o.color || '#e0b170';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo((g.a.x + (g.b.x - g.a.x) * t0) / 3 * CS, (g.a.y + (g.b.y - g.a.y) * t0) / 3 * CS);
      ctx.lineTo((g.a.x + (g.b.x - g.a.x) * t1) / 3 * CS, (g.a.y + (g.b.y - g.a.y) * t1) / 3 * CS);
      ctx.stroke();
    }

    ctx.restore();
    ctx.strokeStyle = 'rgba(255,209,102,.22)';
    ctx.lineWidth = 1;
    ctx.strokeRect(ox, oy, combo.w * CS * scale, combo.h * CS * scale);
  }, [combo]);
  return <canvas ref={ref} className="pf-thumb pf-combo-thumb" aria-hidden="true" />;
}

function depthOf(path: string) { return path.split('/').length; }
type MediaItem = MediaMeta & { thumbUrl?: string };

function PrefabTile({ p, armed, global, remote, thumbMediaId, thumbUrl, onPick, onEdit }: {
  p: ObjectPrefab; armed: boolean; global?: boolean; remote?: boolean; thumbMediaId?: string; thumbUrl?: string;
  onPick: () => void; onEdit: () => void;
}) {
  return (
    <div className={`pf-tile ${armed ? 'on' : ''}`}>
      <button className="pf-main" draggable={!remote}
        title={remote
          ? `点一下把「${p.name}」引用到本工程；再点地图放置`
          : `拖到地图上，或点一下再点地图：${p.name} · ${p.w}×${p.h}${p.artHeight ? ` · 立面 ${p.artHeight} 格` : ''}`}
        onDragStart={(e) => {
          if (remote) { e.preventDefault(); return; }
          e.dataTransfer.setData(global ? 'application/x-ts-prefab-global' : 'application/x-ts-prefab', p.id);
          e.dataTransfer.effectAllowed = 'copy';
        }}
        onClick={onPick}>
        <Thumb mediaId={thumbMediaId ?? p.texture?.mediaId} icon={p.icon} color={p.color} url={thumbUrl} />
        <span className="pf-name">{p.name}</span>
        <span className="pf-meta">{p.w}×{p.h}{p.category ? ` · ${p.category}` : ''}</span>
      </button>
      {remote
        ? <button className="pf-edit-btn" title="引用到本工程" aria-label={`引用 ${p.name}`} onClick={onPick}>＋</button>
        : <button className="pf-edit-btn" title="改名字 / 分类 / 删除" onClick={onEdit}>⋯</button>}
    </div>
  );
}

export function PrefabPanel() {
  const w = useWorld();
  const ui = useUI();
  const edit = canEditMap(ui);
  const [scope, setScope] = useState<'project' | 'global' | 'remote'>('project');
  const [tab, setTab] = useState<'object' | 'media' | 'combo'>('object');
  const [remoteUrl, setRemoteUrl] = useState(() => loadRemoteLibraryUrl());
  const [remoteCatalog, setRemoteCatalog] = useState<RemoteCatalog | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteNote, setRemoteNote] = useState('');
  const [comboRot, setComboRot] = useState<ComboRotation>(0);
  const [comboMirror, setComboMirror] = useState(false);
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [draftCat, setDraftCat] = useState('');
  const [mediaSel, setMediaSel] = useState<string | null>(null);
  const [mediaCat, setMediaCat] = useState('');
  const [aiOpen, setAiOpen] = useState(false);
  const [reply, setReply] = useState('');
  const [aiNote, setAiNote] = useState('');
  const [aiSettings, setAiSettings] = useState<AdvisorSettings>(() => loadAdvisorSettings());
  const [aiBusy, setAiBusy] = useState(false);
  const [aiErr, setAiErr] = useState('');
  const [impOpen, setImpOpen] = useState(false);
  const [drafts, setDrafts] = useState<ImportDraft[]>([]);
  const [impFiles, setImpFiles] = useState<ImportFile[]>([]);
  const [impStripRoot, setImpStripRoot] = useState(false);
  const [impTarget, setImpTarget] = useState<'project' | 'global'>('project');
  const [impW, setImpW] = useState(1);
  const [impH, setImpH] = useState(1);
  const [impHeight, setImpHeight] = useState(1);
  const [impBusy, setImpBusy] = useState(false);
  const [impNote, setImpNote] = useState('');
  const [impSkipped, setImpSkipped] = useState<Set<string>>(new Set());
  const [libBusy, setLibBusy] = useState(false);
  const [libNote, setLibNote] = useState('');
  const [libFile, setLibFile] = useState<{ file: File; info: LibraryInfo } | null>(null);
  const [libConfirmOverwrite, setLibConfirmOverwrite] = useState(false);
  const [comboEditing, setComboEditing] = useState<{ id: string; name: string } | null>(null);
  const [comboDelete, setComboDelete] = useState<string | null>(null);
  const [impAiKey, setImpAiKey] = useState('');
  const [impAiBusy, setImpAiBusy] = useState(false);
  const impAiAbort = useRef<AbortController | null>(null);
  const remoteAbort = useRef<AbortController | null>(null);
  const libInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  useModalEscape(aiOpen, () => setAiOpen(false));
  useModalEscape(!!libFile, () => { if (!libBusy) { setLibFile(null); setLibConfirmOverwrite(false); } });
  useModalEscape(impOpen, () => { if (!impBusy) setImpOpen(false); });
  const zipInput = useRef<HTMLInputElement>(null);
  const aiKey = useRef<HTMLInputElement>(null);
  const aiAbort = useRef<AbortController | null>(null);

  useEffect(() => () => { aiAbort.current?.abort(); impAiAbort.current?.abort(); remoteAbort.current?.abort(); }, []);
  useEffect(() => { folderInput.current?.setAttribute('webkitdirectory', ''); }, [impOpen]);

  const global = usePrefabCatalog();
  const remotePrefabs = remoteCatalog?.prefabs ?? [];
  const prefabs = scope === 'project' ? (w.prefabs ?? []) : scope === 'global' ? global.prefabs : remotePrefabs;
  const images = useMemo<MediaItem[]>(() => {
    if (scope === 'project') return w.media;
    if (scope === 'global') return global.media;
    return (remoteCatalog?.media ?? []).map((m) => ({ ...remoteMediaToMeta(m), thumbUrl: m.url }));
  }, [scope, w, global, remoteCatalog]);
  const mediaById = useMemo(() => new Map(images.map((m) => [m.id, m])), [images]);
  const cats = useMemo(() => scope === 'project'
    ? collectCategories(w)
    : scope === 'global'
      ? collectCategoriesOf(global.media, global.prefabs)
      : collectCategoriesOf(images, remotePrefabs), [scope, w, global, images, remotePrefabs]);

  const objects = useMemo(() => prefabs.filter((p) => {
    if (cat && !(p.category ?? '').startsWith(cat)) return false;
    const needle = q.trim().toLowerCase();
    return !needle || p.name.toLowerCase().includes(needle) || (p.category ?? '').toLowerCase().includes(needle);
  }), [prefabs, cat, q]);
  const mediaList = useMemo(() => images.filter((m) => {
    if (cat && !(m.category ?? '').startsWith(cat)) return false;
    const needle = q.trim().toLowerCase();
    return !needle || m.name.toLowerCase().includes(needle) || (m.category ?? '').toLowerCase().includes(needle);
  }), [images, cat, q]);

  const aiPlan = useMemo(() => planDraftAI(drafts, impSkipped), [drafts, impSkipped]);
  const stats = useMemo(() => importStats(drafts, impSkipped), [drafts, impSkipped]);
  const impRoot = useMemo(() => commonRootOf(impFiles), [impFiles]);
  const canAcceptAll = stats.total > 0 && stats.missingTop === 0 && stats.unresolved === 0;

  // 上千件时不全画：只渲染前 240 个，搜索/分类缩小范围。DOM 再多大就会卡滚动。
  const CAP = 240;
  const shownObjects = objects.slice(0, CAP);
  const shownMedia = mediaList.slice(0, CAP);

  const countOf = (prefix: string) => tab === 'media'
    ? images.filter((m) => (m.category ?? '').startsWith(prefix)).length
    : prefabs.filter((p) => (p.category ?? '').startsWith(prefix)).length;

  const armedId = scope === 'project' ? (ui.pendingPrefab ?? null)
    : scope === 'global' ? (ui.pendingGlobalPrefab ?? null) : null;
  const combos = w.combos ?? [];
  const armedCombo = combos.find((c) => c.id === ui.pendingCombo?.id);
  const selected = ui.selection?.type === 'object' ? ui.selection : null;
  const editingPrefab = prefabs.find((p) => p.id === editing) ?? null;
  const mediaEditing = images.find((m) => m.id === mediaSel) ?? null;

  useEffect(() => {
    if (mediaEditing) setMediaCat(mediaEditing.category ?? '');
  }, [mediaEditing?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!comboDelete) return;
    const t = window.setTimeout(() => setComboDelete(null), 4000);
    return () => window.clearTimeout(t);
  }, [comboDelete]);

  function beginEdit(p: ObjectPrefab) {
    setEditing(p.id); setDraftName(p.name); setDraftCat(p.category ?? '');
  }

  function saveEdit() {
    if (!editingPrefab) return;
    if (scope === 'project') {
      renamePrefab(editingPrefab.id, draftName);
      setPrefabCategory(editingPrefab.id, draftCat);
    } else {
      updateGlobalPrefab(editingPrefab.id, { name: draftName, category: draftCat });
    }
    setEditing(null);
    toast('已保存');
  }

  function saveCurrentObject() {
    if (!selected) { toast('先在地图上选中一件物件'); return; }
    const id = scope === 'project'
      ? savePrefabFromObject(selected.mapId, selected.id, { category: cat || undefined })
      : saveObjectToGlobal(selected.mapId, selected.id, { category: cat || undefined });
    if (id) toast(scope === 'project' ? '已存进物件库' : '已存进全局库');
  }

  async function loadRemote() {
    const url = remoteUrl.trim();
    if (!url) { setRemoteNote('先填远程库目录地址'); return; }
    if (remoteBusy) return;
    remoteAbort.current?.abort();
    const controller = new AbortController();
    remoteAbort.current = controller;
    setRemoteBusy(true); setRemoteNote('正在加载远程库…');
    try {
      const cat = await fetchRemoteCatalog(url, controller.signal);
      if (controller.signal.aborted) return;
      setRemoteCatalog(cat);
      saveRemoteLibraryUrl(url);
      setRemoteNote(`已加载 ${cat.media.length} 张图、${cat.prefabs.length} 件元件${cat.exportedAt ? ` · ${new Date(cat.exportedAt).toLocaleString()}` : ''}`);
    } catch (e) {
      if (!controller.signal.aborted) setRemoteNote(e instanceof Error ? e.message : '远程库加载失败');
    } finally {
      if (remoteAbort.current === controller) { remoteAbort.current = null; setRemoteBusy(false); }
    }
  }

  useEffect(() => {
    if (scope !== 'remote' || remoteCatalog || remoteBusy || !remoteUrl.trim()) return;
    void loadRemote();
  }, [scope]); // eslint-disable-line react-hooks/exhaustive-deps

  function remoteThumbFor(p: ObjectPrefab): string | undefined {
    const id = prefabThumbnailMediaId(p, mediaById);
    return id ? remoteCatalog?.media.find((m) => m.id === id)?.url : undefined;
  }

  function importRemotePrefab(p: ObjectPrefab, target: 'project' | 'global' = 'project') {
    if (!remoteCatalog) return;
    if (target === 'project' && !canEditMap(getUI())) { toast('当前是只读状态，不能改本工程'); return; }
    const media = mediaForRemotePrefab(p, remoteCatalog);
    if (target === 'global') {
      const ids = addRemotePrefabsToGlobal([p], media);
      if (ids.length) toast('已引用到全局库');
      return;
    }
    const ids = addRemotePrefabsToProject([p], media);
    if (!ids[0]) { toast('没能引用这个元件'); return; }
    setEditing(null);
    setUI({ pendingPrefab: ids[0], pendingGlobalPrefab: null, pendingCombo: null, tool: 'select' });
    toast('已引用到本工程；点地图放置');
  }

  function importRemoteMedia(m: MediaItem) {
    if (!canEditMap(getUI())) { toast('当前是只读状态，不能改本工程'); return; }
    const entry = remoteCatalog?.media.find((x) => x.id === m.id);
    if (!entry) { toast('远程库里找不到这张图'); return; }
    const added = addRemoteMediaToProject([remoteMediaToMeta(entry)]);
    toast(added ? '已引用到本工程媒体库' : '这张图已经在工程里了');
  }

  function commitComboName() {
    if (!comboEditing) return;
    const name = comboEditing.name.trim();
    if (!name) { toast('组合模板的名字不能为空'); return; }
    if (renameCombo(comboEditing.id, name)) toast('已重命名组合模板');
    setComboEditing(null);
  }

  const indexContext = scope === 'project'
    ? buildIndexContext(w)
    : scope === 'global'
      ? buildIndexContextFor(global.media, global.prefabs)
      : buildIndexContextFor(remoteCatalog?.media ?? [], remotePrefabs);

  function copyContext() {
    navigator.clipboard?.writeText(indexContext).then(
      () => setAiNote('清单已复制。交给 AI 后，把它回的分类 JSON 贴到下面。'),
      () => setAiNote('浏览器没让复制，手动全选上面的文本框复制也一样。'),
    );
  }

  function applyParsed(text: string, source: string) {
    if (scope === 'remote') { setAiNote('远程库是只读目录：先把元件/贴图引用到本工程，再分类。'); return; }
    const parsed = parseIndexReply(text);
    if ('error' in parsed) { setAiNote(`${source}：${parsed.error}`); return; }
    const r = scope === 'project' ? applyIndexReply(parsed) : applyGlobalAssignments(parsed);
    setAiNote(`${source}：应用了 ${r.media} 张贴图、${r.prefabs} 件元件${r.unknown.length ? `；有 ${r.unknown.length} 个 id 没对上：${r.unknown.slice(0, 3).join('、')}${r.unknown.length > 3 ? '…' : ''}` : ''}。`);
  }

  function applyReply() {
    applyParsed(reply, '贴回的 JSON');
    setReply('');
  }

  function openImporter() {
    setImpOpen(true); setDrafts([]); setImpFiles([]); setImpStripRoot(false); setImpNote(''); setImpSkipped(new Set());
    setImpTarget(scope === 'global' ? 'global' : scope === 'project' && !edit ? 'global' : 'project'); setImpW(1); setImpH(1); setImpHeight(1);
  }

  function useFiles(files: ImportFile[], stripRoot: boolean): string | undefined {
    const LIMIT = 400;
    if (files.length > LIMIT) { const err = `一次最多 ${LIMIT} 张，这次有 ${files.length} 张；先挑一个更小的文件夹。`; setImpNote(err); return err; }
    if (!files.length) { const err = '这个文件夹/zip 里没有图片。'; setImpNote(err); return err; }
    setImpFiles(files); setImpStripRoot(stripRoot);
    setDrafts(parseImportFiles(files, { stripRoot }));
    setImpNote('');
    return undefined;
  }

  function changeStripRoot(next: boolean) {
    setImpStripRoot(next);
    setDrafts(parseImportFiles(impFiles, { stripRoot: next }));
    setImpSkipped(new Set());
    setImpNote(next && impRoot ? `已去掉最外层目录「${impRoot}」。` : '保留最外层目录。');
  }

  function pickFolder(e: React.ChangeEvent<HTMLInputElement>) {
    const list = Array.from(e.target.files ?? []);
    e.target.value = '';
    useFiles(list.map((f) => ({ path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name, file: f })), true);
  }

  async function readZipImages(file: File): Promise<ImportFile[]> {
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(file);
    const entries = Object.values(zip.files).filter((x) => !x.dir && /\.(png|jpe?g|webp|gif|avif)$/i.test(x.name) && !x.name.includes('__MACOSX'));
    const files: ImportFile[] = [];
    for (const entry of entries.slice(0, 401)) files.push({ path: entry.name, file: await entry.async('blob') });
    return files;
  }

  async function pickZip(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImpBusy(true); setImpNote('正在读 zip…');
    try {
      const files = await readZipImages(file);
      useFiles(files, suggestStripRoot(file.name, files));
    }
    catch (err) { setImpNote(`zip 读不了：${err instanceof Error ? err.message : '格式不对'}`); }
    finally { setImpBusy(false); }
  }

  /** 全局库的「导入库」：先看有没有 library.json。没有就转成散图批量导入。 */
  async function pickLibrary(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setLibBusy(true); setLibNote('正在看是不是库文件…');
    try {
      const info = await inspectLibraryZip(file);
      if (!info) {
        // 没有 library.json：这是普通图片 zip，走批量导入，不再要求作者手动拆。
        const files = await readZipImages(file);
        const err = useFiles(files, suggestStripRoot(file.name, files));
        if (err) { setLibNote(err); return; }
        setImpOpen(true); setImpTarget('global'); setImpW(1); setImpH(1); setImpHeight(1);
        setImpSkipped(new Set());
        setImpNote('这个 zip 里没有 library.json：已按散图批量导入，AI 会先读文件夹和命名再补分类。');
        setLibNote('');
        return;
      }
      setLibFile({ file, info });
      setLibConfirmOverwrite(false);
      setLibNote('');
    } catch (err) {
      setLibNote(`读不了这个文件：${err instanceof Error ? err.message : '格式不对'}`);
    } finally {
      setLibBusy(false);
    }
  }

  async function runLibraryImport(mode: 'merge' | 'overwrite') {
    if (!libFile) return;
    setLibBusy(true);
    setLibNote(mode === 'overwrite' ? '正在覆盖导入…' : '正在合并导入…');
    const before = global.prefabs.length;
    try {
      const r = await importGlobalLibrary(libFile.file, mode);
      const tail = `${r.dropped ? `；跳过 ${r.dropped} 件缺图的元件` : ''}${r.missing.length ? `；缺 ${r.missing.length} 张图（${r.missing.slice(0, 3).join('、')}）` : ''}`;
      setLibNote(mode === 'overwrite'
        ? `覆盖导入：${r.prefabs} 件、${r.media} 张图；原有 ${before} 件已清空${tail}。`
        : `合并导入：${r.prefabs} 件、${r.media} 张图${tail}。同 id 的按文件里的覆盖。`);
      setLibFile(null); setLibConfirmOverwrite(false);
      if (mode === 'overwrite') { setEditing(null); setUI({ pendingGlobalPrefab: null }); }
      toast(mode === 'overwrite' ? '已覆盖全局库' : '已合并到全局库');
    } catch (err) {
      setLibNote(`${mode === 'overwrite' ? '覆盖' : '合并'}导入失败：${err instanceof Error ? err.message : '文件不对'}`);
    } finally {
      setLibBusy(false);
    }
  }

  function patchDraft(key: string, patch: Partial<ImportDraft>) {
    setDrafts((list) => list.map((d) => (d.key === key ? { ...d, ...patch } : d)));
  }

  function setDraftRole(key: string, file: ImportFile, role: ImportRole | null) {
    setDrafts((list) => list.map((d) => (d.key === key ? assignImportRole(d, file, role) : d)));
  }

  async function runImport() {
    if (impTarget === 'project' && !canEditMap(getUI())) { setImpNote('当前是只读状态，不能改本工程；可以导入到全局库。'); return; }
    const selected = drafts.filter((d) => !impSkipped.has(d.key));
    if (!selected.length) { setImpNote('没有勾选要导入的物件。'); return; }
    setImpBusy(true); setImpNote('正在导入…');
    const r = await commitImport(selected, { w: impW, h: impH, height: impHeight }, impTarget);
    setImpBusy(false);
    const note = `导入了 ${r.prefabs} 件物件、${r.media} 张图${r.skipped.length ? `；跳过 ${r.skipped.length} 件：${r.skipped.slice(0, 3).join('、')}${r.skipped.length > 3 ? '…' : ''}` : ''}${r.errors.length ? `；出错：${r.errors.slice(0, 2).join('；')}` : ''}。`;
    setImpNote(note);
    if (r.prefabs) {
      toast(impTarget === 'global' ? '已导入全局库' : '已导入本工程');
      // 全部成功就收窗，避免再点一次重复导入；有跳过/出错时留着让作者补。
      if (!r.skipped.length && !r.errors.length) {
        setDrafts([]); setImpFiles([]); setImpOpen(false);
      }
    }
  }

  async function exportLib() {
    setLibBusy(true); setLibNote('正在打包库…');
    try {
      const r = await exportGlobalLibrary();
      setLibNote(`已导出 ${r.prefabs} 件、${r.media} 张图（${Math.round(r.bytes / 1024)} KB）${r.missing ? `；缺 ${r.missing} 张图，跳过 ${r.dropped} 件坏元件` : ''}。`);
      toast('素材库已导出');
    } catch (e) {
      setLibNote(`导出失败：${e instanceof Error ? e.message : '未知错误'}`);
    } finally {
      setLibBusy(false);
    }
  }

  async function aiOrganizeAll() {
    if (impAiBusy) return;
    const active = drafts.filter((d) => !impSkipped.has(d.key) && !!(d.top || d.front || d.shadow || d.extras.length));
    if (!active.length) { setImpNote('没有可看的图。'); return; }
    const plan = planDraftAI(drafts, impSkipped);
    if (!plan.needs) { setImpNote('文件夹和命名已经完整，不用 AI。'); return; }
    if (!plan.requests) { setImpNote('没有能自动补的项：缺顶视/缺用途的图请在下面手动指定。'); return; }

    setImpAiBusy(true); setImpNote('正在读文件夹和命名，准备缩略图…');
    const controller = new AbortController();
    impAiAbort.current = controller;
    const working = drafts.map((d) => ({ ...d }));
    const activeKeys = new Set(active.map((d) => d.key));
    let folderChanged = 0, catChanged = 0, nameChanged = 0, roleFilled = 0, roleTop = 0;
    let processed = 0;

    try {
      // 1) 弱目录先按组认：一组只发一张代表图，认完套给整组，不用每张都看。
      const weakFolders = new Map<string, ImportDraft[]>();
      for (const d of active) {
        if (!d.category || !isWeakCategory(d.category)) continue;
        const list = weakFolders.get(d.category) ?? [];
        list.push(d);
        weakFolders.set(d.category, list);
      }
      const folderEntries = [...weakFolders.entries()];
      for (let start = 0; start < folderEntries.length; start += 12) {
        const chunk = folderEntries.slice(start, start + 12);
        const items: FolderGuessItem[] = [];
        const meta = new Map<string, { keys: string[]; folder: string }>();
        for (const [folder, list] of chunk) {
          const sample = list.find((d) => d.top || d.front || d.shadow || d.extras[0]);
          if (!sample) continue;
          const file = sample.top ?? sample.front ?? sample.shadow ?? sample.extras[0];
          try {
            const image = await makeThumbnail(file.file);
            const id = `f${items.length}`;
            items.push({
              id, folder, count: list.length,
              names: list.map((d) => d.name).slice(0, 8),
              paths: list.flatMap(draftPaths).slice(0, 12),
              image,
            });
            meta.set(id, { keys: list.map((d) => d.key), folder });
          } catch { /* 代表图读不出来，整组留给逐件看 */ }
        }
        if (!items.length) continue;
        setImpNote(`AI 正在认文件夹 ${Math.min(start + chunk.length, folderEntries.length)}/${folderEntries.length} 组…`);
        const r = await requestFolderClassify(aiSettings, items, impAiKey, controller.signal, cats, true);
        if ('error' in r && typeof r.error === 'string') throw new Error(r.error);
        const suggestions = r as Record<string, { category?: string }>;
        for (const [id, suggestion] of Object.entries(suggestions)) {
          const m = meta.get(id);
          if (!m) continue;
          for (const key of m.keys) {
            const idx = working.findIndex((d) => d.key === key);
            if (idx < 0) continue;
            const merged = mergeDraftSuggestion(working[idx], suggestion);
            if (merged.changedCategory) {
              working[idx] = { ...working[idx], category: merged.category };
              folderChanged++;
            }
          }
        }
        processed += items.length;
      }
      if (folderChanged) setDrafts([...working]);

      // 2) 逐件只补还缺的：空分类、弱目录没被认出来、或名字还是 IMG_1234。
      const itemCandidates = working.filter((d) => {
        if (!activeKeys.has(d.key) || draftIsComplete(d)) return false;
        if (d.category && isWeakCategory(d.category)) return true;
        return draftNeedsCategory(d) || draftNeedsName(d);
      });
      for (let start = 0; start < itemCandidates.length; start += 12) {
        const chunk = itemCandidates.slice(start, start + 12);
        const items: DraftGuessItem[] = [];
        const keyById = new Map<string, string>();
        for (const d of chunk) {
          const file = d.top ?? d.front ?? d.shadow ?? d.extras[0];
          if (!file) continue;
          try {
            const image = await makeThumbnail(file.file);
            const id = `d${items.length}`;
            items.push({
              id, name: d.name, category: d.category, image,
              folder: d.category || '',
              paths: draftPaths(d),
              roles: [d.top ? '顶视' : '', d.front ? '立面' : '', d.shadow ? '影子' : ''].filter(Boolean),
              hasTop: !!d.top,
            });
            keyById.set(id, d.key);
          } catch { /* 这张读不出来，跳过 */ }
        }
        if (!items.length) continue;
        setImpNote(`AI 正在整理 ${Math.min(start + chunk.length, itemCandidates.length)}/${itemCandidates.length} 件…`);
        const r = await requestDraftClassify(aiSettings, items, impAiKey, controller.signal, cats, true);
        if ('error' in r && typeof r.error === 'string') throw new Error(r.error);
        const suggestions = r as Record<string, { name?: string; category?: string }>;
        for (const [id, suggestion] of Object.entries(suggestions)) {
          const key = keyById.get(id);
          if (!key) continue;
          const idx = working.findIndex((d) => d.key === key);
          if (idx < 0) continue;
          const merged = mergeDraftSuggestion(working[idx], suggestion);
          if (merged.changedCategory) catChanged++;
          if (merged.changedName) nameChanged++;
          working[idx] = { ...working[idx], name: merged.name, category: merged.category };
        }
        processed += items.length;
      }
      if (catChanged || nameChanged) setDrafts([...working]);

      // 3) 同一件里没标用途的图，一次判 top / front / shadow；已定的用途不动。
      const roleCandidates = working.filter((d) => activeKeys.has(d.key) && d.extras.length > 0);
      let roleIndex = 0;
      while (roleIndex < roleCandidates.length) {
        const groups: RoleGuessGroup[] = [];
        const meta = new Map<string, { key: string; files: Map<string, ImportFile> }>();
        const chunk = roleCandidates.slice(roleIndex, roleIndex + 4);
        for (const d of chunk) {
          const images: Array<{ id: string; path: string; image: string; role?: ImportRole }> = [];
          const files = new Map<string, ImportFile>();
          // 已知用途只给 AI 当上下文，不发给它；它只判 extras。
          for (const role of ['top', 'front', 'shadow'] as ImportRole[]) {
            const known = d[role];
            if (known) images.push({ id: `k${role}`, path: known.path, image: '', role });
          }
          let unresolvedNo = 0;
          for (const f of d.extras.slice(0, 4)) {
            try {
              const image = await makeThumbnail(f.file);
              const iid = `i${unresolvedNo++}`;
              images.push({ id: iid, path: f.path, image });
              files.set(iid, f);
            } catch { /* 这张读不出来，留给手动 */ }
          }
          if (!files.size) continue;
          const id = `g${groups.length}`;
          groups.push({ id, name: d.name, category: d.category, images });
          meta.set(id, { key: d.key, files });
        }
        roleIndex += chunk.length;
        if (!groups.length) continue;
        setImpNote(`AI 正在判角色 ${Math.min(roleIndex, roleCandidates.length)}/${roleCandidates.length} 组…`);
        const r = await requestRoleClassify(aiSettings, groups, impAiKey, controller.signal, true);
        if ('error' in r && typeof r.error === 'string') throw new Error(r.error);
        const suggestions = r as Record<string, Record<string, ImportRole>>;
        for (const [gid, roles] of Object.entries(suggestions)) {
          const m = meta.get(gid);
          if (!m) continue;
          const idx = working.findIndex((d) => d.key === m.key);
          if (idx < 0) continue;
          let d = working[idx];
          const used = new Set<string>();
          for (const [iid, role] of Object.entries(roles)) {
            const file = m.files.get(iid);
            if (!file || used.has(file.path) || d[role]) continue;
            d = assignImportRole(d, file, role);
            used.add(file.path);
            roleFilled++;
            if (role === 'top') roleTop++;
          }
          working[idx] = d;
        }
        processed += groups.length;
      }
      setDrafts([...working]);

      const finalActive = working.filter((d) => !impSkipped.has(d.key));
      const noTop = finalActive.filter((d) => !d.top).length;
      const unresolved = finalActive.reduce((n, d) => n + d.extras.length, 0);
      const resolved = finalActive.length - noTop;
      setImpNote(`AI 整理完：${folderChanged + catChanged} 件补/细化分类，${nameChanged} 件改名，${roleFilled} 张图判了用途${roleTop ? `（其中 ${roleTop} 件补了顶视）` : ''}（${resolved}/${finalActive.length} 件已有顶视）${noTop ? `；还有 ${noTop} 件缺顶视` : ''}${unresolved ? `；${unresolved} 张还没定用途` : ''}。确认后点「接受全部并导入」。`);
    } catch (err) {
      if (!controller.signal.aborted) {
        setDrafts([...working]);
        setImpNote(`AI 自动整理失败：${err instanceof Error ? err.message : '未知错误'}${processed ? `（已处理 ${processed} 项，可继续确认）` : ''}`);
      }
    } finally {
      setImpAiBusy(false); impAiAbort.current = null; setImpAiKey('');
    }
  }

  function changeAISettings(patch: Partial<AdvisorSettings>) {
    const next = { ...aiSettings, ...patch };
    setAiSettings(next);
    saveAdvisorSettings(next);
  }

  async function classifyDirect() {
    if (aiBusy) return;
    const controller = new AbortController();
    aiAbort.current = controller;
    setAiBusy(true); setAiErr(''); setAiNote('');
    const key = aiKey.current?.value ?? '';
    if (aiKey.current) aiKey.current.value = '';
    try {
      const text = await requestIndexAI(aiSettings, indexContext, key, controller.signal);
      applyParsed(text, '本场 AI');
    } catch (e) {
      setAiErr(e instanceof Error ? e.message : 'AI 分类失败');
    } finally {
      setAiBusy(false);
      aiAbort.current = null;
    }
  }

  return (
    <Section title="素材索引" extra={scope === 'remote' ? undefined : (
      <button className="small" onClick={() => { setAiOpen(true); setAiNote(''); setReply(''); }} title="把清单交给 AI，把它回的分类 JSON 贴回来">
        AI 分类
      </button>
    )}>
      <div className="pf-scope">
        <button className={`pf-scope-btn ${scope === 'project' ? 'on' : ''}`}
          onClick={() => { setScope('project'); setCat(''); setEditing(null); setUI({ pendingPrefab: null, pendingGlobalPrefab: null, pendingCombo: null }); }}>
          本工程 <span className="pf-count">{w.prefabs?.length ?? 0}</span>
        </button>
        <button className={`pf-scope-btn ${scope === 'global' ? 'on' : ''}`}
          onClick={() => { setScope('global'); setTab(tab === 'combo' ? 'object' : tab); setCat(''); setEditing(null); setComboEditing(null); setComboDelete(null); setUI({ pendingPrefab: null, pendingGlobalPrefab: null, pendingCombo: null }); }}>
          全局库 <span className="pf-count">{global.prefabs.length}</span>
        </button>
        <button className={`pf-scope-btn ${scope === 'remote' ? 'on' : ''}`}
          onClick={() => { setScope('remote'); setTab(tab === 'combo' ? 'object' : tab); setCat(''); setEditing(null); setMediaSel(null); setComboEditing(null); setComboDelete(null); setUI({ pendingPrefab: null, pendingGlobalPrefab: null, pendingCombo: null }); }}>
          远程库 <span className="pf-count">{remoteCatalog?.prefabs.length ?? 0}</span>
        </button>
      </div>
      {scope === 'remote' && (
        <div className="pf-lib-row">
          <input className="pf-search" style={{ flex: '1 1 220px', minWidth: 0 }} value={remoteUrl}
            onChange={(e) => setRemoteUrl(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void loadRemote(); }}
            placeholder="远程库目录地址，如 https://static.game.singularity7.fun/catalogs/latest.json" spellCheck={false} />
          <button className="small" disabled={remoteBusy} onClick={() => void loadRemote()}>{remoteBusy ? '加载中…' : '加载 / 刷新'}</button>
          {remoteUrl && <button className="small" disabled={remoteBusy} onClick={() => { setRemoteCatalog(null); setRemoteUrl(''); saveRemoteLibraryUrl(''); setRemoteNote('已清空远程库地址'); }}>清空</button>}
          <span className="pf-lib-note">{remoteNote}</span>
        </div>
      )}
      {scope !== 'remote' && (
        <div className="pf-lib-row">
          {scope === 'global' && (
            <>
              <button className="small" disabled={libBusy || (!global.prefabs.length && !global.media.length)} onClick={exportLib} title="把全局库打成 .tslib.zip，给另一台机器导入">导出库</button>
              <button className="small" disabled={libBusy} onClick={() => libInput.current?.click()} title="导入另一台机器的素材库；没有 library.json 的普通 zip 会转到批量导入">导入库…</button>
              <input ref={libInput} type="file" accept=".zip,application/zip" style={{ display: 'none' }} onChange={pickLibrary} />
            </>
          )}
          {((edit && scope === 'project') || scope === 'global') && tab === 'object' && (
            <button className="small" onClick={openImporter} title="从一个文件夹或 zip 批量导入散图：名字-顶视 / -立面 / -影子">批量导入图片</button>
          )}
          <span className="pf-lib-note">{libNote}</span>
        </div>
      )}
      <div className="pf-tabs">
        <button className={tab === 'object' ? 'on' : ''} onClick={() => { setTab('object'); setEditing(null); setMediaSel(null); setComboEditing(null); setComboDelete(null); }}>物件</button>
        <button className={tab === 'media' ? 'on' : ''} onClick={() => { setTab('media'); setEditing(null); setComboEditing(null); setComboDelete(null); }}>贴图</button>
        {scope === 'project' && <button className={tab === 'combo' ? 'on' : ''} onClick={() => { setTab('combo'); setEditing(null); setMediaSel(null); setComboEditing(null); setComboDelete(null); }}>组合 <span className="pf-count">{combos.length}</span></button>}
      </div>

      {scope === 'project' && tab === 'combo' && (
        <div className="pf-combos">
          <div className="pf-combo-title">组合模板 <span className="pf-count">{combos.length}</span></div>
          <div className="pf-combo-tools">
            <button className="small" disabled={!selected || !edit}
              title={selected ? '把当前选中的墙、门、家具、触发区按相对位置存成一套' : '先在地图上选中一组'}
              onClick={() => {
                if (!selected) return;
                const cid = saveComboFromSelection(selected.mapId, selectedObjectIds(selected));
                // 存完只 disarm，不自动把模板拿在手上：否则点空白取消选择会直接叠出一整套。
                if (cid) setUI({ pendingCombo: null, pendingPrefab: null, pendingGlobalPrefab: null, tool: 'select' });
              }}>＋ 存当前选中为一组</button>
            <label>放置旋转 <select value={comboRot} onChange={(e) => {
              const r = Number(e.target.value) as ComboRotation;
              setComboRot(r);
              if (ui.pendingCombo) setUI({ pendingCombo: { ...ui.pendingCombo, rotate: r } });
            }}>
              <option value={0}>0°</option><option value={90}>顺时针 90°</option><option value={180}>180°</option><option value={270}>顺时针 270°</option>
            </select></label>
            <label className="check"><input type="checkbox" checked={comboMirror} onChange={(e) => {
              setComboMirror(e.target.checked);
              if (ui.pendingCombo) setUI({ pendingCombo: { ...ui.pendingCombo, mirror: e.target.checked } });
            }} /> 镜像</label>
            <div className="pf-combo-transform">
              <span className="pf-combo-transform-label">选中组</span>
              <button className="small" disabled={!selected || !edit} title="按选中组外框原地转 90°，墙和门一起带"
                onClick={() => { if (selected) transformObjects(selected.mapId, selectedObjectIds(selected), 1, false); }}>90°</button>
              <button className="small" disabled={!selected || !edit} title="按选中组外框原地转 180°，墙和门一起带"
                onClick={() => { if (selected) transformObjects(selected.mapId, selectedObjectIds(selected), 2, false); }}>180°</button>
              <button className="small" disabled={!selected || !edit} title="按选中组外框原地转 270°，墙和门一起带"
                onClick={() => { if (selected) transformObjects(selected.mapId, selectedObjectIds(selected), 3, false); }}>270°</button>
              <button className="small" disabled={!selected || !edit} title="按选中组外框左右镜像，墙和门一起带"
                onClick={() => { if (selected) transformObjects(selected.mapId, selectedObjectIds(selected), 0, true); }}>镜像</button>
            </div>
          </div>
          {combos.length ? (
            <div className="pf-grid">
              {combos.map((c) => comboEditing?.id === c.id ? (
                <div key={c.id} className="pf-editor pf-combo-rename">
                  <div className="pf-editor-title">改名组合模板</div>
                  <Row label="名字"><input autoFocus value={comboEditing.name}
                    onChange={(e) => setComboEditing({ id: c.id, name: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitComboName();
                      if (e.key === 'Escape') { e.stopPropagation(); setComboEditing(null); }
                    }} /></Row>
                  <div className="inline">
                    <button className="small" onClick={commitComboName}>保存</button>
                    <button className="small" onClick={() => setComboEditing(null)}>取消</button>
                  </div>
                </div>
              ) : (
                <div key={c.id} className={`pf-tile ${armedCombo?.id === c.id ? 'on' : ''}`}>
                  <button type="button" className="pf-main pf-combo-card" title={`点一下再点地图放下「${c.name}」${c.w}×${c.h}（${c.objects.length} 件）`}
                    onClick={() => {
                      const next = armedCombo?.id === c.id ? null : { id: c.id, rotate: comboRot, mirror: comboMirror };
                      setUI({ pendingCombo: next, pendingPrefab: null, pendingGlobalPrefab: null, tool: 'select' });
                    }}>
                    <ComboThumb combo={c} />
                    <span className="pf-name">{c.name}</span>
                    <span className="pf-meta">{c.w}×{c.h} · {c.objects.length} 件</span>
                  </button>
                  <div className="pf-card-actions">
                    <button type="button" className="pf-edit-btn" title="重命名这个组合模板" aria-label={`重命名 ${c.name}`}
                      onClick={() => { setComboDelete(null); setComboEditing({ id: c.id, name: c.name }); }}>✎</button>
                    <button type="button" className={`pf-edit-btn ${comboDelete === c.id ? 'danger' : ''}`}
                      title={comboDelete === c.id ? '再点一次删除（地图上已放的实例不动）' : '删除这个组合模板（地图上已放的实例不动）'}
                      aria-label={comboDelete === c.id ? `确认删除 ${c.name}` : `删除 ${c.name}`}
                      onClick={() => {
                        if (comboDelete === c.id) {
                          if (deleteCombo(c.id)) toast('已删除组合模板');
                          setComboDelete(null);
                        } else setComboDelete(c.id);
                      }}>{comboDelete === c.id ? '确认' : '×'}</button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <details className="empty-fold">
              <summary>还没有组合模板</summary>
              <div className="hint">框选墙、门、家具、触发区，点上面「存当前选中为一组」。存好后默认放完即退出，按住 Shift 连放。</div>
            </details>
          )}
        </div>
      )}

      {tab !== 'combo' && <>
        <div className="pf-head">
          <input className="pf-search" value={q} placeholder="搜名字 / 分类" onChange={(e) => setQ(e.target.value)} />
          {edit && scope !== 'remote' && tab === 'object' && (
            <button className="small" disabled={!selected} title={selected ? '把当前选中的物件存成元件' : '先在地图上选中一件物件'}
              onClick={saveCurrentObject}>＋ 存当前物件</button>
          )}
        </div>

        <div className="pf-cats">
          <button className={`pf-cat ${cat === '' ? 'on' : ''}`} onClick={() => setCat('')}>
            全部 <span className="pf-count">{tab === 'media' ? images.length : prefabs.length}</span>
          </button>
          {cats.map((c) => (
            <button key={c} className={`pf-cat ${cat === c ? 'on' : ''}`} style={{ paddingLeft: 8 + depthOf(c) * 11 }}
              onClick={() => setCat(cat === c ? '' : c)} title={c}>
              {c.split('/')[c.split('/').length - 1]} <span className="pf-count">{countOf(c)}</span>
            </button>
          ))}
          {cats.length === 0 && <div className="hint">还没分类。在物件上点 ⋯ 填一个，试试 `家具/卧室` 这种路径。</div>}
        </div>
      </>}


      {tab === 'object' ? (
        <>
          <div className="pf-grid">
            {shownObjects.map((p) => (
              <PrefabTile key={p.id} p={p} armed={p.id === armedId} global={scope === 'global'}
                remote={scope === 'remote'} thumbMediaId={prefabThumbnailMediaId(p, mediaById)}
                thumbUrl={scope === 'remote' ? remoteThumbFor(p) : undefined}
                onPick={() => {
                  if (scope === 'remote') { importRemotePrefab(p); return; }
                  setEditing(null);
                  const next = armedId === p.id ? null : p.id;
                  if (scope === 'project') setUI({ pendingPrefab: next, pendingGlobalPrefab: null, pendingCombo: null, tool: 'select' });
                  else setUI({ pendingGlobalPrefab: next, pendingPrefab: null, pendingCombo: null, tool: 'select' });
                }}
                onEdit={() => beginEdit(p)} />
            ))}
          </div>
          {objects.length === 0 && (
            <details className="empty-fold">
              <summary>{prefabs.length ? '这个分类下没有物件' : scope === 'global' ? '全局库还是空的' : scope === 'remote' ? (remoteCatalog ? '远程库没有物件' : '远程库还没有加载') : '物件库还是空的'}</summary>
              <div className="hint">{prefabs.length ? '换个分类或清空搜索。' : scope === 'global'
                ? '把本工程里的元件「存到全局」，或者批量导入。'
                : scope === 'remote'
                  ? (remoteCatalog ? '远程目录里没有元件；可以到贴图页签引用图片。' : '在上面填远程库目录地址（library.json）再点「加载 / 刷新」。发布用 scripts/library.mjs。')
                  : '摆好一件家具，选中它，再点「＋ 存当前物件」。以后就能从这里拖出来。'}</div>
            </details>
          )}
          {objects.length > CAP && <div className="hint">只画前 {CAP} 件（共 {objects.length} 件）：用搜索或上面的分类缩小范围。</div>}
          {editingPrefab && (
            <div className="pf-editor">
              <div className="pf-editor-title">{editingPrefab.icon} {editingPrefab.name} <span className="muted">{editingPrefab.w}×{editingPrefab.h}</span></div>
              <Row label="名字"><input value={draftName} onChange={(e) => setDraftName(e.target.value)} /></Row>
              <Row label="分类"><input list="pf-cat-list" value={draftCat} placeholder="家具/卧室/床"
                onChange={(e) => setDraftCat(e.target.value)} /></Row>
              <div className="inline">
                <button className="small" onClick={saveEdit}>保存</button>
                <button className="small" disabled={!selected}
                  title={selected ? '用地图上选中的这件，覆盖元件的外观和尺寸' : '先在地图上选中一件物件'}
                  onClick={() => {
                    if (!selected) return;
                    const ok = scope === 'project'
                      ? refreshPrefabFromObject(editingPrefab.id, selected.mapId, selected.id)
                      : refreshGlobalFromObject(editingPrefab.id, selected.mapId, selected.id);
                    if (ok) toast('外观已按当前物件更新（已放下的不会变）');
                  }}>用选中物件刷新</button>
                {scope === 'project' ? (
                  <button className="small" onClick={() => { if (copyPrefabToGlobal(editingPrefab.id)) toast('已复制到全局库'); }}>存到全局</button>
                ) : (
                  <button className="small" onClick={() => { if (copyGlobalPrefabToProject(editingPrefab.id)) toast('已复制到本工程'); }}>存到本工程</button>
                )}
                <button className="danger small" onClick={() => {
                  if (scope === 'project') deletePrefab(editingPrefab.id); else removeGlobalPrefab(editingPrefab.id);
                  setEditing(null);
                }}>删除</button>
              </div>
            </div>
          )}
        </>
      ) : tab === 'media' ? (
        <>
          <div className="pf-grid">
            {shownMedia.map((m) => (
              <button key={m.id} className={`pf-tile pf-media-tile ${m.id === mediaSel ? 'on' : ''}`}
                title={`${m.name}${m.w && m.h ? ` · ${m.w}×${m.h}` : ''}${m.category ? ` · ${m.category}` : ' · 未分类'}`}
                onClick={() => setMediaSel(m.id)}>
                <Thumb mediaId={m.id} url={m.thumbUrl} />
                <span className="pf-name">{m.name}</span>
                <span className="pf-meta">{m.w && m.h ? `${m.w}×${m.h}` : ''}{m.category ? ` · ${m.category}` : ''}</span>
              </button>
            ))}
          </div>
          {mediaList.length === 0 && (
            <details className="empty-fold">
              <summary>{images.length ? '这个分类下没有贴图' : scope === 'global' ? '全局库还没有贴图' : scope === 'remote' ? (remoteCatalog ? '远程库没有贴图' : '远程库还没有加载贴图') : '媒体库还没有图片'}</summary>
              <div className="hint">{images.length ? '换个分类或清空搜索。' : scope === 'global'
                ? '导入元件时图片会一起带进来。'
                : scope === 'remote'
                  ? (remoteCatalog ? '远程目录里没有贴图；可以到物件页签引用元件。' : '先加载远程库目录；贴图会按分类和搜索列出来。')
                  : '先在「媒体库」上传。'}</div>
            </details>
          )}
          {mediaList.length > CAP && <div className="hint">只画前 {CAP} 张（共 {mediaList.length} 张）：用搜索或上面的分类缩小范围。</div>}
          {mediaEditing && (
            <div className="pf-editor">
              <div className="pf-editor-title">{mediaEditing.name} <span className="muted">{mediaEditing.w && mediaEditing.h ? `${mediaEditing.w}×${mediaEditing.h}` : ''}</span></div>
              {scope !== 'remote' && (
                <Row label="分类"><input list="pf-cat-list" value={mediaCat} placeholder="墙面/墙皮"
                  onChange={(e) => setMediaCat(e.target.value)} /></Row>
              )}
              <div className="inline">
                {scope === 'remote' ? (
                  <>
                    <button className="small" onClick={() => importRemoteMedia(mediaEditing)}>引用到本工程</button>
                    <span className="hint">{mediaEditing.remote?.sha256 ? `SHA-256 ${mediaEditing.remote.sha256.slice(0, 12)}…` : '远程引用只读'}</span>
                  </>
                ) : (
                  <>
                    <button className="small" onClick={() => {
                      if (scope === 'project') setMediaCategory(mediaEditing.id, mediaCat); else setGlobalMediaCategory(mediaEditing.id, mediaCat);
                      toast('已归类');
                    }}>保存</button>
                    <button className="small" onClick={() => {
                      if (scope === 'project') setMediaCategory(mediaEditing.id, null); else setGlobalMediaCategory(mediaEditing.id, null);
                      setMediaCat(''); toast('已移到未分类');
                    }}>清空分类</button>
                  </>
                )}
              </div>
            </div>
          )}
        </>
      ) : null}

      <datalist id="pf-cat-list">{cats.map((c) => <option key={c} value={c} />)}</datalist>

      {aiOpen && (
        <div className="modal-back" onClick={() => setAiOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="pf-ai-title">素材索引 · 让 AI 分类（{scope === 'project' ? '本工程' : '全局库'}）</div>
            <div className="hint">两种办法：用本场 AI 直接分（从「启动线上带团」打开的本机地址进），或者把清单复制给任意 AI、把 JSON 贴回来。单文件版没有本机网关，只能用后者。</div>
            <div className="pf-ai-sub">① 直接用本场 AI</div>
            <div className="inline">
              <select style={{ flex: '0 0 150px' }} value={aiSettings.protocol} onChange={(e) => changeAISettings({ protocol: e.target.value as AdvisorSettings['protocol'] })}>
                <option value="responses">Responses</option>
                <option value="chat-completions">Chat Completions</option>
              </select>
              <input style={{ flex: '1 1 160px', minWidth: 0 }} value={aiSettings.model} spellCheck={false}
                onChange={(e) => changeAISettings({ model: e.target.value })} placeholder="模型（如 gpt-4.1-mini）" />
            </div>
            <input style={{ width: '100%', boxSizing: 'border-box', marginTop: 6 }} value={aiSettings.baseURL} spellCheck={false}
              onChange={(e) => changeAISettings({ baseURL: e.target.value })} placeholder="Base URL：https://api.openai.com/v1" />
            <input ref={aiKey} type="password" autoComplete="off" placeholder="API Key（只用于这次请求；留空用启动器的 OPENAI_API_KEY）"
              style={{ width: '100%', boxSizing: 'border-box', marginTop: 6 }} />
            <div className="inline" style={{ marginTop: 6 }}>
              <button className="small" onClick={classifyDirect} disabled={aiBusy}>{aiBusy ? '正在分类…' : '让 AI 分类'}</button>
              {aiErr && <span className="hint" style={{ color: '#c66' }}>{aiErr}</span>}
            </div>
            <div className="pf-ai-sub">② 或者复制清单，贴回 JSON</div>
            <textarea className="pf-ai-context" readOnly value={indexContext} onFocus={(e) => e.target.select()} />
            <div className="inline">
              <button className="small" onClick={copyContext}>复制清单</button>
              <button className="small" onClick={() => setAiOpen(false)}>关闭</button>
            </div>
            <textarea className="pf-ai-reply" value={reply} onChange={(e) => setReply(e.target.value)}
              placeholder={'把 AI 回的 JSON 贴在这里，例如：\n{ "media": { "art-brick": "地面/砖" }, "prefabs": { "pf-bed": "家具/卧室/床" } }'} />
            <div className="inline">
              <button className="small" onClick={applyReply} disabled={!reply.trim()}>应用分类</button>
            </div>
            {aiNote && <div className="hint">{aiNote}</div>}
          </div>
        </div>
      )}

      {libFile && (
        <div className="modal-back" onClick={() => { if (!libBusy) { setLibFile(null); setLibConfirmOverwrite(false); } }}>
          <div className="modal pf-lib-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pf-ai-title">导入库文件</div>
            <div className="hint">「{libFile.file.name}」：{libFile.info.prefabs} 件元件、{libFile.info.media} 张图。</div>
            {!libConfirmOverwrite ? (
              <>
                <div className="hint">合并导入：保留现在的库，同 id 的按文件覆盖。覆盖导入：清空现在这个全局库，只留文件里的东西。</div>
                <div className="inline">
                  <button className="small" disabled={libBusy} onClick={() => runLibraryImport('merge')}>合并导入</button>
                  <button className="danger small" disabled={libBusy} onClick={() => setLibConfirmOverwrite(true)}>覆盖导入</button>
                  <button className="small" disabled={libBusy} onClick={() => { setLibFile(null); setLibConfirmOverwrite(false); }}>取消</button>
                </div>
              </>
            ) : (
              <>
                <div className="hint" style={{ color: '#c66' }}>覆盖会先清空当前全局库（{global.prefabs.length} 件、{global.media.length} 张图）。文件会先完整读一遍，读失败不会动旧的。</div>
                <div className="inline">
                  <button className="danger small" disabled={libBusy} onClick={() => runLibraryImport('overwrite')}>确认覆盖导入</button>
                  <button className="small" disabled={libBusy} onClick={() => setLibConfirmOverwrite(false)}>返回</button>
                </div>
              </>
            )}
            {libNote && <div className="hint">{libNote}</div>}
          </div>
        </div>
      )}

      {impOpen && (
        <div className="modal-back" onClick={() => { if (!impBusy) setImpOpen(false); }}>
          <div className="modal pf-import-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pf-ai-title">批量导入物件</div>
            <div className="hint">
              命名约定：<code>家具/卧室/床-顶视.png</code>、<code>床-立面.png</code>、<code>床-影子.png</code>。
              文件夹名就是分类；只有一张又没标用途的默认当顶视，多张都没标的会在下面问。
            </div>
            <div className="inline">
              <button className="small" disabled={impBusy} onClick={() => folderInput.current?.click()}>选文件夹</button>
              <button className="small" disabled={impBusy} onClick={() => zipInput.current?.click()}>选 zip</button>
              <span className="hint">{drafts.length ? `${drafts.length} 件` : '还没选'}</span>
            </div>
            <input ref={folderInput} type="file" multiple style={{ display: 'none' }} onChange={pickFolder} />
            <input ref={zipInput} type="file" accept=".zip,application/zip" style={{ display: 'none' }} onChange={pickZip} />
            {impRoot && (
              <div className="inline">
                <label className="hint" style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <input type="checkbox" checked={impStripRoot} disabled={impAiBusy || impBusy} style={{ width: 'auto' }}
                    onChange={(e) => changeStripRoot(e.target.checked)} />
                  去掉最外层目录「{impRoot}」
                </label>
                <span className="hint">{impStripRoot ? '分类从下一层开始' : '保留它作为分类第一层'}</span>
              </div>
            )}
            <div className="inline">
              <label>脚印 <input type="number" min={1} max={200} value={impW} style={{ width: 54 }}
                onChange={(e) => setImpW(Math.max(1, Math.round(Number(e.target.value) || 1)))} /> × <input type="number" min={1} max={200} value={impH} style={{ width: 54 }}
                onChange={(e) => setImpH(Math.max(1, Math.round(Number(e.target.value) || 1)))} /></label>
              <label>高度 m <input type="number" min={0} step={0.1} value={impHeight} style={{ width: 64 }}
                onChange={(e) => setImpHeight(Math.max(0, Number(e.target.value) || 0))} /></label>
            </div>
            <div className="inline">
              <input type="password" style={{ flex: 1 }} placeholder="API Key（AI 自动整理用；只用于这次请求）"
                value={impAiKey} disabled={impAiBusy} onChange={(e) => setImpAiKey(e.target.value)} autoComplete="off" />
              <button className="small" disabled={impAiBusy || !drafts.length || aiPlan.requests === 0} onClick={aiOrganizeAll}>{impAiBusy ? '正在整理…' : 'AI 自动整理'}</button>
            </div>
            <div className="hint">AI 只整理要整理的部分：弱目录按组认一张代表图，逐件补还缺的分类/名字，再给同组多图判用途；文件夹和命名已经完整的直接沿用。只发 160px 缩略图，整理完你确认后导入。</div>
            {drafts.length > 0 && (
              <div className="hint">
                {aiPlan.needs === 0
                  ? `文件夹和命名已经完整：${aiPlan.complete} 件不用 AI。`
                  : aiPlan.requests === 0
                    ? `没有能自动补的项；${aiPlan.needs} 件缺顶视或用途，请在下面手动指定。`
                    : `AI 将整理 ${aiPlan.needs}/${aiPlan.total} 件，约 ${aiPlan.requests} 次请求；${aiPlan.complete} 件直接沿用文件夹/命名。重复内容命中缓存会少发。`}
              </div>
            )}
            {drafts.length > 0 && (
              <div className="pf-import-summary">
                <span className="pf-chip">共 {stats.total} 件</span>
                <span className="pf-chip ok">已完整 {stats.ready}</span>
                <span className="pf-chip">需确认 {stats.needConfirm}</span>
                {stats.missingTop > 0 && <span className="pf-chip warn">缺顶视 {stats.missingTop}</span>}
                {stats.unresolved > 0 && <span className="pf-chip">待定 {stats.unresolved} 张</span>}
              </div>
            )}
            {drafts.length > 0 && (
              <div className="pf-import-list">
                {drafts.slice(0, 120).map((d) => {
                  const skipped = impSkipped.has(d.key);
                  return (
                    <div className={`pf-import-row ${skipped ? 'off' : ''}`} key={d.key}>
                      <input type="checkbox" checked={!skipped} disabled={impAiBusy || impBusy} title="不勾就不导入这件"
                        onChange={(e) => setImpSkipped((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.delete(d.key); else next.add(d.key);
                          return next;
                        })} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="inline">
                          <input className="pf-import-name" disabled={impAiBusy || impBusy} value={d.name} onChange={(e) => patchDraft(d.key, { name: e.target.value })} />
                          <input list="pf-cat-list" className="pf-import-cat" disabled={impAiBusy || impBusy} value={d.category} placeholder="分类"
                            onChange={(e) => patchDraft(d.key, { category: e.target.value })} />
                        </div>
                        <div className="pf-roles">
                          {(['top', 'front', 'shadow'] as ImportRole[]).map((role) => (
                            <span key={role} className={`pf-role ${d[role] ? 'on' : ''}`}>{d[role] ? ROLE_LABEL[role] : `缺${ROLE_LABEL[role]}`}</span>
                          ))}
                        </div>
                        {!d.top && <div className="hint" style={{ color: '#c66' }}>没有顶视图：这件会跳过；或者在下面把一张图指定成顶视图。</div>}
                        {d.extras.map((f) => (
                          <div className="pf-import-extra" key={f.path}>
                            <span className="pf-import-file" title={f.path}>{f.path.split('/').pop()}</span>
                            <select defaultValue="" disabled={impAiBusy || impBusy} onChange={(e) => {
                              const role = e.target.value as ImportRole | '';
                              if (role) setDraftRole(d.key, f, role);
                            }}>
                              <option value="">这是什么？</option>
                              <option value="top">顶视图</option>
                              <option value="front">立面图</option>
                              <option value="shadow">影子图</option>
                            </select>
                            <button className="pf-edit-btn" title="不用这张"
                              onClick={() => setDrafts((list) => list.map((x) => (x.key === d.key ? { ...x, extras: x.extras.filter((y) => y.path !== f.path) } : x)))}>×</button>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {drafts.length > 120 && <div className="hint">只画前 120 件（共 {drafts.length} 件），导入仍会带上其余已识别的。</div>}
            {impNote && <div className="hint">{impNote}</div>}
            {stats.missingTop > 0 && <div className="hint" style={{ color: '#c66' }}>还有 {stats.missingTop} 件缺顶视：点「导入」会跳过它们；先补一张，或用 AI 判角色。</div>}
            {stats.unresolved > 0 && <div className="hint">还有 {stats.unresolved} 张没定用途：定完才能「接受全部并导入」；直接「导入」会忽略这些图。</div>}
            <div className="inline">
              <label>导入到 <select value={impTarget} disabled={impBusy || impAiBusy} onChange={(e) => setImpTarget(e.target.value as 'project' | 'global')}>
                <option value="project" disabled={!edit}>本工程{edit ? '' : '（只读时不可）'}</option>
                <option value="global">全局库（跨工程）</option>
              </select></label>
              <button className={`small ${canAcceptAll ? 'pf-import-accept' : ''}`} disabled={impBusy || impAiBusy || !drafts.length} onClick={runImport}>
                {impBusy ? '正在…' : canAcceptAll ? '接受全部并导入' : '导入'}
              </button>
              <button className="small" disabled={impBusy || impAiBusy} onClick={() => setImpOpen(false)}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </Section>
  );
}
