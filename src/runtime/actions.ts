import { identityCheck } from '../scene/identity';
import { objectEnabled } from '../core/objectData.js';
import { architectureGeometry, architectureWalls, architectureObjectBounds, isArchitectureObject, openingIsOpen, objectStateError, architectureTransitionError, normalizeArchitectureBounds, clipArchitecture, characterPathClear, furnitureSweepBlocked, setTokenPosition, tokenPosition } from '../scene/architecture';
import { checkArchitecture } from '../core/schema.js';
import type { Draft } from 'immer';
// JSZip 只在导出/导入时用；按需 load，玩家端不需要把 zip 打进主包。
const loadJSZip = async () => (await import('jszip')).default;
import { canEditMap, getUI, getWorld, projectContext, reachableWorlds, replaceWorld, setUI, toast, update, updateMaterialFast, updateTerrainFast, worldContext, type Selection } from '../core/store';
import { blocksMovement, pcWithin } from '../scene/perception';
import { sightCacheFor, viewerOf, visiblePoint } from '../scene/sight';
import { sightCtxFor } from '../scene/sightIndex';
import { subKey, terrainBlocksRect } from '../scene/terrain';
import { groupBounds, hasFineDetail, objectFootprintCells } from '../core/grid';
import { materialAtCell } from '../scene/material';
import { objectRect } from '../scene/architecture';
import { slotProblem } from './mediaSlot';
import { applyKnowledge, type KnowledgeEffect } from '../rules/interaction';
import type { CellGroup, ComboTemplate, Flow, GameMap, LogEntry, MapObject, MediaAttach, MediaMeta, ObjectPrefab, Room, RoomObjectSnapshot, TextureFit, TextureRotation, TextureSpec, Tier, Token, World } from '../core/types';
import { composeTextureOrientation, isTextureRotation, normalizeTextureRotation } from '../core/texture';
import { newObject } from '../core/defaults';
import { NODE_H, NODE_W } from '../rules/flow';
export { NODE_H, NODE_W, reachable } from '../rules/flow';
export { normalizeCategory } from '../core/util';
import { CONN_LABEL, TIERS } from '../core/types';
import { TIER_LABEL } from '../core/types';
import { download, normalizeCategory, uid } from '../core/util';
import { contentKey, delBlob, getRaw, listStored, mediaChanged, putBlobs, remoteUrlOf, storageKey } from './media';
import { appendToGlobal, getPrefabCatalog, replaceGlobalCatalog, replaceGlobalLook } from './prefabLib';
import { buildLibraryZip, readLibraryZip } from './prefabFile';
import { prefabUsedMediaIds } from './prefabMedia';
import { checkRoomObjects, checkWorld, repairDoorOpenStates, repairWorld } from '../core/schema.js';
import { allSlots, dropSlot, loadSlot, saveSlot } from '../core/persist';
import { isOnlineTransport, send } from './sync';
import { migrateWorld } from '../scene/memory';
import { knowledgeLayers, visionMembers } from '../scene/vision';
import { applySlidingMove, seesSlidingObject, slidingPuzzleForObject } from '../scene/sliding';
import { clampHeight, setHeight } from '../scene/height';

export const findMap = (w: World | Draft<World>, id: string) => w.maps.find((m) => m.id === id);
export const findObj = (w: World | Draft<World>, mapId: string, id: string) =>
  findMap(w, mapId)?.objects.find((o) => o.id === id);

export function log(d: Draft<World>, kind: LogEntry['kind'], text: string, mapId?: string) {
  d.log.push({ id: uid(), at: Date.now(), session: d.session, kind, text, mapId });
}

/** 把队伍里所有人的途径标签收集起来，用来判断哪些预测线生效。 */
export function partyTags(w: World) {
  const s = new Set<string>();
  w.party.forEach((p) => p.tags.forEach((t) => s.add(t)));
  return s;
}

// ---------- 物件状态 ----------

/** 当前仍在房间的物件，加上已选排布和复位点跟踪的物件（推出房间也不丢）。 */
export function collectRoomObjects(map: GameMap, room: Room): RoomObjectSnapshot[] {
  const tracked = new Set([...room.reset?.objects ?? [], ...room.layouts?.find((l) => l.id === room.activeLayoutId)?.objects ?? []].map((s) => s.id));
  return map.objects.filter((o) => (tracked.has(o.id) || (() => {
    const bounds = isArchitectureObject(o) ? architectureObjectBounds(map, o) : o;
    for (let y = Math.max(0, bounds.y - (isArchitectureObject(o) ? 1 : 0)); y < Math.min(map.height, bounds.y + bounds.h); y++)
      for (let x = Math.max(0, bounds.x - (isArchitectureObject(o) ? 1 : 0)); x < Math.min(map.width, bounds.x + bounds.w); x++)
        if (map.roomCells[y * map.width + x] === room.id) return true;
    return false;
  })())).map((o) => ({ id: o.id, x: o.x, y: o.y, state: o.state, enabled: o.enabled !== false, ...(o.anchor ? { anchor: { ...o.anchor } } : {}) }));
}

function roomSnapshotError(map: GameMap, room: Room, objects: RoomObjectSnapshot[]): string | null {
  const ids = new Set(objects.map(s => s.id));
  const conflict = map.rooms.find(r => r.id !== room.id && [...r.reset?.objects ?? [], ...r.layouts?.flatMap(l => l.objects) ?? []].some(s => ids.has(s.id)));
  if (conflict) return `物件已属于「${conflict.name}」的排布或复位点，不能跨房间共用`;
  try { checkRoomObjects(map, objects); } catch (e) { return (e as Error).message; }
  return architectureTransitionError(map, { ...map, objects: projectRoomObjects(map, objects) });
}

/** 编辑房间：命名保存当前位置、状态。返回错误；成功返回 null。 */
export function saveRoomLayout(mapId: string, roomId: string, name: string, description?: string): string | null {
  if (getUI().mode !== 'edit' || getUI().trial) return '请在地图编辑中保存排布';
  const m = findMap(getWorld(), mapId), r = m?.rooms.find((r) => r.id === roomId);
  if (!m || !r) return '找不到房间';
  if (!name.trim()) return '请为排布命名';
  const objects = collectRoomObjects(m, r), error = roomSnapshotError(m, r, objects);
  if (error) return error;
  update((d) => {
    const room = findMap(d, mapId)!.rooms.find((r) => r.id === roomId)!;
    (room.layouts ??= []).push({ id: uid(), name: name.trim(), ...(description?.trim() ? { description: description.trim() } : {}), objects });
  });
  return null;
}

export function deleteRoomLayout(mapId: string, roomId: string, layoutId: string): string | null {
  if (getUI().mode !== 'edit' || getUI().trial) return '请在地图编辑中删除排布';
  update((d) => {
    const r = findMap(d, mapId)?.rooms.find((r) => r.id === roomId);
    if (!r) return;
    r.layouts = r.layouts?.filter((l) => l.id !== layoutId);
    if (r.activeLayoutId === layoutId) delete r.activeLayoutId;
  });
  return null;
}

function projectRoomObjects(map: GameMap, objects: RoomObjectSnapshot[]): MapObject[] {
  const snapshots = new Map(objects.map(s => [s.id, s]));
  return map.objects.map(o => {
    const snap = snapshots.get(o.id);
    return snap ? { ...o, ...snap, enabled: snap.enabled !== false } : o;
  });
}

/** Interactive arrangements validate final destinations, not an imagined carrying path. */
function interactiveLayoutError(world: World, map: GameMap, objects: RoomObjectSnapshot[], activationOnly = false): string | null {
  const snapshots = new Map(objects.map(s => [s.id, s]));
  const projected = projectRoomObjects(map, objects);
  const overlap = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
    a.x < b.x + b.w - 1e-8 && a.x + a.w > b.x + 1e-8 && a.y < b.y + b.h - 1e-8 && a.y + a.h > b.y + 1e-8;
  for (const o of projected.filter(o => snapshots.has(o.id) && o.kind === 'object' && !isArchitectureObject(o) && blocksMovement(o) && (!activationOnly || map.objects.find(old => old.id === o.id)?.enabled === false))) {
    if (terrainBlocksRect(world, map, o)) return `「${o.name}」的目标排布被地形挡住了（空白或未登记地形也算挡路）`;
    if (projected.some(other => other.id !== o.id && other.kind === 'object' && !isArchitectureObject(other) && blocksMovement(other) && overlap(o, other)))
      return `「${o.name}」的目标排布与挡路物件相交`;
    if (map.tokens.some(t => { const p = tokenPosition(t); return overlap(o, { x: p.x - 1 / 3, y: p.y - 1 / 3, w: 2 / 3, h: 2 / 3 }); }))
      return `「${o.name}」的目标排布有人，请先让开`;
  }
  return null;
}

/** Ordinary layouts are preparation choices; interactive layouts also run as mechanisms. */
export function applyRoomLayout(mapId: string, roomId: string, layoutId: string): string | null {
  const ui = getUI();
  const world = getWorld(), m = findMap(world, mapId), r = m?.rooms.find(r => r.id === roomId);
  const layout = r?.layouts?.find(l => l.id === layoutId);
  if (!m || !r || !layout) return '找不到房间排布';
  const preparation = ui.mode === 'prep' && !ui.trial;
  const running = ui.mode === 'run' || !!ui.trial;
  if (!preparation && !(layout.interactive && running)) return '普通排布只能在备团、非试玩时选择；带团或试玩仅可切换互动排布';
  if (ui.trial && ui.trial.mapId !== mapId) return '只能操作当前试玩地图的互动排布';
  const error = roomSnapshotError(m, r, layout.objects) ?? interactiveLayoutError(world, m, layout.objects, !layout.interactive);
  if (error) return error;
  update(d => {
    const map = findMap(d, mapId)!, room = map.rooms.find(r => r.id === roomId)!;
    for (const snap of layout.objects) {
      const o = map.objects.find(o => o.id === snap.id)!;
      Object.assign(o, { x: snap.x, y: snap.y, state: snap.state, enabled: snap.enabled !== false });
      if (snap.anchor) o.anchor = { ...snap.anchor }; else delete o.anchor;
    }
    room.activeLayoutId = layoutId;
    if (preparation) room.reset = { at: Date.now(), objects: layout.objects.map(s => ({ ...s })) };
    log(d, 'note', `「${room.name}」${layout.interactive ? '切换互动排布' : '应用排布'}「${layout.name}」`, mapId);
  });
  return null;
}

export function captureRoomReset(mapId: string, roomId: string) {
  const m = findMap(getWorld(), mapId), r = m?.rooms.find((r) => r.id === roomId);
  if (!m || !r) return;
  const objects = collectRoomObjects(m, r), error = roomSnapshotError(m, r, objects);
  if (error) return toast(error);
  update((d) => {
    const room = findMap(d, mapId)!.rooms.find((r) => r.id === roomId)!;
    room.reset = { at: Date.now(), objects };
    log(d, 'note', `记下「${room.name}」的复位点：${objects.length} 个物件`, mapId);
  });
}

/** 把房间里的物件挪回复位点记的位置和状态。记录过状态变化的照样记版本号。 */
export function resetRoom(mapId: string, roomId: string) {
  const map = findMap(getWorld(), mapId), room = map?.rooms.find((r) => r.id === roomId);
  if (!map || !room?.reset) return;
  const error = roomSnapshotError(map, room, room.reset.objects) ?? interactiveLayoutError(getWorld(), map, room.reset.objects, true);
  if (error) return toast(error);
  update((d) => {
    const m = findMap(d, mapId);
    const r = m?.rooms.find((x) => x.id === roomId);
    if (!m || !r?.reset) return;
    let n = 0;
    for (const s of r.reset.objects) {
      const o = m.objects.find((x) => x.id === s.id);
      if (!o) continue;
      const moved = o.x !== s.x || o.y !== s.y || (o.anchor?.x ?? 0) !== (s.anchor?.x ?? 0) || (o.anchor?.y ?? 0) !== (s.anchor?.y ?? 0);
      const restated = o.state !== s.state;
      const toggled = (o.enabled !== false) !== (s.enabled !== false);
      if (!moved && !restated && !toggled) continue;
      o.enabled = s.enabled !== false;
      o.x = s.x; o.y = s.y;
      if (s.anchor) o.anchor = { ...s.anchor }; else delete o.anchor;
      if (restated) { o.state = s.state; o.stateRev = (o.stateRev ?? 0) + 1; }
      n++;
    }
    const matching = (r.layouts ?? []).filter(layout => layout.objects.length > 0 && layout.objects.every(s => {
      const o = m.objects.find(o => o.id === s.id);
      return o && o.x === s.x && o.y === s.y && o.state === s.state && (o.enabled !== false) === (s.enabled !== false);
    }));
    // Prefer the current name when equivalent layouts share an exact arrangement.
    r.activeLayoutId = matching.find(layout => layout.id === r.activeLayoutId)?.id ?? matching[0]?.id;
    log(d, 'note', `复位「${r.name}」：${n} 个物件回到记录的位置和状态`, mapId);
  });
}

/**
 * 框选整片物件：墙、门也会进入选择集合，方便直接存成房间组合模板。
 * 整组拖动和批量套图仍会在调用方过滤建筑件。主选优先普通物件，和点选时「先拿高的」一致。
 */
export function objectsInRect(m: GameMap, rect: { x: number; y: number; w: number; h: number }): string[] {
  const r = { x0: rect.x, y0: rect.y, x1: rect.x + rect.w, y1: rect.y + rect.h };
  const hits = m.objects.filter((o) => objectEnabled(m, o) && (() => {
    const q = objectRect(o);
    return q.x < r.x1 && q.x + o.w > r.x0 && q.y < r.y1 && q.y + o.h > r.y0;
  })());
  hits.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
  return [...new Set(hits.map((o) => o.id))];
}

/** 整组拖动别把任何一件推出地图：把位移夹到整数格可行区间里。
 *  锚点会把实际边界带成小数，所以先取 ceil/floor，再夹，最后才取整——不能先夹小数再 round。 */
export function clampObjectGroupDelta(m: GameMap, ids: readonly string[], dx: number, dy: number): { dx: number; dy: number } {
  const set = new Set(ids);
  const objs = m.objects.filter((o) => set.has(o.id) && !isArchitectureObject(o));
  if (!objs.length) return { dx: 0, dy: 0 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const o of objs) {
    const q = objectRect(o);
    minX = Math.min(minX, q.x); minY = Math.min(minY, q.y);
    maxX = Math.max(maxX, q.x + o.w); maxY = Math.max(maxY, q.y + o.h);
  }
  const loX = Math.ceil(-minX), hiX = Math.floor(m.width - maxX);
  const loY = Math.ceil(-minY), hiY = Math.floor(m.height - maxY);
  if (loX > hiX || loY > hiY) return { dx: 0, dy: 0 };
  return {
    dx: Math.max(loX, Math.min(hiX, Math.round(dx))),
    dy: Math.max(loY, Math.min(hiY, Math.round(dy))),
  };
}

/** 跨地图/楼层复制的一组物件：只存作者数据，不带揭示/播放/派生状态。 */
interface CopiedObject {
  data: MapObject;
  groups: CellGroup[];
}
interface ObjectClipboard {
  items: CopiedObject[];
  minX: number;
  minY: number;
  sourceMapId: string;
  sourceName: string;
  sourceWidth: number;
  /** 剪贴板属于哪个工程实例；换工程/重新导入后不能把旧物件贴进新工程。 */
  context: number;
}
let objectClipboard: ObjectClipboard | null = null;

function cloneAuthoredObject(o: MapObject): MapObject {
  const copy = typeof structuredClone === 'function' ? structuredClone(o) : JSON.parse(JSON.stringify(o)) as MapObject;
  copy.id = uid();
  copy.stateRev = 0;
  // 辨识是运行期知识：复制/落模板的新物件不能继承「已经认识」。
  delete copy.identity;
  delete copy.ghost;
  delete copy.textured;
  copy.secrets = (copy.secrets ?? []).map((s) => {
    // 线索 id 在工程里是唯一的；复制出来的物件必须拿新 id，否则两条线索的
    // 揭示/发现记录会互相串。
    const next = { ...s, id: uid() };
    delete next.revealed;
    delete next.discoveries;
    return next;
  });
  copy.media = (copy.media ?? []).map((m) => {
    // 媒体挂载 id 同理：fired 是运行期状态，id 重复会让「只播一次」串到副本上。
    const next = { ...m, id: uid() };
    delete next.fired;
    return next;
  });
  return copy;
}

export type ObjectAlign = 'left' | 'right' | 'top' | 'bottom' | 'hcenter' | 'vcenter' | 'hdistribute' | 'vdistribute';

/** 整组对齐/等距：按真实 1/3 格脚印算目标，先全部校验，全部合法才一次 update、一步撤销。 */
export function alignObjects(mapId: string, ids: readonly string[], mode: ObjectAlign): number {
  const m = findMap(getWorld(), mapId);
  if (!m) return 0;
  const set = new Set(ids);
  const objs = m.objects.filter((o) => set.has(o.id) && !isArchitectureObject(o));
  if (objs.length < 2) return 0;
  // 滑块棋盘的块只能通过棋盘规则移动，不能从另一个入口把棋盘对齐成重叠。
  if (objs.some((o) => slidingPuzzleForObject(m, o.id))) {
    toast('滑块棋盘里的块不能直接对齐，请用棋盘移动');
    return 0;
  }
  const rect3 = (o: MapObject) => {
    const r = objectRect(o);
    return { x: Math.round(r.x * 3), y: Math.round(r.y * 3), w: Math.round(r.w * 3), h: Math.round(r.h * 3) };
  };
  const minX3 = Math.min(...objs.map((o) => rect3(o).x));
  const maxX3 = Math.max(...objs.map((o) => rect3(o).x + rect3(o).w));
  const minY3 = Math.min(...objs.map((o) => rect3(o).y));
  const maxY3 = Math.max(...objs.map((o) => rect3(o).y + rect3(o).h));
  // 计划先落在 1/3 格坐标上；最后再拆成 x/y + anchor，避免浮点四舍五入把边推出去。
  const plan = (o: MapObject, x3: number, y3: number) => {
    const cx3 = Math.max(0, Math.min(m.width * 3 - o.w * 3, Math.round(x3)));
    const cy3 = Math.max(0, Math.min(m.height * 3 - o.h * 3, Math.round(y3)));
    const x = Math.floor(cx3 / 3), y = Math.floor(cy3 / 3);
    return { id: o.id, x, y, ax: cx3 - x * 3, ay: cy3 - y * 3 };
  };
  type Plan = ReturnType<typeof plan>;
  const plans: Plan[] = [];
  if (mode === 'hdistribute' || mode === 'vdistribute') {
    if (objs.length < 3) return 0;
    const horizontal = mode === 'hdistribute';
    const sorted = [...objs].sort((a, b) => horizontal ? rect3(a).x - rect3(b).x : rect3(a).y - rect3(b).y);
    const total = horizontal ? maxX3 - minX3 : maxY3 - minY3;
    const sum = sorted.reduce((n, o) => n + (horizontal ? rect3(o).w : rect3(o).h), 0);
    const gap = (total - sum) / (sorted.length - 1);
    let cursor = horizontal
      ? rect3(sorted[0]).x + rect3(sorted[0]).w + gap
      : rect3(sorted[0]).y + rect3(sorted[0]).h + gap;
    for (let i = 1; i < sorted.length - 1; i++) {
      const r = rect3(sorted[i]);
      plans.push(horizontal ? plan(sorted[i], cursor, r.y) : plan(sorted[i], r.x, cursor));
      cursor += (horizontal ? r.w : r.h) + gap;
    }
  } else {
    for (const o of objs) {
      const r = rect3(o);
      let x3 = r.x, y3 = r.y;
      if (mode === 'left') x3 = minX3;
      else if (mode === 'right') x3 = maxX3 - r.w;
      else if (mode === 'hcenter') x3 = Math.round((minX3 + maxX3 - r.w) / 2);
      else if (mode === 'top') y3 = minY3;
      else if (mode === 'bottom') y3 = maxY3 - r.h;
      else if (mode === 'vcenter') y3 = Math.round((minY3 + maxY3 - r.h) / 2);
      plans.push(plan(o, x3, y3));
    }
  }
  // 所有目标位置先验证：家具不能扫过墙/关闭的门。只要有一件不合法，整批不动。
  if (plans.some((p) => {
    const o = objs.find((x) => x.id === p.id)!;
    const moved = p.x !== o.x || p.y !== o.y
      || p.ax !== (o.anchor?.x ?? 0) || p.ay !== (o.anchor?.y ?? 0);
    return moved && o.kind === 'object'
      && furnitureSweepBlocked(m, o, p.x, p.y, { x: p.ax, y: p.ay });
  })) {
    toast('对齐会撞到墙或关闭的门，先移开障碍');
    return 0;
  }
  let changed = 0;
  update((d) => {
    const mm = findMap(d, mapId);
    if (!mm) return;
    for (const p of plans) {
      const o = mm.objects.find((x) => x.id === p.id);
      if (!o) continue;
      if (o.x === p.x && o.y === p.y && (o.anchor?.x ?? 0) === p.ax && (o.anchor?.y ?? 0) === p.ay) continue;
      o.x = p.x; o.y = p.y;
      if (p.ax || p.ay) o.anchor = { x: p.ax, y: p.ay }; else delete o.anchor;
      changed++;
    }
  });
  return changed;
}

/**
 * 整组旋转/镜像：以选中组外框的左上角为基准，90° 的整数倍转，墙和门一起带。
 * 家具的 w/h 会跟着 90° 交换；墙的门洞 offset 不动，靠父墙几何一起转。
 * 只在不同时改尺寸/位置能放下、且不压墙/门时才写回；一步撤销。
 */
export function transformObjects(mapId: string, ids: readonly string[], rotate: number, mirror: boolean): number {
  const ui = getUI();
  if (ui.trial || !canEditMap(ui)) return 0;
  const m = findMap(getWorld(), mapId);
  if (!m) return 0;
  const q = ((Math.trunc(rotate) % 4) + 4) % 4;
  if (!q && !mirror) return 0;

  const picked = new Set(ids);
  // 选门带父墙，选墙带门；固定点闭包，避免只转一半。
  for (let grew = true; grew;) {
    grew = false;
    for (const o of m.objects) {
      if (!picked.has(o.id)) continue;
      if (o.geometry) for (const d of m.objects) {
        if (d.opening?.wallId === o.id && !picked.has(d.id)) { picked.add(d.id); grew = true; }
      }
      if (o.opening && !picked.has(o.opening.wallId)) { picked.add(o.opening.wallId); grew = true; }
    }
  }
  const objs = m.objects.filter((o) => picked.has(o.id));
  if (!objs.length) return 0;
  if (objs.some((o) => slidingPuzzleForObject(m, o.id))) {
    toast('滑块棋盘里的块不能整组旋转，请用棋盘移动');
    return 0;
  }

  /** 墙用中心线端点；门用父墙上的开洞段；普通物件用真实脚印。单位都是 1/3 格。 */
  const span3 = (o: MapObject) => {
    if (o.geometry) {
      const a = o.geometry.a, b = o.geometry.b;
      return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
    }
    if (o.opening) {
      const wall = architectureWalls(m).find((w) => w.id === o.opening!.wallId);
      if (wall) {
        const dx = Math.sign(wall.b.x - wall.a.x), dy = Math.sign(wall.b.y - wall.a.y);
        const a = { x: wall.a.x + dx * o.opening.offset, y: wall.a.y + dy * o.opening.offset };
        const b = { x: a.x + dx * o.opening.width, y: a.y + dy * o.opening.width };
        return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
      }
    }
    const r = objectRect(o);
    return { x: Math.round(r.x * 3), y: Math.round(r.y * 3), w: Math.round(r.w * 3), h: Math.round(r.h * 3) };
  };
  const spans = objs.map(span3);
  const minX3 = Math.min(...spans.map((r) => r.x));
  const minY3 = Math.min(...spans.map((r) => r.y));
  const maxX3 = Math.max(...spans.map((r) => r.x + r.w));
  const maxY3 = Math.max(...spans.map((r) => r.y + r.h));
  const W3 = maxX3 - minX3, H3 = maxY3 - minY3;
  if (W3 <= 0 && H3 <= 0) return 0;
  const outW = q % 2 ? H3 : W3, outH = q % 2 ? W3 : H3;
  if (outW > m.width * 3 || outH > m.height * 3) {
    toast('整组旋转/镜像后比地图还大，放不下');
    return 0;
  }
  const originX = Math.max(0, Math.min(m.width * 3 - outW, minX3));
  const originY = Math.max(0, Math.min(m.height * 3 - outH, minY3));

  const point = (x: number, y: number) => {
    let px = x - minX3, py = y - minY3;
    if (mirror) px = W3 - px;
    let cw = W3, ch = H3;
    for (let i = 0; i < q; i++) {
      const nx = ch - py, ny = px;
      px = nx; py = ny;
      [cw, ch] = [ch, cw];
    }
    return { x: originX + px, y: originY + py };
  };
  const rect = (x: number, y: number, w: number, h: number) => {
    let px = x - minX3, py = y - minY3, pw = w, ph = h;
    if (mirror) px = W3 - px - pw;
    let cw = W3, ch = H3;
    for (let i = 0; i < q; i++) {
      const nx = ch - py - ph, ny = px, nw = ph, nh = pw;
      px = nx; py = ny; pw = nw; ph = nh;
      [cw, ch] = [ch, cw];
    }
    return { x: originX + px, y: originY + py, w: pw, h: ph };
  };

  const clones = new Map<string, MapObject>();
  for (const o of objs) clones.set(o.id, typeof structuredClone === 'function' ? structuredClone(o) : JSON.parse(JSON.stringify(o)) as MapObject);
  for (const o of clones.values()) {
    if (o.geometry) {
      const a = point(o.geometry.a.x, o.geometry.a.y), b = point(o.geometry.b.x, o.geometry.b.y);
      o.geometry.a = a; o.geometry.b = b;
    } else if (!o.opening) {
      const base = span3(o);
      const nr = rect(base.x, base.y, base.w, base.h);
      const x = Math.floor(nr.x / 3), y = Math.floor(nr.y / 3);
      o.x = x; o.y = y; o.w = nr.w / 3; o.h = nr.h / 3;
      const ax = nr.x - x * 3, ay = nr.y - y * 3;
      if (ax || ay) o.anchor = { x: ax, y: ay }; else delete o.anchor;
    }
  }

  const sw = m.width * 3;
  const nextGroups = new Map<string, CellGroup>();
  for (const g of m.groups ?? []) {
    if (!g.objectId || !clones.has(g.objectId)) continue;
    const cells = new Set<number>();
    for (const key of g.cells) {
      const r = rect(key % sw, Math.floor(key / sw), 1, 1);
      if (r.x < 0 || r.y < 0 || r.x >= sw || r.y >= m.height * 3) continue;
      cells.add(r.y * sw + r.x);
    }
    if (!cells.size) continue;
    const out = [...cells].sort((a, b) => a - b);
    const next: CellGroup = { ...g, cells: out };
    if (g.texture) next.texture = turnedTexture(g.texture, q * 90, mirror);
    const bounds = groupBounds(m.width, out, m.height);
    if (bounds) next.bounds = bounds; else delete next.bounds;
    nextGroups.set(g.id, next);
  }

  // 先造一份完整的候选地图：墙的 x/y/w/h 元数据要按新几何重算，门也跟着父墙走。
  const candidateObjects = m.objects.map((o) => clones.get(o.id) ?? (isArchitectureObject(o) ? (typeof structuredClone === 'function' ? structuredClone(o) : JSON.parse(JSON.stringify(o))) : o));
  const candidate: GameMap = {
    ...m,
    objects: candidateObjects,
    groups: (m.groups ?? []).map((g) => nextGroups.get(g.id) ?? g),
  };
  normalizeArchitectureBounds(candidate);
  if (architectureTransitionError(m, candidate)) {
    toast('整组转完会压到墙、关闭的门或家具，先挪开障碍');
    return 0;
  }
  // 家具转到墙里也要拦：architectureTransitionError 只查“新增墙压家具”，不查移动家具。
  for (const o of clones.values()) {
    if (o.geometry || o.opening) continue;
    const qrect = objectRect(o);
    const hit = architectureGeometry(candidate).some((r) => r.blocksMove
      && qrect.x < r.x + r.w - 1e-8 && qrect.x + qrect.w > r.x + 1e-8
      && qrect.y < r.y + r.h - 1e-8 && qrect.y + qrect.h > r.y + 1e-8);
    if (hit) { toast(`「${o.name}」转完会压在墙或门上`); return 0; }
  }

  update((d) => {
    const mm = findMap(d, mapId);
    if (!mm) return;
    for (const [id] of clones) {
      const live = mm.objects.find((x) => x.id === id);
      const final = candidate.objects.find((x) => x.id === id);
      if (live && final) {
        // Object.assign 不会删字段：转过之后脚印回到整格时，旧 anchor 必须显式拿掉。
        if (final.anchor) live.anchor = final.anchor; else delete live.anchor;
        Object.assign(live, final);
      }
    }
    if (nextGroups.size) mm.groups = (mm.groups ?? []).map((g) => nextGroups.get(g.id) ?? g);
  });
  toast(`整组${q ? `旋转 ${q * 90}°` : ''}${q && mirror ? ' + ' : ''}${mirror ? '镜像' : ''} ${objs.length} 件`);
  return objs.length;
}

/** 批量改物理高度（米）。用途：一排柜子统一 2.4m，不用一件件点。 */
export function setObjectsHeight(mapId: string, ids: readonly string[], height: number): number {
  if (!Number.isFinite(height)) return 0;
  const h = Math.min(1000, Math.max(0, height));
  const set = new Set(ids);
  let changed = 0;
  update((d) => {
    const m = findMap(d, mapId);
    if (!m) return;
    for (const o of m.objects) if (set.has(o.id) && o.kind === 'object' && !isArchitectureObject(o) && o.height !== h) {
      o.height = h; changed++;
    }
  });
  return changed;
}

/** 批量改颜色。只改非建筑件，墙门的材质颜色由建筑层自己管。 */
export function setObjectsColor(mapId: string, ids: readonly string[], color: string): number {
  const set = new Set(ids);
  let changed = 0;
  update((d) => {
    const m = findMap(d, mapId);
    if (!m) return;
    for (const o of m.objects) if (set.has(o.id) && !isArchitectureObject(o) && o.color !== color) {
      o.color = color; changed++;
    }
  });
  return changed;
}

export type ComboRotation = 0 | 90 | 180 | 270;

/** 删掉一个组合模板；不影响已经放到地图上的实例。 */
export function deleteCombo(comboId: string): boolean {
  const w = getWorld();
  if (!w.combos?.some((c) => c.id === comboId)) return false;
  update((d) => { d.combos = (d.combos ?? []).filter((c) => c.id !== comboId); });
  setUI({ pendingCombo: null });
  return true;
}

/** 改组合模板的名字；画布上已经放下的实例不动。 */
export function renameCombo(comboId: string, name: string): boolean {
  const trimmed = name.trim();
  const combo = getWorld().combos?.find((c) => c.id === comboId);
  if (!combo || !trimmed || combo.name === trimmed) return false;
  update((d) => {
    const c = d.combos?.find((x) => x.id === comboId);
    if (c) c.name = trimmed;
  });
  return true;
}



/** 把选中的墙、门、家具、触发区按相对位置存成组合模板。墙会自动带上挂在它上面的门，门也会自动带上父墙。 */
export function saveComboFromSelection(mapId: string, objectIds: readonly string[], name?: string): string | null {
  const ui = getUI();
  if (ui.trial || !canEditMap(ui)) return null;
  const m = findMap(getWorld(), mapId);
  if (!m) return null;
  const picked = new Set(objectIds);
  // 门 ↔ 墙补齐，避免模板里出现没有墙的门或没有门的墙。
  for (let pass = 0; pass < 3; pass++) {
    for (const o of m.objects) {
      if (!picked.has(o.id)) continue;
      if (o.opening?.wallId) picked.add(o.opening.wallId);
      if (o.geometry?.kind === 'wall') for (const d of m.objects) if (d.opening?.wallId === o.id) picked.add(d.id);
    }
  }
  const objs = m.objects.filter((o) => picked.has(o.id));
  if (!objs.length) return null;
  // 普通物件要按 anchor 后的真实小格脚印算包围盒；建筑件继续按几何算。
  const rects = objs.map((o) => isArchitectureObject(o) ? architectureObjectBounds(m, o) : objectRect(o));
  const minX = Math.floor(Math.min(...rects.map((r) => r.x)));
  const minY = Math.floor(Math.min(...rects.map((r) => r.y)));
  const maxX = Math.ceil(Math.max(...rects.map((r) => r.x + r.w)));
  const maxY = Math.ceil(Math.max(...rects.map((r) => r.y + r.h)));
  const w = Math.max(1, maxX - minX), h = Math.max(1, maxY - minY);
  const ids = new Map<string, string>();
  for (const o of objs) ids.set(o.id, uid());
  const objects: MapObject[] = objs.map((o) => {
    const copy = cloneAuthoredObject(o);
    copy.id = ids.get(o.id)!;
    if (!o.geometry && !o.opening) {
      copy.x = o.x - minX; copy.y = o.y - minY;
    } else {
      const r = architectureObjectBounds(m, o);
      copy.x = r.x - minX; copy.y = r.y - minY; copy.w = r.w; copy.h = r.h;
    }
    if (copy.geometry) {
      copy.geometry.a.x -= minX * 3; copy.geometry.a.y -= minY * 3;
      copy.geometry.b.x -= minX * 3; copy.geometry.b.y -= minY * 3;
    }
    if (copy.opening) copy.opening.wallId = ids.get(copy.opening.wallId) ?? copy.opening.wallId;
    return copy;
  });
  const sw = m.width * 3;
  const groups: CellGroup[] = [];
  for (const g of m.groups ?? []) {
    if (!g.objectId || !ids.has(g.objectId)) continue;
    const cells = g.cells.flatMap((key) => {
      const x = key % sw - minX * 3, y = Math.floor(key / sw) - minY * 3;
      return x >= 0 && y >= 0 && x < w * 3 && y < h * 3 ? [y * w * 3 + x] : [];
    });
    if (!cells.length) continue;
    const next: CellGroup = { ...g, id: uid(), objectId: ids.get(g.objectId)!, cells };
    const bounds = groupBounds(w, cells, h);
    if (bounds) next.bounds = bounds; else delete next.bounds;
    groups.push(next);
  }
  const combo: ComboTemplate = {
    id: uid(), name: (name?.trim() || `${objs[0].name}组合`), w, h, objects, groups: groups.length ? groups : undefined,
    createdAt: Date.now(),
  };
  update((d) => { d.combos = [...(d.combos ?? []), combo]; });
  toast(`已存成组合模板「${combo.name}」（${w}×${h}）`);
  return combo.id;
}

/** 把组合模板放到目标地图。rotate 是顺时针；mirror 先左右翻，再旋转。 */
export function stampCombo(mapId: string, comboId: string, x: number, y: number, rotate: ComboRotation = 0, mirror = false): string[] | { error: string } {
  const ui = getUI();
  if (ui.trial || !canEditMap(ui)) return { error: '当前状态不能放组合模板' };
  const w = getWorld(), dst = findMap(w, mapId);
  const combo = w.combos?.find((c) => c.id === comboId);
  if (!dst || !combo) return { error: '组合模板不见了' };
  if (!Number.isFinite(x) || !Number.isFinite(y)
    || Math.floor(x) < 0 || Math.floor(y) < 0
    || Math.floor(x) >= dst.width || Math.floor(y) >= dst.height) {
    return { error: '落点在地图外' };
  }
  const W3 = combo.w * 3, H3 = combo.h * 3;
  const outW = rotate % 180 ? combo.h : combo.w;
  const outH = rotate % 180 ? combo.w : combo.h;
  if (outW > dst.width || outH > dst.height) return { error: '这个组合比目标地图还大，放不下' };
  const baseX = Math.max(0, Math.min(dst.width - outW, Math.floor(x)));
  const baseY = Math.max(0, Math.min(dst.height - outH, Math.floor(y)));
  const tp = (px: number, py: number) => {
    let nx = mirror ? W3 - px : px;
    if (rotate === 90) return { x: H3 - py, y: nx };
    if (rotate === 180) return { x: W3 - nx, y: H3 - py };
    if (rotate === 270) return { x: py, y: W3 - nx };
    return { x: nx, y: py };
  };
  const tx = (px: number) => px + baseX * 3;
  const ty = (py: number) => py + baseY * 3;
  const ids = new Map<string, string>();
  for (const o of combo.objects) ids.set(o.id, uid());
  const created: MapObject[] = [];
  const walls = new Map<string, MapObject>();
  // 先放墙和普通件；门等墙放完再算实际位置。
  for (const src of combo.objects) {
    if (src.opening) continue;
    const o = cloneAuthoredObject(src);
    o.id = ids.get(src.id)!;
    const sg = src.geometry;
    if (sg) {
      const a = tp(sg.a.x, sg.a.y), b = tp(sg.b.x, sg.b.y);
      o.geometry!.a = { x: tx(a.x), y: ty(a.y) };
      o.geometry!.b = { x: tx(b.x), y: ty(b.y) };
      if (sg.kind === 'wall') walls.set(src.id, o);
    } else {
      const rx = src.x * 3 + (src.anchor?.x ?? 0), ry = src.y * 3 + (src.anchor?.y ?? 0);
      const rw = src.w * 3, rh = src.h * 3;
      const p1 = tp(rx, ry), p2 = tp(rx + rw, ry + rh);
      const fx = Math.min(p1.x, p2.x) + baseX * 3, fy = Math.min(p1.y, p2.y) + baseY * 3;
      const fw = Math.abs(p2.x - p1.x), fh = Math.abs(p2.y - p1.y);
      o.x = Math.floor(fx / 3); o.y = Math.floor(fy / 3);
      o.w = Math.max(1, Math.round(fw / 3)); o.h = Math.max(1, Math.round(fh / 3));
      const ax = ((fx % 3) + 3) % 3, ay = ((fy % 3) + 3) % 3;
      if (ax || ay) o.anchor = { x: ax, y: ay }; else delete o.anchor;
    }
    created.push(o);
  }
  // 门：父墙变换后，沿原方向保留 offset。
  for (const src of combo.objects) {
    if (!src.opening) continue;
    const parent = walls.get(src.opening.wallId);
    if (!parent?.geometry) continue;
    const o = cloneAuthoredObject(src);
    o.id = ids.get(src.id)!;
    o.opening!.wallId = parent.id;
    const a = parent.geometry.a, b = parent.geometry.b;
    const dx = Math.sign(b.x - a.x), dy = Math.sign(b.y - a.y);
    const da = { x: a.x + dx * src.opening.offset, y: a.y + dy * src.opening.offset };
    const db = { x: da.x + dx * src.opening.width, y: da.y + dy * src.opening.width };
    o.x = Math.floor(Math.min(da.x, db.x) / 3);
    o.y = Math.floor(Math.min(da.y, db.y) / 3);
    o.w = Math.max(1, Math.ceil(Math.max(da.x, db.x) / 3) - o.x);
    o.h = Math.max(1, Math.ceil(Math.max(da.y, db.y) / 3) - o.y);
    created.push(o);
  }
  // 模板保存后媒体可能被删：落点时把失效的对象附件剔掉，避免带入空媒体引用。
  const mediaIds = new Set(w.media.map((m) => m.id));
  for (const o of created) if (o.media?.length) o.media = o.media.filter((m) => mediaIds.has(m.mediaId));
  // 物件贴图组：模板里用小格编码，按本次旋转/镜像重编到目标地图的小格。
  const groups: CellGroup[] = [];
  const tw = combo.w * 3;
  for (const g of combo.groups ?? []) {
    const objectId = g.objectId && ids.get(g.objectId);
    if (!objectId) continue;
    if (g.texture?.mediaId && !w.media.some((m) => m.id === g.texture!.mediaId)) continue;
    const cells: number[] = [];
    for (const key of g.cells) {
      const p = tp(key % tw, Math.floor(key / tw));
      const gx = p.x + baseX * 3, gy = p.y + baseY * 3;
      if (gx >= 0 && gy >= 0 && gx < dst.width * 3 && gy < dst.height * 3) cells.push(gy * dst.width * 3 + gx);
    }
    if (!cells.length) continue;
    const next: CellGroup = { ...g, id: uid(), objectId, cells };
    if (g.texture) next.texture = turnedTexture(g.texture, rotate, mirror);
    delete next.sourceId; delete next.textureKey;
    const bounds = groupBounds(dst.width, cells, dst.height);
    if (bounds) next.bounds = bounds; else delete next.bounds;
    groups.push(next);
  }
  // 墙/门的 x/y/w/h 是从几何派生的，旋转后要按新图重算。
  const tmp = { ...dst, objects: [...dst.objects, ...created] };
  for (const o of created) if (isArchitectureObject(o)) Object.assign(o, architectureObjectBounds(tmp, o));
  try { checkArchitecture(tmp); }
  catch (e) { return { error: (e as Error).message }; }
  // 真实脚印检查：普通物件带 anchor 时不能只看 x+w。
  // 建筑件沿地图边缘时，墙体半厚会略微探出画布，允许；只检查它的整格包围盒。
  // 普通物件用 anchor 后的真实脚印，不能拿 x+w 硬套。
  const inside = created.every((o) => {
    const q = isArchitectureObject(o) ? { x: o.x, y: o.y, w: o.w, h: o.h } : objectRect(o);
    return q.x >= -1e-9 && q.y >= -1e-9 && q.x + q.w <= dst.width + 1e-9 && q.y + q.h <= dst.height + 1e-9;
  });
  if (!inside) return { error: '模板里有件放到了地图外' };
  // 只豁免模板内部新墙和新家具的配合；新墙压到目标图原有棋子/家具仍然要拒绝。
  const archOnly = { ...tmp, objects: [...dst.objects, ...created.filter(isArchitectureObject)] };
  const occupancyError = architectureTransitionError(dst, archOnly);
  if (occupancyError) return { error: occupancyError };
  // 新家具也不能塞进目标图原有的墙/关闭门里。
  const existingArch = architectureGeometry(dst).filter((r) => r.blocksMove);
  for (const o of created) {
    if (isArchitectureObject(o) || o.kind !== 'object') continue;
    const q = objectRect(o);
    if (existingArch.some((r) => q.x < r.x + r.w - 1e-8 && q.x + q.w > r.x + 1e-8 && q.y < r.y + r.h - 1e-8 && q.y + q.h > r.y + 1e-8)) {
      return { error: `「${o.name}」压到了目标地图已有的墙或关闭门` };
    }
  }
  // 组合是整套摆放：模板内部的家具可以贴着新墙；目标图原有占用已在上面检查。
  update((d) => {
    const m = findMap(d, mapId);
    if (!m) return;
    m.objects.push(...created);
    m.groups = [...(m.groups ?? []), ...groups];
  }, { skipArchitectureTransition: true });
  const newIds = created.map((o) => o.id);
  const primary = created.find((o) => !isArchitectureObject(o)) ?? created[0];
  if (newIds.length) setUI({ selection: { type: 'object', mapId, id: primary.id, ids: newIds }, tab: 'inspect' });
  toast(`放下组合「${combo.name}」${rotate ? ` · 旋转 ${rotate}°` : ''}${mirror ? ' · 镜像' : ''}`);
  return newIds;
}

/** 当前有没有可粘贴的物件；界面用它决定是否显示提示。 */
export function hasObjectClipboard(): boolean {
  return !!objectClipboard?.items.length && objectClipboard.context === projectContext();
}

/** 复制选中的物件（含物件贴图组）。只拿非建筑件，墙门不进来。 */
export function copyObjectsToClipboard(mapId: string, objectIds: readonly string[]): number {
  if (getUI().trial) { toast('试玩里不能复制到剪贴板'); return 0; }
  const w = getWorld(), m = findMap(w, mapId);
  if (!m) return 0;
  const ids = [...new Set(objectIds)];
  const objs = m.objects.filter((o) => ids.includes(o.id) && !isArchitectureObject(o));
  if (!objs.length) { toast('没有可复制的物件（墙和门洞不参与）'); return 0; }
  const minX = Math.min(...objs.map((o) => o.x));
  const minY = Math.min(...objs.map((o) => o.y));
  const attached = (m.groups ?? []).filter((g) => g.objectId && objs.some((o) => o.id === g.objectId));
  const items = objs.map((o) => ({
    data: cloneAuthoredObject(o),
    groups: attached.filter((g) => g.objectId === o.id).map((g) => ({
      ...g, texture: g.texture ? { ...g.texture } : undefined, cells: [...g.cells],
    })),
  }));
  objectClipboard = { items, minX, minY, sourceMapId: mapId, sourceName: m.name, sourceWidth: m.width, context: projectContext() };
  setUI({ selection: { type: 'object', mapId, id: objs[0].id, ids: objs.map((o) => o.id) }, tab: 'inspect' });
  toast(`已复制 ${objs.length} 件；切到目标地图点一格，⌘V / Ctrl+V 粘贴`);
  return objs.length;
}

/** 把剪贴板里的整组放到目标地图的 (x,y) 作为左上角；返回新选的 id。 */
export function pasteObjectsFromClipboard(mapId: string, x: number, y: number): string[] | { error: string } {
  const ui = getUI();
  if (ui.trial || !canEditMap(ui)) return { error: '当前状态不能粘贴物件' };
  const cb = objectClipboard;
  if (!cb?.items.length) return { error: '剪贴板里还没有物件' };
  if (cb.context !== projectContext()) {
    objectClipboard = null;
    return { error: '剪贴板来自另一个工程；切回来或重新复制一次再贴' };
  }
  const w = getWorld(), dst = findMap(w, mapId);
  if (!dst) return { error: '目标地图不见了' };
  let dx = Math.floor(x - cb.minX), dy = Math.floor(y - cb.minY);
  // 用 anchor 后的真实脚印夹取；x+w 会把带锚点的物件推出地图。
  const rects = cb.items.map((it) => objectRect(it.data));
  const minRectX = Math.min(...rects.map((r) => r.x));
  const minRectY = Math.min(...rects.map((r) => r.y));
  const maxRectX = Math.max(...rects.map((r) => r.x + r.w));
  const maxRectY = Math.max(...rects.map((r) => r.y + r.h));
  if (maxRectX - minRectX > dst.width + 1e-9 || maxRectY - minRectY > dst.height + 1e-9) {
    return { error: '这一组比目标地图还大，放不下' };
  }
  const loX = Math.ceil(-minRectX), hiX = Math.floor(dst.width - maxRectX);
  const loY = Math.ceil(-minRectY), hiY = Math.floor(dst.height - maxRectY);
  if (loX > hiX || loY > hiY) return { error: '这一组在地图里放不下' };
  dx = Math.max(loX, Math.min(hiX, dx));
  dy = Math.max(loY, Math.min(hiY, dy));
  const placed: { data: MapObject; groups: CellGroup[] }[] = [];
  const mediaIds = new Set(w.media.map((m) => m.id));
  for (const item of cb.items) {
    const data = cloneAuthoredObject(item.data);
    data.x += dx; data.y += dy;
    if (data.media?.length) data.media = data.media.filter((m) => mediaIds.has(m.mediaId));
    if (data.kind !== 'zone' && furnitureSweepBlocked(dst, data, data.x, data.y)) {
      return { error: `「${data.name}」在目标位置被墙挡住，换个位置再贴` };
    }
    const groups: CellGroup[] = [];
    for (const g of item.groups) {
      if (g.texture?.mediaId && !w.media.some((m) => m.id === g.texture!.mediaId)) continue;
      // 复制时记下来源地图的小格宽；源地图后来改尺寸/删掉也不影响这一份。
      const sw = cb.sourceWidth * 3;
      const out: number[] = [];
      for (const key of g.cells) {
        const gx = key % sw + dx * 3;
        const gy = Math.floor(key / sw) + dy * 3;
        if (gx >= 0 && gy >= 0 && gx < dst.width * 3 && gy < dst.height * 3) out.push(gy * dst.width * 3 + gx);
      }
      if (!out.length) continue;
      const next: CellGroup = { ...g, id: uid(), objectId: data.id, cells: out };
      delete next.sourceId; delete next.textureKey;
      const bounds = groupBounds(dst.width, out, dst.height);
      if (bounds) next.bounds = bounds; else delete next.bounds;
      groups.push(next);
    }
    placed.push({ data, groups });
  }
  update((d) => {
    const m = findMap(d, mapId);
    if (!m) return;
    m.objects.push(...placed.map((p) => p.data));
    m.groups = [...(m.groups ?? []), ...placed.flatMap((p) => p.groups)];
  });
  const ids = placed.map((p) => p.data.id);
  setUI({ selection: { type: 'object', mapId, id: ids[0], ids }, tab: 'inspect' });
  toast(`已粘贴 ${ids.length} 件`);
  return ids;
}

/** 一次删一组：墙带门一起删，流程图引用、房间复位、记忆投影一起清掉；整组只占一步撤销。 */
export function deleteMapObjects(mapId: string, objectIds: readonly string[]) {
  const ids = [...new Set(objectIds)];
  if (!ids.length) return;
  const map = findMap(getWorld(), mapId);
  if (map?.slidingPuzzles?.some((p) => ids.some((id) => p.objectIds.includes(id) || p.gateId === id
    || map.objects.some(o => o.id === p.gateId && o.opening?.wallId === id)))) {
    return toast('选中的物件里有滑块棋盘的块或关联门，请先在工程数据里解除棋盘关联');
  }
  update((d) => {
    const m = findMap(d, mapId);
    if (!m) return;
    const removed = new Set(ids);
    // 删墙时把挂在它上面的门一起带走，和单件删除同一口径。
    for (const o of m.objects) if (o.opening?.wallId && removed.has(o.opening.wallId)) removed.add(o.id);
    m.objects = m.objects.filter(o => !removed.has(o.id));
    if (m.groups) m.groups = m.groups.filter((g) => !g.objectId || !removed.has(g.objectId));
    const pruneObjectGroups = (L: { seen: { groups?: CellGroup[] } }) => { if (L.seen.groups) L.seen.groups = L.seen.groups.filter((g) => !g.objectId || !removed.has(g.objectId)); };
    pruneObjectGroups(m);
    for (const L of Object.values(m.views)) pruneObjectGroups(L);
    for (const f of d.flows) for (const n of f.nodes) { if (n.effect?.mapId === mapId && removed.has(n.effect.objectId)) n.effect = null; if (n.applied?.mapId === mapId && removed.has(n.applied.objectId)) delete n.applied; }
    for (const r of m.rooms) {
      if (r.reset) r.reset.objects = r.reset.objects.filter((s) => !removed.has(s.id));
      for (const l of r.layouts ?? []) l.objects = l.objects.filter((s) => !removed.has(s.id));
    }
  });
  setUI({ selection: null });
}

export function deleteMapObject(mapId: string, objectId: string) {
  deleteMapObjects(mapId, [objectId]);
}


/** 同一条规则供方向按钮、坐标输入和 GM 拖动使用。试演只能改当前试演地图。 */
export function moveSlidingObject(mapId: string, objectId: string, x: number, y: number): string | null {
  const ui = getUI();
  if (mapId !== ui.mapId || (ui.trial && mapId !== ui.trial.mapId)) return '只能操作当前地图的滑块';
  if (ui.trial) {
    const world = getWorld(), map = findMap(world, mapId);
    const player = ui.trial.players[ui.trial.current];
    if (!map || !player || !seesSlidingObject(world, map, objectId, player.tokenId)) return '当前角色看不见这件家具，先走近探索';
  }
  let error: string | null = '找不到地图';
  update((d) => {
    const map = findMap(d, mapId);
    if (map) error = applySlidingMove(d, map, objectId, x, y);
  });
  return error;
}

export function setObjectEnabled(mapId: string, objId: string, enabled: boolean): string | null {
  if (getUI().mode !== 'edit' || getUI().trial) return '请在地图编辑中启用或停用物件';
  const world = getWorld(), m = findMap(world, mapId), o = m?.objects.find(o => o.id === objId);
  if (!m || !o) return '找不到物件';
  const projected = { ...m, objects: m.objects.map(o => o.id === objId ? { ...o, enabled } : o) };
  const snapshots = projected.objects.filter(o => o.id === objId || o.opening?.wallId === objId).map(o => ({ id: o.id, x: o.x, y: o.y, state: o.state, enabled: o.enabled !== false }));
  try { checkRoomObjects(projected, snapshots); } catch (e) { return (e as Error).message; }
  const error = architectureTransitionError(m, projected) ?? (enabled ? interactiveLayoutError(world, projected, snapshots) : null);
  if (error) return error;
  update(d => { findObj(d, mapId, objId)!.enabled = enabled; });
  return null;
}

export function setObjectState(mapId: string, objId: string, idx: number): string | null {
  const m = findMap(getWorld(), mapId);
  const error = m ? (!objectEnabled(m, m.objects.find(o => o.id === objId)) ? '物件已停用' : null) ?? doorInteractionError(m, objId) ?? objectStateError(m, objId, idx) : '找不到地图';
  if (error) { toast(error); return error; }
  update((d) => {
    const o = findObj(d, mapId, objId);
    if (!o || o.state === idx) return;
    const from = o.states[o.state];
    o.state = idx;
    log(d, 'state', `${o.name}：${from} → ${o.states[idx]}`, mapId);
  });
  return null;
}

// ---------- 检定揭示 ----------

/** 能不能揭示：要有玩家角色在范围内、而且看得见（私密的话，得是收信的那个人）。不能就返回原因。 */
export function revealBlocked(w: World, mapId: string, o: MapObject, range: number, scope: 'party' | 'private', to?: string): string | null {
  const m = findMap(w, mapId);
  if (!m) return '找不到地图';
  if (scope === 'private') {
    if (!to) return '还没选私密给谁';
    const pc = w.party.find((p) => p.id === to);
    if (!pc) return '所选角色已不存在，请重新选择';
    const mine = { ...m, tokens: m.tokens.filter((t) => t.pcId === pc.id) };
    if (!mine.tokens.length) return `${pc.name}不在这张图上`;
    return pcWithin(w, mine, o, range) ? null : `${pc.name}不在 ${range} 格以内，或者隔着墙看不见`;
  }
  if (!m.tokens.some((t) => t.pcId)) return '这张图上没有玩家角色';
  return pcWithin(w, m, o, range) ? null : `没有玩家角色在 ${range} 格以内、而且看得见`;
}

/** 揭示一条线索。范围和视线不满足时要主持人明确确认（主持人兜底：比如玩家用了别的办法知道了）。 */
export function revealSecret(mapId: string, objId: string, secretId: string, tier: Tier, scope: 'party' | 'private', to?: string) {
  const o = findObj(getWorld(), mapId, objId);
  const s = o?.secrets.find((x) => x.id === secretId);
  if (!o || !s || !objectEnabled(findMap(getWorld(), mapId)!, o)) return;
  const recipient = scope === 'private' ? getWorld().party.find(p => p.id === to) : undefined;
  const why = revealBlocked(getWorld(), mapId, o, s.range, scope, to);
  if (scope === 'private' && !recipient) return toast(why ?? '请重新选择接收角色');
  const recipientName = recipient?.name;
  if (why && !confirm(`${why}。\n\n主持人仍然要揭示「${s.label}」吗？（会在记录里注明是主持人决定的）`)) return;
  update((d) => {
    const ds = findObj(d, mapId, objId)!.secrets.find((x) => x.id === secretId)!;
    ds.revealed = { tier, scope, to: recipientName, ...(recipient ? { recipients: [recipient.id] } : {}), at: Date.now() };
    const how = s.kind === 'auto' ? '浮现' : `${s.check}${TIER_LABEL[tier]}`;
    log(d, 'reveal', `${o.name}·${s.label}（${how}${scope === 'private' ? `，私密给 ${recipientName || '?'}` : '，全队'}${why ? `，主持人决定：${why}` : ''}）：${s.tiers[tier]}`, mapId);
  });
  if (scope === 'private') setUI({ privateNote: { to: recipientName || '', title: `${o.name}·${s.label}　${s.check}${TIER_LABEL[tier]}`, text: s.tiers[tier] } });
}

export function hideSecret(mapId: string, objId: string, secretId: string) {
  update((d) => {
    const s = findObj(d, mapId, objId)?.secrets.find((x) => x.id === secretId);
    if (s) { delete s.revealed; delete s.discoveries; }
  });
}

/** 主持人确认检定成功或能力生效；不代替桌上的掷骰与能力判定。 */
export function revealObjectIdentity(mapId: string, objId: string, method: '观察成功' | '见证者揭幕', pcId?: string) {
  const w = getWorld(), m = findMap(w, mapId), o = m?.objects.find(o => o.id === objId);
  if (!m || !o || !objectEnabled(m, o)) return;
  if (pcId && !w.party.some(p => p.id === pcId)) return;
  const to = w.party.find(p => p.id === pcId)?.name;
  const why = revealBlocked(w, mapId, o, 1, pcId ? 'private' : 'party', pcId);
  if (why && !confirm(`${why}。\n\n主持人仍确认「${method}」已生效吗？`)) return;
  update(d => {
    const target = findObj(d, mapId, objId)!;
    target.identity ??= {};
    if (pcId) target.identity.recipients = [...new Set([...(target.identity.recipients ?? []), pcId])];
    else target.identity.party = true;
    log(d, 'reveal', `${method}：辨识「${o.name}」（${pcId ? `私密给 ${to}` : '全队'}）`, mapId);
  });
}

export function hideObjectIdentity(mapId: string, objId: string) {
  update(d => {
    const o = findObj(d, mapId, objId); if (!o) return;
    delete o.identity;
    // 撤回相关成功检定，避免同一条证据继续解锁名称。
    for (const s of o.secrets) if (s.kind === 'roll' && identityCheck(s.check)) { delete s.revealed; delete s.discoveries; }
    const m = findMap(d, mapId)!;
    for (const L of [m, ...Object.values(m.views)]) for (const r of L.seen.objects) if (r.id === objId) delete r.identity;
  });
}

// ---------- 媒体 ----------

let playSeq = 0; // 每次播放 / 停止都加一：读文件是异步的，读完时如果已经停了、换了别的、或者试玩开始 / 结束了，就不再发

export function playMedia(mediaId: string, label: string, broadcast: boolean) {
  const meta = getWorld().media.find((m) => m.id === mediaId);
  if (!meta) return toast('找不到这个媒体文件');
  // 从广播切回「仅主持人」时先把广播停掉：否则广播 key 的 allow 会留在线上，玩家也收不到 stop。
  const previous = getUI().nowPlaying;
  if (!broadcast && previous?.broadcast && !getUI().trial) stopMedia();
  const seq = ++playSeq;
  const key = storageKey(mediaId); // 按开始播放那一刻的版本
  const remote = remoteUrlOf(mediaId);
  const ctx = worldContext();
  const online = isOnlineTransport();
  setUI({ nowPlaying: { mediaId, label, broadcast } });
  if (broadcast && !getUI().trial) {
    if (online) {
      // 线上只发元数据；远程素材直接给 CDN 地址，本地素材仍按内容 key 走 asset 分块。
      if (remote) send({ type: 'play', mediaId, label, mime: meta.mime, url: remote });
      else send({ type: 'play', mediaId: key, label, mime: meta.mime });
    } else {
      // 本地窗口文件也一起发过去：玩家窗口不一定能读到本地存储（例如双击 html 打开时）。
      getRaw(key).catch(() => undefined).then((blob) => {
        // 读文件途中切到线上：不能再把 Blob 发进 ws relay。
        if (seq !== playSeq || ctx !== worldContext() || getUI().trial || isOnlineTransport()) return;
        if (!blob && remote) send({ type: 'play', mediaId, label, mime: meta.mime, url: remote });
        else send({ type: 'play', mediaId: key, label, mime: meta.mime, blob: blob && blob.type !== meta.mime ? new Blob([blob], { type: meta.mime }) : blob }); // 玩家窗口没有媒体表，直接给存储名
      });
    }
  }
  update((d) => log(d, 'media', `播放：${label || meta.name}${broadcast ? '（同步给玩家）' : '（仅主持人）'}`), { history: false });
}

/** 试玩开始 / 结束时调用：作废还在读文件的播放。 */
export function cancelPendingPlay() { playSeq++; }

export function stopMedia() {
  playSeq++;
  const np = getUI().nowPlaying;
  if (np?.broadcast) send({ type: 'stop' });
  setUI({ nowPlaying: null });
}

export function fireAttach(mapId: string, objId: string, a: MediaAttach) {
  const m = findMap(getWorld(), mapId); if (!m || !objectEnabled(m, m.objects.find(o => o.id === objId))) return;
  playMedia(a.mediaId, a.label, a.broadcast);
  if (a.once) update((d) => {
    const da = findObj(d, mapId, objId)?.media.find((x) => x.id === a.id);
    if (da) da.fired = true;
  }, { history: false });
}

/** 棋子走进物件/触发区时，触发挂在上面的"进入即播放"媒体。 */
export function checkEnterTriggers(mapId: string, tokenId: string, fromX: number, fromY: number) {
  const w = getWorld();
  const m = findMap(w, mapId);
  const t = m?.tokens.find((x) => x.id === tokenId);
  if (!m || !t) return;
  const inside = (o: { x: number; y: number; w: number; h: number }, x: number, y: number) =>
    x >= o.x && x < o.x + o.w && y >= o.y && y < o.y + o.h;
  for (const o of m.objects) {
    if (!objectEnabled(m, o) || !inside(o, tokenPosition(t).x, tokenPosition(t).y) || inside(o, fromX, fromY)) continue;
    const triggers = o.media.filter((a) => a.trigger === 'enter' && !(a.once && a.fired));
    if (o.kind === 'zone' || triggers.length) update((d) => log(d, 'enter', `${t.name} 进入「${o.name}」`, mapId), { history: false });
    triggers.forEach((a) => fireAttach(mapId, o.id, a));
  }
  if (getUI().mode === 'run') autoReveal(mapId);
}

/** 带团时：玩家角色走进"自动浮现"的范围（且中间没墙），信息自动出现给全队。 */
/**
 * 自动浮现：改走统一的「信息效果」结算（applyKnowledge），不再各自往秘密里写。
 * 物理效果改地图状态，信息效果只改「谁知道什么」——这是 C 方案的分界。
 */
export function autoReveal(mapId: string) {
  const w = getWorld(), m = findMap(w, mapId); if (!m) return;
  const effects: KnowledgeEffect[] = [];
  // 视野表按「棋子」建（键 tokenId，不能按 pcId：同一个角色绑两个棋子、姿态不同时眼高就不同），
  // 遇到第一条待判定的 auto 秘密才惰性建，没有 auto 秘密的图一步都不用建。
  const cacheByToken = new Map<string, ReturnType<typeof sightCacheFor>>();
  // 同一张图同一份内容只建一次表，按眼高分给各个棋子。
  const sightCtx = sightCtxFor(w, m);
  const cacheForToken = (t: Token) => {
    let c = cacheByToken.get(t.id);
    if (!c) {
      const pc = w.party.find((x) => x.id === t.pcId);
      c = sightCacheFor(w, m, viewerOf(t, { sex: pc?.sex, heightCm: pc?.heightCm }), sightCtx);
      cacheByToken.set(t.id, c);
    }
    return c;
  };
  for (const o of m.objects) for (const s of o.secrets) {
    if (s.kind !== 'auto' || s.revealed?.scope === 'party') continue;
    const recipients = new Set<string>();
    for (const p of w.party) for (const t of m.tokens) {
      if (t.pcId !== p.id) continue;
      // 一个棋子一次判定：传给 pcWithin 的单棋子地图 + 这个棋子自己的眼高表
      if (pcWithin(w, { ...m, tokens: [t] }, o, s.range, cacheForToken(t)))
        for (const id of visionMembers(w, p.id)) if (!s.discoveries?.[id]) recipients.add(id);
    }
    if (!recipients.size) continue;
    effects.push({ kind: 'knowledge', mapId, objectId: o.id, secretId: s.id, to: [...recipients], tier: 'success' });
    toast(`自动浮现：${o.name}·${s.label}`);
  }
  if (!effects.length) return;
  update(d => {
    const dm = findMap(d, mapId)!;
    applyKnowledge(dm, effects);
    const names = effects.map((e) => {
      const o = dm.objects.find((x) => x.id === e.objectId)!;
      const sec = o.secrets.find((x) => x.id === e.secretId)!;
      const who = d.party.filter((p) => e.to.includes(p.id)).map((p) => p.name).join('、');
      return `${o.name}·${sec.label}（${who}）`;
    }).join('、');
    log(d, 'reveal', `自动浮现：${names}`, mapId);
  });
}

// ---------- 一格多物 ----------

export interface StackItem { sel: NonNullable<Selection>; label: string; kind: string }

/** 某一格上的所有东西：棋子 → 连接点 → 物件（高的在前）→ 触发区。 */
export function itemsAt(w: World, m: GameMap, x: number, y: number): StackItem[] {
  const out: StackItem[] = [];
  [...m.tokens].reverse().filter((t) => t.x === x && t.y === y)
    .forEach((t) => out.push({ sel: { type: 'token', mapId: m.id, id: t.id }, label: t.name, kind: '棋子' }));
  w.connections.filter((c) => [c.a, c.b].some((p) => p.mapId === m.id && p.x === x && p.y === y))
    .forEach((c) => out.push({ sel: { type: 'conn', id: c.id }, label: c.label || CONN_LABEL[c.kind], kind: '连接点' }));
  // 物件可能按 1/3 格偏移，点在某格里只要和它的实际矩形相交就算点中
  const hits = m.objects.filter((o) => objectEnabled(m, o) && objectRect(o).x < x + 1 && objectRect(o).x + o.w > x && objectRect(o).y < y + 1 && objectRect(o).y + o.h > y);
  hits.filter((o) => o.kind === 'object').sort((a, b) => b.height - a.height)
    .forEach((o) => out.push({ sel: { type: 'object', mapId: m.id, id: o.id }, label: (o.icon ? o.icon + ' ' : '') + o.name, kind: `物件 ${o.height}m` }));
  hits.filter((o) => o.kind === 'zone')
    .forEach((o) => out.push({ sel: { type: 'object', mapId: m.id, id: o.id }, label: o.name, kind: '触发区' }));
  return out;
}

export function sameSel(a: Selection, b: Selection) {
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === 'cell' || b.type === 'cell') return false;
  return (a as { id: string }).id === (b as { id: string }).id;
}

// ---------- 预测 / 记录 ----------

const findFlow = (w: World | Draft<World>, id: string) => w.flows.find((f) => f.id === id);

/**
 * 改物件的状态列表（检查器里一行一个）。流程图里的事件按序号引用状态，所以要把引用一起迁过去：
 * 先按文字对（删了一行、调了顺序都对得上），剩下的在行数没变时按位置对（改了某一行的字）。
 * 引用的那个状态被删掉了：引用改成第一个状态，并提示一下。
 */
export function setObjectStates(mapId: string, objId: string, states: string[]) {
  let lost: string[] = [];
  let lostEffects: string[] = [];
  let lostConditions: string[] = [];
  update((d) => {
    const o = findObj(d, mapId, objId);
    if (!o) return;
    const before = [...o.states];
    const nextStates = states.length ? states : [''];
    const map = new Map<number, number>();
    const used = new Set<number>();
    before.forEach((s, i) => {
      const j = nextStates.findIndex((t, k) => t === s && !used.has(k));
      if (j >= 0 && before.filter((x) => x === s).length === 1) { map.set(i, j); used.add(j); }
    });
    if (nextStates.length === before.length) before.forEach((_, i) => { if (!map.has(i) && !used.has(i)) { map.set(i, i); used.add(i); } });
    const to = (i: number) => map.get(i) ?? -1;

    // 门至少要留一个能开的状态。先在映射后的新名字里找，找不到再用挡路列表反推；都不行就拒绝这次改名，
    // 别把一个关着的状态偷偷标成“打开”（那会让锁着的门几何上变成可穿过）。
    let nextBlocks = o.blocksWhen ? [...new Set(o.blocksWhen.map(to).filter((i) => i >= 0))] : undefined;
    let nextOpen: number[] | undefined;
    if (o.opening) {
      if (!nextStates.some((s) => s.trim())) { toast('门至少要有一个状态'); return; }
      const mapped = [...new Set(o.opening.openStates.map(to).filter((i) => i >= 0))];
      if (!mapped.length) {
        const named = nextStates.findIndex((s) => /^(打开|开门|开着|开启|开|已打开|open|opened)$/i.test(s.trim()));
        if (named >= 0) mapped.push(named);
        else {
          const cur = Math.max(0, to(o.state));
          const candidates = nextBlocks && nextBlocks.length
            ? nextStates.map((_, i) => i).filter((i) => !nextBlocks!.includes(i) && i !== cur)
            : [];
          if (candidates.length) mapped.push(candidates[0]);
          else { toast('门至少要留一个「打开」状态：先把某个状态改成「打开」；没有挡路列表就别硬猜'); return; }
        }
      }
      nextOpen = mapped;
      if (nextBlocks) nextBlocks = nextBlocks.filter((i) => !nextOpen!.includes(i));
    }

    // 当前状态只是换了序号（还是同一个状态）：不算"状态被改过"，流程图里记的版本跟着走
    const rev0 = o.stateRev ?? 0, cur = to(o.state);
    const renumbered = cur >= 0 && cur !== o.state;
    o.states = nextStates;
    o.state = Math.max(0, cur);
    if (o.opening && nextOpen) o.opening.openStates = nextOpen;
    if (nextBlocks !== undefined) o.blocksWhen = nextBlocks;
    for (const r of findMap(d, mapId)!.rooms) for (const s of [...r.reset?.objects ?? [], ...r.layouts?.flatMap((l) => l.objects) ?? []])
      if (s.id === objId) s.state = Math.max(0, to(s.state));
    if (renumbered) o.stateRev = rev0 + 1;
    for (const f of d.flows) for (const n of f.nodes) {
      if (renumbered && n.applied && n.applied.mapId === mapId && n.applied.objectId === objId && n.applied.rev === rev0) n.applied.rev = rev0 + 1;
      if (n.effect && n.effect.mapId === mapId && n.effect.objectId === objId) {
        const j = to(n.effect.toState);
        if (j < 0) lost.push(n.title);
        n.effect.toState = Math.max(0, j);
      }
      if (n.applied && n.applied.mapId === mapId && n.applied.objectId === objId) {
        const a = to(n.applied.from), b = to(n.applied.to);
        if (a < 0 || b < 0) delete n.applied; else n.applied = { ...n.applied, from: a, to: b };
      }
    }
    // 物件的互动档案也按同一套序号映射迁；被删掉的状态不硬塞到第一个状态，
    // 否则「大成功→碎」可能悄悄变成「大成功→完好」，语义完全变了。直接清空这一档。
    const keptOverrides = [];
    for (const ov of o.interaction?.overrides ?? []) {
      for (const tier of TIERS) {
        const v = ov.outcomes[tier];
        if (v === undefined) continue;
        const j = to(v);
        if (j < 0) { delete ov.outcomes[tier]; lostEffects.push(`${ov.actionId}/${TIER_LABEL[tier]}`); }
        else ov.outcomes[tier] = j;
      }
      // 前置条件里的目标状态也按序号迁。一个条件的所有目标状态都没了，
      // 就把这条动作映射整个删掉；不能让「必须裂开」悄悄变成「无条件可用」。
      if (ov.preconditions) {
        const next = [];
        let lostStateCondition = false;
        for (const p of ov.preconditions) {
          if (p.kind !== 'targetStateIn') { next.push(p); continue; }
          const mapped = [...new Set(p.states.map(to))].filter((j) => j >= 0).sort((a, b) => a - b);
          if (!mapped.length) { lostStateCondition = true; continue; }
          next.push({ ...p, states: mapped });
        }
        if (lostStateCondition) {
          lostConditions.push(`${ov.actionId}`);
          continue;
        }
        if (next.length) ov.preconditions = next;
        else delete ov.preconditions;
      }
      keptOverrides.push(ov);
    }
    if (o.interaction) o.interaction.overrides = keptOverrides;
  }, { coalesce: 'states' + objId });
  const notes: string[] = [];
  lost = [...new Set(lost)];
  if (lost.length) notes.push(`这些事件引用的状态被删掉了，已改成第一个状态：${lost.join('、')}`);
  lostEffects = [...new Set(lostEffects)];
  if (lostEffects.length) notes.push(`这些互动档位引用的状态被删掉了，已清空：${lostEffects.join('、')}`);
  lostConditions = [...new Set(lostConditions)];
  if (lostConditions.length) notes.push(`这些互动动作的状态条件引用了被删掉的状态，已删掉动作映射：${lostConditions.join('、')}`);
  if (notes.length) toast(notes.join('；'));
}
/** 一个事件可能是从哪几条连线过来的：起点已经发生了的连线，条件满足的排前面，同样满足的按起点发生的时间从近到远。 */
export function incomingCandidates(f: Flow | Draft<Flow>, nodeId: string, tags: Set<string>) {
  const byId = new Map(f.nodes.map((n) => [n.id, n]));
  return f.edges
    .filter((e) => e.to === nodeId && e.from !== nodeId && byId.get(e.from)?.status === 'happened')
    .map((e) => ({ e, ok: !e.condition || tags.has(e.condition), at: byId.get(e.from)!.at ?? 0 }))
    .sort((a, b) => Number(b.ok) - Number(a.ok) || b.at - a.at)
    .map((x) => x.e);
}

/**
 * 标记一个事件发生了（描成实线），并执行它绑定的物件变化；撤销时把这次改的物件改回去。
 * via：从哪条连线过来的；不给就按 incomingCandidates 选第一条（主持人可以在侧栏改）。
 */
export function setNodeStatus(flowId: string, nodeId: string, status: 'predicted' | 'happened', via?: string) {
  update((d) => {
    const f = findFlow(d, flowId);
    const n = f?.nodes.find((x) => x.id === nodeId);
    if (!f || !n || n.status === status) return;
    const change = status === 'happened' ? n.effect : n.applied && { ...n.applied, toState: n.applied.from };
    if (change) { const m = findMap(d, change.mapId), o = m?.objects.find(o => o.id === change.objectId);
      const needs = status === 'happened' || n.applied?.rev === (o?.stateRev ?? 0) && o?.state === n.applied?.to;
      if (m && o && needs) { const error = objectStateError(m, o.id, change.toState); if (error) { toast(error); return; } }
    }
    n.status = status;
    n.at = Date.now();
    n.session = d.session;
    if (status === 'happened') {
      log(d, 'step', `［${f.name}］${n.title}`);
      // 自动只选条件满足的；只有锁着的连线可选时不替主持人决定（侧栏可以手动指定，算破例）
      const tags = partyTags(d as World);
      n.via = via ?? incomingCandidates(f, n.id, tags).find((e) => !e.condition || tags.has(e.condition))?.id ?? ''; // '' = 明确没有合法来路（区别于旧存档的"没记"）
      const e = n.effect;
      const o = e && findObj(d, e.mapId, e.objectId);
      if (e && o && o.state !== e.toState && o.states[e.toState] !== undefined) {
        n.applied = { mapId: e.mapId, objectId: e.objectId, from: o.state, to: e.toState, rev: (o.stateRev ?? 0) + 1 }; // 这次改完后 stateRev 会加一
        log(d, 'state', `${o.name}：${o.states[o.state]} → ${o.states[e.toState]}`, e.mapId);
        o.state = e.toState;
      }
    } else {
      log(d, 'step', `［${f.name}］撤销：${n.title}`);
      const a = n.applied;
      const o = a && findObj(d, a.mapId, a.objectId);
      if (a && o) {
        // 之后没人动过（版本还是这次改完的那个）才改回去；只比状态值的话，"关了又开"会被误认成没动过
        // 旧存档的记录没有版本：证明不了之后没人动过，就不自动改回（写进记录，主持人自己判断）
        const untouched = a.rev !== undefined && (o.stateRev ?? 0) === a.rev;
        if (untouched && o.state === a.to && o.states[a.from] !== undefined) {
          o.state = a.from;
          log(d, 'state', `${o.name}：${o.states[a.to]} → ${o.states[a.from]}（撤销「${n.title}」）`, a.mapId);
        } else log(d, 'note', `撤销「${n.title}」：${o.name}${a.rev === undefined ? '是旧版记录，确认不了之后有没有被改过' : '后来又被改过'}（现在是${o.states[o.state]}），没有改回去`, a.mapId);
      }
      delete n.applied;
      delete n.via;
    }
  });
}

/** 主持人改"实际从哪条连线过来的"。 */
export function setNodeVia(flowId: string, nodeId: string, via: string) {
  update((d) => { const n = findFlow(d, flowId)?.nodes.find((x) => x.id === nodeId); if (n) n.via = via; });
}

/** 从某个事件接出一个新事件（预测时是虚线；带团时是"意外分支"，直接算发生了）。 */
export function addChildNode(flowId: string, fromId: string | null, record: boolean, pos?: { x: number; y: number }) {
  const id = uid();
  update((d) => {
    const f = findFlow(d, flowId);
    if (!f) return;
    const from = fromId ? f.nodes.find((n) => n.id === fromId) : null;
    const siblings = from ? f.edges.filter((e) => e.from === from.id).length : 0;
    f.nodes.push({
      id, title: record ? '意外分支' : '新事件',
      x: pos?.x ?? (from ? from.x + siblings * (NODE_W + 30) : 40),
      y: pos?.y ?? (from ? from.y + NODE_H + 60 : 40),
      kind: 'event', effect: null, origin: record ? 'record' : 'predicted',
      status: record ? 'happened' : 'predicted', at: record ? Date.now() : undefined, session: record ? d.session : undefined,
    });
    if (from) f.edges.push({ id: uid(), from: from.id, to: id, label: '', condition: '', chance: null });
    if (record) log(d, 'step', `［${f.name}］意外分支（接在「${from?.title ?? '开头'}」后面）`);
  });
  return id;
}

/** 自动排列：从开场往下分层（像底特律的流程图那样从上往下长）。 */
export function autoLayout(flowId: string) {
  update((d) => {
    const f = findFlow(d, flowId);
    if (!f) return;
    const incoming = new Set(f.edges.map((e) => e.to));
    const depth = new Map<string, number>();
    const roots = f.nodes.filter((n) => n.kind === 'start' || !incoming.has(n.id));
    roots.forEach((n) => depth.set(n.id, 0));
    // 最长路径分层（有环时最多迭代 n 次）
    for (let it = 0; it < f.nodes.length; it++) {
      let changed = false;
      for (const e of f.edges) {
        const dv = depth.get(e.from);
        if (dv === undefined || dv + 1 > f.nodes.length) continue;
        if ((depth.get(e.to) ?? -1) < dv + 1) { depth.set(e.to, dv + 1); changed = true; }
      }
      if (!changed) break;
    }
    const rows = new Map<number, typeof f.nodes>();
    f.nodes.forEach((n) => { const k = depth.get(n.id) ?? 0; rows.set(k, [...(rows.get(k) ?? []), n]); });
    const widest = Math.max(...[...rows.values()].map((r) => r.length));
    rows.forEach((row, k) => {
      row.sort((a, b) => a.x - b.x);
      const offset = ((widest - row.length) * (NODE_W + 30)) / 2;
      row.forEach((n, i) => { n.x = 40 + offset + i * (NODE_W + 30); n.y = 40 + k * (NODE_H + 60); });
    });
  });
}

// ---------- 地图 ----------

/**
 * 改画布：左上右下各加（负数就是减）几格。内容整体平移，物件、棋子、房间、连接点、迷雾和记忆都跟着走。
 * 传多张图就一起改，楼层之间保持对齐。
 */
export function reshapeMaps(mapIds: string[], left: number, top: number, right: number, bottom: number) {
  // 先整批检查：四个数都得是整数，每张图改完都得在 2–200 格之间；有一张不行就整批不改（楼层之间要保持对齐）
  if (![left, top, right, bottom].every(Number.isInteger)) return toast('扩展的格数要是整数');
  const w0 = getWorld();
  const maps = mapIds.map((id) => findMap(w0, id)).filter((m): m is GameMap => !!m);
  const bad = maps.filter((m) => { const W = m.width + left + right, H = m.height + top + bottom; return W < 2 || H < 2 || W > 200 || H > 200; });
  if (bad.length) return toast(`改不了：${bad.map((m) => `「${m.name}」`).join('')}改完会小于 2 格或大于 200 格，整批都没改`);
  const cutPuzzle = maps.find((m) => m.slidingPuzzles?.some((p) => p.x + left < 0 || p.y + top < 0 ||
    p.x + left + p.w > m.width + left + right || p.y + top + p.h > m.height + top + bottom ||
    (p.gateId ? [p.gateId] : []).some((id) => { const o = m.objects.find((x) => x.id === id); return !o || o.x + left < 0 || o.y + top < 0 || o.x + left + o.w > m.width + left + right || o.y + top + o.h > m.height + top + bottom; })));
  if (cutPuzzle) return toast(`改不了：会裁掉「${cutPuzzle.name}」的滑块棋盘或关联门`);
  if (maps.some(m => architectureWalls(m).some(w => [w.a, w.b].some(p => p.x + left * 3 < 0 || p.y + top * 3 < 0 || p.x + left * 3 > (m.width + left + right) * 3 || p.y + top * 3 > (m.height + top + bottom) * 3)))) return toast('会裁断建筑墙或门，请先编辑建筑层');
  if (!maps.length || (left === 0 && top === 0 && right === 0 && bottom === 0)) return;
  const ids = new Set(maps.map((m) => m.id));
  let droppedConns: string[] = [];
  update((d) => {
    for (const id of ids) {
      const m = findMap(d, id)!;
      const W = m.width + left + right, H = m.height + top + bottom;
      const remap = <T,>(arr: T[], fill: T) => {
        const out: T[] = [];
        for (let y = 0; y < H; y++)
          for (let x = 0; x < W; x++) {
            const sx = x - left, sy = y - top;
            out.push(sx >= 0 && sy >= 0 && sx < m.width && sy < m.height ? arr[sy * m.width + sx] : fill);
          }
        return out;
      };
      const oldWidth = m.width, oldFineW = oldWidth * 3, oldFineH = m.height * 3;
      const fine = new Array<string>(W * 3 * H * 3).fill('');
      for (let y3 = 0; y3 < H * 3; y3++) for (let x3 = 0; x3 < W * 3; x3++) {
        const sx = x3 - left * 3, sy = y3 - top * 3;
        if (sx >= 0 && sy >= 0 && sx < oldFineW && sy < oldFineH) fine[y3 * W * 3 + x3] = m.fineCells[sy * oldFineW + sx] ?? '';
      }
      m.fineCells = fine;
      for (const o of m.objects) for (const p of o.geometry ? [o.geometry.a, o.geometry.b] : []) { p.x += left * 3; p.y += top * 3; }
      for (const t of m.tokens) if (t.subcell) { t.subcell.x += left * 3; t.subcell.y += top * 3; }
      const shiftSub = <T,>(data: Record<number, T>) => Object.fromEntries(Object.entries(data).flatMap(([key, v]) => { const x = +key % (oldWidth * 3) + left * 3, y = Math.floor(+key / (oldWidth * 3)) + top * 3; return x >= 0 && y >= 0 && x < W * 3 && y < H * 3 ? [[y * W * 3 + x, v]] : []; }));
      const shiftCells = <T,>(data: Record<number, T>) => Object.fromEntries(Object.entries(data).flatMap(([key, v]) => { const x = +key % oldWidth + left, y = Math.floor(+key / oldWidth) + top; return x >= 0 && y >= 0 && x < W && y < H ? [[y * W + x, v]] : []; }));
      if (m.materialCells) m.materialCells = shiftCells(m.materialCells);
      if (m.fineMaterials) m.fineMaterials = shiftSub(m.fineMaterials);
      const shiftGroups = (groups: CellGroup[] | undefined) => groups?.map((g) => {
        const cells = g.cells.flatMap((key) => {
          const x = key % (oldWidth * 3) + left * 3, y = Math.floor(key / (oldWidth * 3)) + top * 3;
          return x >= 0 && y >= 0 && x < W * 3 && y < H * 3 ? [y * W * 3 + x] : [];
        });
        // bounds 是派生值：格子裁掉后按剩下的格子重算，不再照搬旧图的超大矩形。
        const bounds = g.bounds ? groupBounds(W, cells, H) : undefined;
        const next = { ...g, cells };
        if (bounds) next.bounds = bounds; else delete next.bounds;
        return next;
      });
      if (m.groups) m.groups = shiftGroups(m.groups);
      for (const L of [m, ...Object.values(m.views)]) {
        if (L.seen.groups) L.seen.groups = shiftGroups(L.seen.groups);
        if (L.seen.materialCells) L.seen.materialCells = shiftCells(L.seen.materialCells);
        if (L.seen.observed) L.seen.observed = shiftSub(L.seen.observed);
        if (L.seen.architectureRevs) L.seen.architectureRevs = shiftSub(L.seen.architectureRevs);
        if (L.seen.cellRevs) L.seen.cellRevs = remap(L.seen.cellRevs, 0);
        if (L.seen.architecture) L.seen.architecture = L.seen.architecture.map(r => ({ ...r, x: r.x + left, y: r.y + top })).filter(r => r.x + r.w > 0 && r.y + r.h > 0 && r.x < W && r.y < H);
      }
      m.cells = remap(m.cells, '');
      // 高度也要跟着重排，不然改完尺寸整层高度会错位到别的格子上。
      // 长度对不上的旧数据直接丢掉，比留着错位强。
      if (m.heights) m.heights = m.heights.length === oldWidth * m.height ? remap(m.heights, 0) : undefined;
      m.d100 = remap(m.d100, 0);
      m.roomCells = remap(m.roomCells, '');
      m.fog = remap(m.fog, 0);
      m.seen.cells = remap(m.seen.cells, '');
      const inside = (r: { x: number; y: number; w?: number; h?: number }) => r.x >= 0 && r.y >= 0 && r.x + (r.w ?? 1) <= W && r.y + (r.h ?? 1) <= H;
      for (const L of Object.values(m.views)) {
        L.fog = remap(L.fog, 0);
        L.seen.cells = remap(L.seen.cells, '');
        for (const o of L.seen.objects) { o.x += left; o.y += top; }
        L.seen.objects = L.seen.objects.filter(inside);
      }
      if (m.spawn) { m.spawn = { x: m.spawn.x + left, y: m.spawn.y + top }; if (!inside(m.spawn)) m.spawn = null; } // 出生点被裁掉了：回到"自动"
      for (const o of [...m.objects, ...m.tokens, ...m.seen.objects]) { o.x += left; o.y += top; }
      m.objects = m.objects.filter(o => isArchitectureObject(o) || inside(o));
      m.tokens = m.tokens.filter(inside);
      m.seen.objects = m.seen.objects.filter(inside);
      // 物件被裁到图外后，引用它的贴图组不能留成悬空引用；物件没了，组一起消失。
      const liveObjects = new Set(m.objects.map((o) => o.id));
      if (m.groups) m.groups = m.groups.filter((g) => !g.objectId || liveObjects.has(g.objectId));
      const pruneObjectGroups = (L: { seen: { groups?: CellGroup[] } }) => { if (L.seen.groups) L.seen.groups = L.seen.groups.filter((g) => !g.objectId || liveObjects.has(g.objectId)); };
      pruneObjectGroups(m);
      for (const L of Object.values(m.views)) pruneObjectGroups(L);
      for (const p of m.slidingPuzzles ?? []) {
        p.x += left; p.y += top;
        if (p.goal) { p.goal.x += left; p.goal.y += top; }
      }
      const shiftSnapshots = (objects: RoomObjectSnapshot[]) => objects.flatMap((s) => {
        const o = m.objects.find((o) => o.id === s.id);
        const moved = { ...s, x: s.x + left, y: s.y + top };
        return o && inside({ ...o, ...moved }) ? [moved] : [];
      });
      for (const r of m.rooms) {
        if (r.reset) r.reset.objects = shiftSnapshots(r.reset.objects);
        for (const l of r.layouts ?? []) l.objects = shiftSnapshots(l.objects);
      }
      m.width = W;
      m.height = H;
      normalizeArchitectureBounds(m);
    }
    for (const c of d.connections)
      for (const e of [c.a, c.b]) if (ids.has(e.mapId)) { e.x += left; e.y += top; }
    const fits = (mapId: string, x: number, y: number) => { const m = findMap(d, mapId); return !!m && x >= 0 && y >= 0 && x < m.width && y < m.height; };
    // 端点被裁到图外的连接点没法再用了：删掉，并提示
    const cut = d.connections.filter((c) => [c.a, c.b].some((e) => ids.has(e.mapId) && !fits(e.mapId, e.x, e.y)));
    if (cut.length) { d.connections = d.connections.filter((c) => !cut.includes(c)); droppedConns = cut.map((c) => c.label || CONN_LABEL[c.kind]); }
    for (const n of d.npcs ?? [])
      if (n.place && ids.has(n.place.mapId)) {
        n.place.x += left; n.place.y += top;
        if (!fits(n.place.mapId, n.place.x, n.place.y)) n.place = null;
      }
    for (const k of d.marks) if (ids.has(k.mapId)) { k.x += left; k.y += top; }
    d.marks = d.marks.filter((k) => !ids.has(k.mapId) || fits(k.mapId, k.x, k.y));
  });
  setUI((s) => { const v = { ...s.views }; ids.forEach((i) => delete v[i]); return { views: v, selection: null }; });
  if (droppedConns.length) toast(`这些连接点被裁到图外，已删除（可以撤销）：${droppedConns.join('、')}`);
}

export function resizeMap(mapId: string, w: number, h: number) {
  const m = findMap(getWorld(), mapId);
  if (m && Number.isFinite(w) && Number.isFinite(h)) reshapeMaps([mapId], 0, 0, Math.round(w) - m.width, Math.round(h) - m.height);
}

/** 把一张图上所有空白格铺成某种地形（例如建筑外圈的空地）。 */
export function fillEmptyCells(mapId: string, terrainId: string) {
  update((d) => {
    const m = findMap(d, mapId);
    if (!m) return;
    for (let i = 0; i < m.cells.length; i++) {
      if (m.cells[i]) continue;
      const x = i % m.width, y = Math.floor(i / m.width);
      // 大格底为空、但已有小格细节的格子不算空白格：不要把草/墙一起铺掉。
      if (hasFineDetail(m, x, y)) continue;
      m.cells[i] = terrainId;
      for (let sy = 0; sy < 3; sy++) for (let sx = 0; sx < 3; sx++) m.fineCells[subKey(m, x * 3 + sx, y * 3 + sy)] = terrainId;
    }
  });
}

export function duplicateMap(mapId: string, layer?: string) {
  const src = findMap(getWorld(), mapId);
  if (!src) return;
  const copy: GameMap = structuredClone(src);
  copy.id = uid();
  copy.variantOf = src.id;
  const objectIds = new Map(copy.objects.map((o) => [o.id, uid()]));
  copy.objects = copy.objects.map((o) => ({ ...o, id: objectIds.get(o.id)!, ...(o.opening ? { opening: { ...o.opening, wallId: objectIds.get(o.opening.wallId)! } } : {}) }));
  copy.slidingPuzzles = copy.slidingPuzzles?.map((p) => ({ ...p, id: uid(), objectIds: p.objectIds.map((id) => objectIds.get(id)!),
    ...(p.targetId ? { targetId: objectIds.get(p.targetId)! } : {}), ...(p.gateId ? { gateId: objectIds.get(p.gateId)! } : {}) }));
  const remapSnapshots = (objects: RoomObjectSnapshot[]) => objects.flatMap((s) => {
    const id = objectIds.get(s.id); return id ? [{ ...s, id }] : [];
  });
  for (const r of copy.rooms) {
    if (r.reset) r.reset.objects = remapSnapshots(r.reset.objects);
    for (const l of r.layouts ?? []) l.objects = remapSnapshots(l.objects);
  }
  copy.groups = (src.groups ?? []).flatMap((g) => {
    if (g.objectId && !objectIds.has(g.objectId)) return [];
    return [{ ...g, id: uid(), cells: [...g.cells], ...(g.objectId ? { objectId: objectIds.get(g.objectId)! } : {}) }];
  });
  copy.tokens = [];
  copy.fog = copy.fog.map(() => 0);
  copy.seen = { cells: copy.cells.map(() => ''), objects: [], groups: [] };
  copy.views = {}; // 每个人的旧记忆也不能带过去（物件已经换了 ID）
  if (layer) copy.layer = layer;
  else copy.name = src.name + '（副本）';
  update((d) => { d.maps.push(copy); });
  setUI({ mapId: copy.id, selection: null });
}

export function deleteMap(mapId: string) {
  const w = getWorld();
  if (w.maps.length <= 1) return toast('至少要留一张地图');
  update((d) => {
    d.maps = d.maps.filter((m) => m.id !== mapId);
    d.connections = d.connections.filter((c) => c.a.mapId !== mapId && c.b.mapId !== mapId);
    if (d.playerMapId === mapId) d.playerMapId = null;
  });
  setUI({ mapId: getWorld().maps[0].id, selection: null });
}

/** 切到另一张图并把视图对准某一格（画布拿到尺寸后执行对准）。 */
export function jumpTo(mapId: string, x: number, y: number) {
  pendingFocus = { mapId, x, y };
  setUI({ mapId, selection: { type: 'cell', mapId, x, y } });
}
export let pendingFocus: { mapId: string; x: number; y: number } | null = null;
export const clearPendingFocus = () => { pendingFocus = null; };

// ---------- 导入 / 导出 ----------
//
// 媒体文件写进浏览器后永远不改（见 media.ts）：导入只"添"新文件，不覆盖任何已有的。
// 所以世界和它引用的文件天然对得上：导入中途失败、恢复、两个标签页开着不同版本，都不会出现"世界是 A、媒体是 B"。
// 导入、恢复、保存、导出一次只做一件（同一个标签页里），导入期间也不能开始试玩。

let busy: string | null = null;
/** 正在导入 / 恢复 / 保存吗（试玩按钮看这个）。 */
export const ioBusy = () => busy;

/** 新建空白世界 / 载入示例：也要等导入、保存做完（否则做完的导入会把新世界换掉）。 */
export function startFreshWorld(w: World, what: string) {
  if (busy) return toast(`正在${busy}，完成后再${what}`);
  if (getUI().trial) return toast(`试玩中不能${what}，先结束试玩`);
  if (!confirm(`${what}？当前内容请先导出。`)) return;
  cancelPendingPlay(); stopMedia();
  replaceWorld(w);
  setUI({ mapId: w.maps[0].id, selection: null, views: {}, flowId: w.flows[0]?.id ?? null });
}
async function exclusive<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
  if (busy) { toast(`正在${busy}，请稍等`); return undefined; }
  busy = what;
  try { return await fn(); } finally { busy = null; }
}

class MissingMedia extends Error {}

/**
 * 打包工程。先过一遍和导入一样的校验（存出去的东西一定能再导进来）；缺了哪个媒体文件就列出来（不再悄悄跳过）。
 * 世界在开始时就固定下来，媒体按那一刻的存储名去读（文件不会被改，所以读到的一定是那个版本）。
 */
async function buildProjectZip(allowMissing = false) {
  // 导出前再修一次：旧工程可能已经在内存里，加载时的迁移不一定跑过（比如 HMR 没刷新）。
  const w = structuredClone(getWorld());
  const doorHints = repairDoorOpenStates(w);
  const unresolved = doorHints.filter((h) => h.includes('请手工'));
  if (unresolved.length) throw new Error(unresolved.join('；'));
  if (doorHints.length) toast(doorHints.join('；'));
  checkWorld(w);
  const JSZip = await loadJSZip();
  const zip = new JSZip();
  zip.file('world.json', JSON.stringify(w, null, 2));
  const missing: string[] = [];
  for (const m of w.media) {
    let b: Blob | undefined;
    // 远程-only 条目不必去碰 IndexedDB；有本地 key 的远程条目仍试着带进包。
    if (m.key || !m.remote?.url) {
      try { b = await readRaw(m.key ?? m.id); } catch { b = undefined; }
    }
    if (b) zip.file(`media/${m.id}`, b);
    // 远程引用默认保留 URL，不要求本地有字节；本地有就顺手带进包，包更自包含。
    else if (!m.remote?.url) missing.push(m.name);
  }
  if (missing.length && !allowMissing) throw new MissingMedia(`这几个媒体文件在浏览器里找不到：${missing.join('、')}`);
  return zip.generateAsync({ type: 'blob' });
}

export async function exportProject() {
  if (getUI().trial) return toast('试玩中不能导出，先结束试玩');
  const name = `${getWorld().name || '世界'}.tsmap.zip`;
  await exclusive('导出', async () => {
    try {
      download(name, await buildProjectZip());
    } catch (e) {
      if (!(e instanceof MissingMedia)) return toast('导出失败：' + (e as Error).message);
      if (confirm(`${e.message}\n\n还要导出吗？（导出的工程里会缺这些文件）`)) {
        try { download(name, await buildProjectZip(true)); } catch (e2) { toast('导出失败：' + (e2 as Error).message); }
      }
    }
  });
}

/** 只导出文字数据（world.json）：体积小、方便看 diff；媒体文件不跟着走，换电脑请用 zip。 */
export function exportWorldJson() {
  if (getUI().trial) return toast('试玩中不能导出，先结束试玩');
  const w = structuredClone(getWorld());
  const doorHints = repairDoorOpenStates(w);
  const unresolved = doorHints.filter((h) => h.includes('请手工'));
  if (unresolved.length) return toast('导出失败：' + unresolved.join('；'));
  if (doorHints.length) toast(doorHints.join('；'));
  try { checkWorld(w); } catch (e) { return toast('导出失败：' + (e as Error).message); }
  download(`${w.name || '世界'}.json`, JSON.stringify(w, null, 2), 'application/json');
  toast(w.media.length ? `已导出 JSON（不含 ${w.media.length} 个媒体文件；换电脑请用「导出成 zip」）` : '已导出 JSON');
}

/** 用命令行带文件启动时才有：存回硬盘（见 scripts/open.mjs）。 */
export async function checkDiskTarget() {
  // 单文件版是 file:// 直接打开的，没有本机服务可问。跳过去，免得控制台留一条 CORS 报错。
  if (location.protocol === 'file:') return;
  try {
    const r = await fetch('/__save-target');
    if (r.ok) { const j = await r.json(); saveToken = j.token ?? ''; setUI({ diskTarget: j.path as string }); }
  } catch { /* 不是用启动器开的 */ }
}

let saveToken = '';

export async function saveToDisk() {
  if (getUI().trial) return toast('试玩中不能保存（试玩的改动不该进正式工程），先结束试玩');
  if (!getUI().diskTarget) return exportProject();
  await exclusive('保存', async () => {
    try {
      const r = await fetch('/__save', { method: 'POST', headers: { 'X-Save-Token': saveToken }, body: await buildProjectZip() });
      if (!r.ok) throw new Error(await r.text());
      const { path } = await r.json();
      setUI({ diskTarget: path });
      toast(`已保存到 ${path}`);
    } catch (e) {
      toast('保存失败：' + (e as Error).message);
    }
  });
}

/** 导入前的校验：任何写入（媒体、世界）之前先过这一关（和命令行共用 schema.js）。 */
export function parseWorld(text: string, autoOpen = false): World {
  let w: unknown;
  try { w = JSON.parse(text); } catch { throw new Error('world.json 不是有效的 JSON'); }
  if (!w || typeof w !== 'object' || !Array.isArray((w as { maps?: unknown }).maps)) throw new Error('工程文件里没有 maps 列表');
  const rawVersion = (w as { version?: unknown }).version;
  if (rawVersion !== 1 && rawVersion !== 2 && rawVersion !== 3) throw new Error(`工程版本是 ${JSON.stringify(rawVersion)}，这个编辑器只认 1 / 2 / 3`);
  const rawMaps = (w as { maps: unknown[] }).maps;
  if (rawMaps.some((m) => !m || typeof m !== 'object' || Array.isArray(m))) throw new Error('工程文件的 maps 列表里有不是对象的条目');
  for (const m of rawMaps as { name?: unknown; width?: unknown; height?: unknown; cells?: unknown; objects?: unknown }[]) {
    if (!Number.isInteger(m.width) || !Number.isInteger(m.height) || !Array.isArray(m.cells) || !Array.isArray(m.objects)) {
      throw new Error(`地图「${typeof m.name === 'string' ? m.name : '未命名'}」缺少 width / height / cells / objects`);
    }
    const width = m.width as number, height = m.height as number, cells = m.cells as unknown[], objects = m.objects as unknown[];
    const name = typeof m.name === 'string' ? m.name : '未命名';
    if (cells.length !== width * height) throw new Error(`地图「${name}」的 cells 数量不是 width × height`);
    if (objects.some((o) => !o || typeof o !== 'object' || Array.isArray(o))) throw new Error(`地图「${name}」的 objects 列表里有不是对象的条目`);
  }
  if (!Array.isArray((w as { party?: unknown }).party)) throw new Error('工程文件的 party 不是数组');
  repairWorld(w); // 旧版允许过的超范围数值先夹回来
  const doorHints = repairDoorOpenStates(w, autoOpen ? { guess: true } : undefined);
  const unresolved = doorHints.filter((h) => h.includes('请手工'));
  if (unresolved.length) throw new Error(unresolved.join('；'));
  try { migrateWorld(w as World); } catch (e) {
    throw new Error('工程结构不兼容：' + ((e as Error)?.message ?? '未知错误'));
  }
  checkWorld(w, true); // 迁移后严格查一遍，确保交给编辑器的是完整的工程
  return w as World;
}

/** 读一个媒体文件。读出错就报错（不当作"没有"）。 */
async function readRaw(key: string): Promise<Blob | undefined> {
  try { return await getRaw(key); } catch (e) { throw new Error(`读不了浏览器里的媒体文件（${(e as Error)?.message ?? e}）`); }
}

// ---------- 导入前备份 ----------
// 备份就是导入前的那份世界。它引用的媒体文件都还在（文件从不覆盖），所以恢复只换世界。
// 旧版备份另外记着"被覆盖的媒体"（swapped），那时文件会被覆盖；恢复这种旧备份时照旧版的办法换一次文件。

const OLD_BACKUP_MEDIA_KEY = 'ts-map-media-backup'; // 更旧的版本把"被覆盖的媒体"清单单独存
const BACKUP_MEDIA_PREFIX = '__backup__/';
interface Backup { world: World; swapped?: string[] }

/** 读这个标签页的备份（persist.ts 按标签页分槽；旧版的单份备份也认）。 */
function readBackup(): Backup | null {
  try {
    const s = loadSlot('backup');
    if (!s) return null;
    const j = JSON.parse(s);
    if (j && Array.isArray(j.maps)) { // 最旧的格式：直接是世界
      let swapped: string[] = [];
      try { swapped = JSON.parse(localStorage.getItem(OLD_BACKUP_MEDIA_KEY) ?? '[]'); } catch { /* 没有 */ }
      return { world: j, swapped };
    }
    return j && j.world ? { world: j.world, swapped: Array.isArray(j.swapped) ? j.swapped : [] } : null;
  } catch { return null; }
}
/** 写备份；写不下（太大）返回 false，这时原来那条备份不受影响。 */
function writeBackup(world: World): boolean {
  if (!saveSlot('backup', JSON.stringify({ world }))) return false;
  try { localStorage.removeItem(OLD_BACKUP_MEDIA_KEY); } catch { /* 留着也无妨 */ }
  return true;
}
function dropBackup() {
  dropSlot('backup');
  try { localStorage.removeItem(OLD_BACKUP_MEDIA_KEY); } catch { /* 无能为力 */ }
}
export function hasBackup() {
  return !!loadSlot('backup');
}

/** 上传途中换了工程/更新失败：只有这次真的新写了一份文件，才问用户要不要删；已有同内容文件不动。 */
export async function offerDeleteOrphanBlob(name: string, stored: { key: string; created: boolean }) {
  if (!stored.created) return;
  if (!confirm(`「${name}」没有挂到当前工程里。要把这次刚存进浏览器的文件删掉吗？\n\n如果别的标签页可能还在用这个文件，选「取消」。不删的话，之后可以用「清理用不到的文件」清掉。`)) return;
  // 同一标签页现在/撤销/备份里还有引用就不删；别的标签页无法看见，只能靠上面的提示让用户决定。
  if (reachableWorlds().some((w) => w.media.some((m) => m.key === stored.key))) { toast(`「${name}」的文件现在还有工程在用，没有删`); return; }
  try { await delBlob(stored.key); toast(`已删掉「${name}」的孤儿文件`); }
  catch { toast(`删不掉「${name}」的文件；可以之后用「清理用不到的文件」清掉`); }
}

/** 删一张媒体：物件引用、实时贴图组、以及各层记忆里的贴图一起解掉；文件本身留给撤销。 */
/** 从整份工程里摘掉一张图的所有引用；拆成纯函数是为了记住/视野那些容易漏的槽位能单独测。 */
export function clearMediaReferences(d: Draft<World>, mediaId: string) {
  type TexHolder = { texture?: { mediaId: string; frontMediaId?: string }; textureKey?: string };
  const clearTexture = (h: TexHolder) => {
    if (!h.texture) return;
    if (h.texture.mediaId === mediaId) { delete h.texture; delete h.textureKey; }
    else if (h.texture.frontMediaId === mediaId) delete h.texture.frontMediaId;
  };
  const clearShadow = (h: { shadow?: { mediaId: string } }) => {
    if (h.shadow?.mediaId === mediaId) delete h.shadow;
  };
  const clearObject = (o: MapObject) => {
    o.media = (o.media ?? []).filter((a) => a.mediaId !== mediaId);
    clearShadow(o);
  };
  d.media = d.media.filter((x) => x.id !== mediaId);
  for (const c of d.combos ?? []) {
    c.objects.forEach(clearObject);
    c.groups?.forEach(clearTexture);
  }
  for (const p of d.prefabs ?? []) { clearTexture(p); clearShadow(p); }
  for (const mat of d.materials ?? []) {
    if (mat.texture === mediaId) delete mat.texture;
    if (mat.footstep === mediaId) delete mat.footstep;
  }
  for (const m of d.maps) {
    m.objects.forEach(clearObject);
    m.groups?.forEach(clearTexture);
    m.seen.groups?.forEach(clearTexture);
    m.seen.objects.forEach(clearTexture);
    for (const L of Object.values(m.views)) {
      L.seen.groups?.forEach(clearTexture);
      L.seen.objects.forEach(clearTexture);
    }
  }
}

export function deleteMedia(mediaId: string) {
  if (getUI().nowPlaying?.mediaId === mediaId) stopMedia();
  update((d) => clearMediaReferences(d, mediaId));
}

/**
 * 清理浏览器里用不到的媒体文件：文件从不覆盖，旧版本会越攒越多。
 * 只要还有任何地方可能用到就不删：这个标签页现在的世界和撤销记录、所有标签页的自动保存和导入前的备份、旧版备份里换下来的文件。
 */
export async function cleanupMedia() {
  if (getUI().trial) return toast('试玩中不能清理，先结束试玩');
  await exclusive('清理媒体文件', async () => {
    try {
      const keep = new Set<string>();
      const add = (w: unknown) => {
        const media = (w as World | null)?.media;
        if (Array.isArray(media)) for (const m of media) { if (m?.id) keep.add(m.id); if (m?.key) keep.add(m.key); }
      };
      reachableWorlds().forEach(add);
      for (const text of allSlots()) {
        try {
          const j = JSON.parse(text);
          if (Array.isArray(j?.maps)) add(j);
          else { add(j?.world); for (const id of Array.isArray(j?.swapped) ? j.swapped : []) keep.add(BACKUP_MEDIA_PREFIX + id); }
        } catch { /* 坏的存档不管 */ }
      }
      try { for (const id of JSON.parse(localStorage.getItem(OLD_BACKUP_MEDIA_KEY) ?? '[]')) keep.add(BACKUP_MEDIA_PREFIX + id); } catch { /* 没有 */ }
      const junk = (await listStored()).filter((f) => !keep.has(f.key));
      if (!junk.length) return toast('没有用不到的文件');
      const mb = (junk.reduce((n, f) => n + f.size, 0) / 1048576).toFixed(1);
      if (!confirm(`浏览器里有 ${junk.length} 个文件（共 ${mb} MB）没有任何工程、自动保存、备份或撤销记录用到。删除吗？\n\n（如果别的标签页还开着编辑器、并且打算撤销回很早以前删掉的媒体，那份媒体会找不到。导出过的工程包里都有自己的文件，不受影响。）`)) return;
      await putBlobs(junk.map((f) => ({ id: f.key, blob: null })));
      mediaChanged();
      toast(`清理了 ${junk.length} 个文件，腾出 ${mb} MB`);
    } catch (e) {
      toast('清理失败：' + (e as Error).message);
    }
  });
}

/** 把一批新文件存进浏览器（只添不改），给世界里的媒体写上存储名。 */
async function storeMedia(w: World, files: { id: string; blob: Blob }[]) {
  const keys = new Map<string, string>();
  const ops: { id: string; blob: Blob }[] = [];
  for (const f of files) {
    const key = await contentKey(f.blob);
    keys.set(f.id, key);
    if (!(await readRaw(key)) && !ops.some((o) => o.id === key)) ops.push({ id: key, blob: f.blob });
  }
  await putBlobs(ops); // 一个事务：要么全写上，要么一个不写；写上的也只是新文件，不影响任何正在用的
  if (ops.length) mediaChanged(); // 原来缺的文件现在有了：正在等它的预览重新读
  for (const m of w.media) { const k = keys.get(m.id); if (k) m.key = k; }
}

/**
 * 导入的最后一步，所有导入方式（工程、JSON、Rabbithole、恢复备份）共用：
 * 存新文件 → 把现在的世界写成备份（写不下就问一句，取消的话什么都不变）→ 换世界。
 * 导入期间不能进试玩；万一进了，就不换世界（试玩结束时会还原成进试玩前的世界，换了也白换）。
 */
async function commitImport(w: World, files: { id: string; blob: Blob }[], ctx = worldContext()): Promise<boolean> {
  await storeMedia(w, files);
  if (getUI().trial) throw new Error('导入途中开始了试玩，没有替换世界。请结束试玩后重新导入');
  if (ctx !== worldContext()) throw new Error('导入途中换了工程，没有替换世界');
  if (!writeBackup(getWorld())) {
    if (!confirm('当前内容太大，没法留"导入前的备份"。继续导入的话，之后就不能一键恢复了。继续吗？')) return false;
    dropBackup(); // 继续的话，旧备份已经不是"这次导入前"的内容了，不能留着误导
  }
  cancelPendingPlay(); stopMedia(); // 旧世界正在放的、还没发出去的，都停掉
  replaceWorld(w);
  return true;
}

function parseWorldWithConfirm(text: string): World {
  try { return parseWorld(text); }
  catch (e) {
    if (e instanceof Error && e.message.includes('请手工') && confirm(`${e.message}\n\n这些门读不出哪一个是打开状态。要把每扇门的最后一个状态当作「打开」继续导入吗？`)) {
      return parseWorld(text, true);
    }
    throw e;
  }
}

async function importProject(file: File, ctx: string): Promise<boolean> {
  try {
    let w: World;
    const files: { id: string; blob: Blob }[] = [];
    if (/\.json$/i.test(file.name)) {
      w = parseWorldWithConfirm(await file.text()); // 单独的 JSON 不带媒体文件：浏览器里有的照用
    } else {
      const JSZip = await loadJSZip();
      const zip = await JSZip.loadAsync(file);
      const json = zip.file('world.json');
      if (!json) throw new Error('压缩包里没有 world.json');
      w = parseWorldWithConfirm(await json.async('string'));
      for (const m of w.media) {
        const f = zip.file(`media/${m.id}`);
        if (f) files.push({ id: m.id, blob: new Blob([await f.async('arraybuffer')], { type: m.mime }) });
      }
    }
    // 缺哪些文件，提交之前就算好（提交以后只做不会失败的事）
    const have = new Set(files.map((f) => f.id));
    const missing: string[] = [];
    for (const m of w.media) if (!have.has(m.id) && !m.remote?.url && !(await readRaw(m.key ?? m.id))) missing.push(m.name);
    if (!(await commitImport(w, files, ctx))) return false;
    setUI({ mapId: w.maps[0].id, selection: null, views: {}, flowId: w.flows[0]?.id ?? null });
    toast(`已导入：${w.name}${missing.length ? `（缺 ${missing.length} 个媒体文件：${missing.join('、')}）` : ''}`);
    return true;
  } catch (e) {
    toast('导入失败：' + (e as Error).message);
    return false;
  }
}

export function exportSessionMarkdown() {
  const w = getWorld();
  const s = w.session;
  const out: string[] = [`# ${w.name} · 第 ${s} 场记录`, ''];
  out.push('## 走过的事件', '');
  for (const f of w.flows) {
    const hit = f.nodes.filter((n) => n.session === s && n.status === 'happened').sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    if (!hit.length) continue;
    out.push(`### ${f.name}`);
    hit.forEach((n) => out.push(`- ${n.title}${n.origin === 'record' ? '（意外分支）' : ''}`));
    out.push('');
  }
  out.push('## 时间线', '');
  const d = (t: number) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  w.log.filter((e) => e.session === s).forEach((e) => out.push(`- ${d(e.at)} ${e.text}`));
  download(`${w.name}-第${s}场记录.md`, out.join('\n'), 'text/markdown');
}

async function importRabbitholeFile(file: File, ctx: string): Promise<boolean> {
  try {
    const { importRabbithole } = await import('./importRabbithole');
    const { world, blobs, summary } = await importRabbithole(file);
    checkWorld(world, true);
    if (!(await commitImport(world, blobs, ctx))) return false;
    setUI({ mapId: world.maps[0].id, selection: null, views: {}, flowId: world.flows[0]?.id ?? null, mode: 'edit', tool: 'select' });
    toast(summary);
    return true;
  } catch (e) {
    toast('Rabbithole 导入失败：' + (e as Error).message);
    return false;
  }
}

/** 换回上一次导入前的内容。现在的内容又成了备份，所以可以来回切换。 */
export async function restoreBackup() {
  if (getUI().trial) return toast('试玩中不能恢复，先结束试玩');
  await exclusive('恢复', async () => {
    const ctx = worldContext();
    try {
      const b = readBackup();
      if (!b) return;
      const w = parseWorldWithConfirm(JSON.stringify(b.world));
      if (b.swapped?.length) {
        // 旧版备份：那时导入会覆盖同 ID 的文件，旧文件存在 __backup__/ 里。把它们存成新文件（不再覆盖），世界改为引用新文件
        const files: { id: string; blob: Blob }[] = [];
        const lost: string[] = [];
        for (const id of b.swapped) {
          const bak = await readRaw(BACKUP_MEDIA_PREFIX + id);
          if (bak) files.push({ id, blob: bak }); else lost.push(w.media.find((m) => m.id === id)?.name ?? id);
        }
        if (lost.length) throw new Error(`备份里的这些媒体文件找不到了：${lost.join('、')}。没有恢复，现在的内容不变`);
        await storeMedia(w, files);
      } else {
        // 新版备份：引用的文件都还在，检查一下
        const lost: string[] = [];
        for (const m of w.media) if (!(await readRaw(m.key ?? m.id))) lost.push(m.name);
        if (lost.length && !confirm(`备份里的这些媒体文件在浏览器里找不到：${lost.join('、')}。仍然恢复吗？`)) return;
      }
      if (!(await commitImport(w, [], ctx))) return;
      setUI({ mapId: w.maps[0].id, selection: null, views: {}, flowId: w.flows[0]?.id ?? null });
      toast(`已恢复：${w.name}`);
    } catch (e) {
      toast('恢复失败：' + (e as Error).message);
    }
  });
}

/** 自动认出文件类型：本编辑器的工程，或 Rabbithole 的地图。 */
export async function importAnyFile(file: File): Promise<boolean> {
  if (getUI().trial) { toast('试玩中不能导入，先结束试玩'); return false; }
  const ok = await exclusive('导入', async () => { // 从读文件的第一步就占住：这期间不能试玩、保存、再导入
    const ctx = worldContext();
    let rabbithole = false;
    try {
      if (/\.json$/i.test(file.name)) {
        const j = JSON.parse(await file.text());
        rabbithole = Array.isArray(j.levels) && !Array.isArray(j.maps);
      } else {
        const JSZip = await loadJSZip();
      const zip = await JSZip.loadAsync(file);
        rabbithole = !zip.file('world.json') && !!zip.file('map.json');
      }
    } catch (e) {
      toast('读不了这个文件：' + (e as Error).message);
      return false;
    }
    return rabbithole ? importRabbitholeFile(file, ctx) : importProject(file, ctx);
  });
  return ok ?? false;
}

/** 用命令行带文件启动时（npm start -- 文件），打开页面就自动导入。 */
export async function autoLoadFromLauncher() {
  const name = new URLSearchParams(location.search).get('load');
  if (!name) return;
  try {
    const res = await fetch('/__load');
    if (!res.ok) throw new Error((await res.text().catch(() => '')) || `启动器没有提供文件（${res.status}）`);
    const done = await importAnyFile(new File([await res.blob()], name));
    // 导入成功之后才去掉 ?load：大工程读到一半刷新，页面会重新导入而不是退回浏览器里的旧自动保存。
    if (done) history.replaceState(null, '', location.pathname);
  } catch (e) {
    toast('自动导入失败：' + (e as Error).message);
  }
}

// ---------- 视野：共享 / 各自独立；拿到地图；标记 ----------

export const MARK_LIFE = 20; // 标记默认能留多少分钟（战斗里 = 4 回合）。依据：遗忘曲线在头 20 分钟掉得最快

/** 切到"各自独立"时，每个人从全队已知的那份开始（之前一起看到的大家都知道）。 */
export function setVisionMode(mode: World['visionMode']) {
  update(d => { d.visionMode = mode; });
}
export function setVisionGroup(pcId: string, groupId: string | null | undefined) {
  update(d => { const p = d.party.find(p => p.id === pcId); if (p) p.visionGroupId = groupId; });
}
export function deleteVisionGroup(groupId: string) {
  update(d => {
    d.visionGroups = (d.visionGroups ?? []).filter(g => g.id !== groupId);
    for (const p of d.party) if (p.visionGroupId === groupId) p.visionGroupId = null;
  });
}

/** 玩家拿到了这张图的地图：没去过的地方都变成灰色记忆，只记得地形（墙、门、房间），不记得里面有什么。 */
export function giveMapKnowledge(mapId: string, pcIds?: string[]) {
  update((d) => {
    const m = findMap(d, mapId);
    if (!m) return;
    const learn = (L: import('../core/types').VisionLayer) => {
      L.seen.cellRevs ??= Array(m.width * m.height).fill(0);
      L.seen.architectureRevs ??= {};
      L.seen.materialCells ??= {};
      const rev = (d.observationSeq ?? 0) + 1;
      L.fog.forEach((f, k) => {
        if (f) return;
        L.fog[k] = 2;
        L.seen.cells[k] = m.cells[k];
        L.seen.cellRevs![k] = rev;
        const mid = materialAtCell(m, k);
        if (mid) L.seen.materialCells![k] = mid; else delete L.seen.materialCells![k];
      });
      L.seen.architecture = [...clipArchitecture(m, L, 1, L.seen.architecture ?? []), ...clipArchitecture(m, L, 2)];
      for (let key = 0; key < m.width * m.height * 9; key++) L.seen.architectureRevs![key] = rev;
    };
    for (const L of knowledgeLayers(d, m, pcIds)) learn(L);
    log(d, 'reveal', `玩家拿到了「${m.name}」的地图`, mapId);
  });
}

/** 默认全队；角色目标在分组模式下扩至其有效组。 */
export function paintFog(mapId: string, cells: [number, number][], kind: 'fogReveal' | 'fogHide' | 'fogBlack', pcIds?: string[]) {
  update(d => {
    const m = findMap(d, mapId); if (!m) return;
    for (const L of knowledgeLayers(d, m, pcIds)) for (const [x, y] of cells) {
      if (x < 0 || y < 0 || x >= m.width || y >= m.height) continue;
      const i = y * m.width + x;
      L.fog[i] = kind === 'fogReveal' ? 1 : kind === 'fogHide' && L.fog[i] ? 2 : 0;
      // 细格地形没有独立的迷雾层：大格可见/记忆决定整格 3×3 一起显示。
      if (kind === 'fogBlack') { L.seen.cells[i] = ''; if (L.seen.cellRevs) L.seen.cellRevs[i] = 0; }
    }
  });
}

export function addMark(mapId: string, author: string, x: number, y: number, symbol: string, text: string) {
  update((d) => {
    const now = Date.now();
    d.marks = d.marks.filter((k) => now - k.createdAt < k.life * 60000); // 顺手清掉过期的
    d.marks.push({ id: uid(), mapId, x, y, author, symbol, text, createdAt: now, life: MARK_LIFE });
  });
}

  /** 大格画笔：写 cells，并把 3×3 小格重新铺成同一地形。 */
export function paintTerrainCells(mapId: string, cells: [number, number][], terrainId: string | null) {
  updateTerrainFast(mapId, (m) => {
    for (const [x, y] of cells) {
      if (x < 0 || y < 0 || x >= m.width || y >= m.height) continue;
      m.cells[y * m.width + x] = terrainId ?? '';
      for (let sy = 0; sy < 3; sy++) for (let sx = 0; sx < 3; sx++) m.fineCells[subKey(m, x * 3 + sx, y * 3 + sy)] = terrainId ?? '';
    }
  });
}

/** 小格画笔：直接写 fineCells；不需要先细分。 */
export function paintTerrainSubcells(mapId: string, cells3: [number, number][], terrainId: string | null) {
  updateTerrainFast(mapId, (m) => {
    for (const [x3, y3] of cells3) {
      if (x3 < 0 || y3 < 0 || x3 >= m.width * 3 || y3 >= m.height * 3) continue;
      m.fineCells[subKey(m, x3, y3)] = terrainId ?? '';
    }
  });
}

/** 大格材质：写 materialCells；清掉这一格下的 9 个小格材质覆盖，回到大格底。 */
export function paintMaterialCells(mapId: string, cells: [number, number][], materialId: string | null) {
  updateMaterialFast(mapId, (m) => {
    const mm = m as GameMap;
    for (const [x, y] of cells) {
      if (x < 0 || y < 0 || x >= mm.width || y >= mm.height) continue;
      const i = y * mm.width + x;
      if (materialId) mm.materialCells![i] = materialId; else delete mm.materialCells![i];
      for (let sy = 0; sy < 3; sy++) for (let sx = 0; sx < 3; sx++) delete mm.fineMaterials![subKey(mm, x * 3 + sx, y * 3 + sy)];
    }
  });
}

/** 小格材质：写 fineMaterials；没有就退回大格材质。 */
export function paintMaterialSubcells(mapId: string, cells3: [number, number][], materialId: string | null) {
  updateMaterialFast(mapId, (m) => {
    const mm = m as GameMap;
    for (const [x3, y3] of cells3) {
      if (x3 < 0 || y3 < 0 || x3 >= mm.width * 3 || y3 >= mm.height * 3) continue;
      const key = subKey(mm, x3, y3);
      if (materialId) mm.fineMaterials![key] = materialId;
      else delete mm.fineMaterials![key];
    }
  });
}


// ---------- 贴图组（CellGroup）----------
//
// 贴图组只是画出来的外观，不参与移动、视野、迷雾、高度和 D100。
// 一次操作只改一个组，并且放在一个 update 里，撤销/重做一步到位。

/** 新建一个空组；返回 id，找不到地图返回 null。默认地面层 z=0。 */
export function addCellGroup(mapId: string, name?: string, z = 0): string | null {
  const map = findMap(getWorld(), mapId);
  if (!map) return null;
  const id = uid();
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    m.groups ??= [];
    m.groups.push({ id, name: name?.trim() || `贴图组 ${m.groups.length + 1}`, cells: [], z, texture: undefined });
  });
  return id;
}

export function deleteCellGroup(mapId: string, groupId: string) {
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    m.groups = (m.groups ?? []).filter((g) => g.id !== groupId);
  });
  if (getUI().groupId === groupId) setUI({ groupId: null, ...(getUI().tool === 'groupPaint' ? { tool: 'select' as const } : {}) });
}

export function renameCellGroup(mapId: string, groupId: string, name: string) {
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    const g = m.groups?.find((x) => x.id === groupId); if (g) g.name = name;
  });
}

/** 往组里涂小格；erase=true 就擦掉。重复格只留一份，按 key 排好。 */
export function paintCellGroup(mapId: string, groupId: string, cells3: [number, number][], erase = false) {
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    const g = m.groups?.find((x) => x.id === groupId); if (!g) return;
    const set = new Set(g.cells);
    for (const [x3, y3] of cells3) {
      if (x3 < 0 || y3 < 0 || x3 >= m.width * 3 || y3 >= m.height * 3) continue;
      const key = subKey(m, x3, y3);
      if (erase) set.delete(key); else set.add(key);
    }
    g.cells = [...set].sort((a, b) => a - b);
  });
}

/** 重建 TextureSpec 时保留方向字段，避免换图/上传后方向回到 0°。 */
function textureOrientationFields(t?: TextureSpec): Pick<TextureSpec, 'rotate' | 'flipX'> {
  return {
    ...(t?.rotate ? { rotate: normalizeTextureRotation(t.rotate) } : {}),
    ...(t?.flipX ? { flipX: true } : {}),
  };
}

function applyTextureOrientation(texture: TextureSpec, patch: Pick<TextureSpec, 'rotate' | 'flipX'>): boolean {
  let touched = false;
  if (patch.rotate !== undefined) {
    const rotate = normalizeTextureRotation(patch.rotate);
    if (rotate) {
      if (texture.rotate !== rotate) { texture.rotate = rotate; touched = true; }
    } else if (texture.rotate !== undefined) { delete texture.rotate; touched = true; }
  }
  if (patch.flipX !== undefined) {
    if (patch.flipX) {
      if (!texture.flipX) { texture.flipX = true; touched = true; }
    } else if (texture.flipX) { delete texture.flipX; touched = true; }
  }
  return touched;
}

/** 物件整组旋转/镜像时，贴图方向跟着走；地面组不走这条路，方向由作者显式设。 */
function turnedTexture(texture: TextureSpec, turn: number, mirror: boolean): TextureSpec {
  const orientation = composeTextureOrientation(texture, turn, mirror);
  const next = { ...texture };
  if (orientation.rotate) next.rotate = orientation.rotate; else delete next.rotate;
  if (orientation.flipX) next.flipX = true; else delete next.flipX;
  return next;
}

/** 绑一张图；null 表示解掉贴图，但组和格子保留。 */
export function setCellGroupTexture(mapId: string, groupId: string, mediaId: string | null) {
  const media = mediaId ? getWorld().media.find((m) => m.id === mediaId) : undefined;
  const problem = mediaId ? slotProblem(media, 'floor') : null;
  if (problem) { toast(problem); return; }
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    const g = m.groups?.find((x) => x.id === groupId); if (!g) return;
    if (!mediaId) delete g.texture;
    else g.texture = {
      mediaId, fit: g.texture?.fit ?? 'fill', opacity: g.texture?.opacity ?? 1,
      ...textureOrientationFields(g.texture),
    };
  });
}

/** 改素材自身方向；不动物件脚印、格子或碰撞。顶图和立面图都用这一套。 */
export function setCellGroupOrientation(mapId: string, groupId: string, patch: Pick<TextureSpec, 'rotate' | 'flipX'>) {
  update((d) => {
    const g = findMap(d, mapId)?.groups?.find((x) => x.id === groupId);
    if (!g?.texture) return;
    applyTextureOrientation(g.texture, patch);
  });
}

/** 地面贴图按 N×N 格重复；0 表示拉伸整组。 */
export function setCellGroupTile(mapId: string, groupId: string, tile: number) {
  update((d) => {
    const g = findMap(d, mapId)?.groups?.find((x) => x.id === groupId);
    if (!g?.texture) return;
    const n = Math.max(0, Math.min(64, Math.round(tile * 100) / 100));
    if (n > 0) g.texture.tile = n; else delete g.texture.tile;
  });
}

export function setCellGroupFit(mapId: string, groupId: string, fit: TextureFit) {
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    const g = m.groups?.find((x) => x.id === groupId); if (!g?.texture) return;
    g.texture.fit = fit;
  });
}

export function setCellGroupOpacity(mapId: string, groupId: string, opacity: number) {
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    const g = m.groups?.find((x) => x.id === groupId); if (!g?.texture) return;
    g.texture.opacity = Math.max(0, Math.min(1, Number.isFinite(opacity) ? opacity : 1));
  });
}

export function setCellGroupZ(mapId: string, groupId: string, z: number) {
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    const g = m.groups?.find((x) => x.id === groupId); if (g) g.z = Math.max(-1000000, Math.min(1000000, Math.round(Number.isFinite(z) ? z : 0)));
  });
}

/** 给物件挂一张外观贴图。一个物件最多一个组；组格子永远按物件脚印重算，不给自由涂形状。
 *  墙/门这类建筑物件本轮不接；返回组 ID（找不到物件或建筑物件返回 null）。 */
export function setObjectTexture(mapId: string, objectId: string, mediaId: string, fit?: TextureFit, media?: MediaMeta): string | null {
  const world = getWorld();
  const map = findMap(world, mapId);
  const obj = map?.objects.find((o) => o.id === objectId);
  if (!map || !obj || obj.kind !== 'object' || isArchitectureObject(obj)) return null;
  if (fit !== undefined && fit !== 'fill' && fit !== 'contain') return null;
  const existingMedia = world.media.find((m) => m.id === mediaId);
  if (media && (media.id !== mediaId || !media.mime.startsWith('image/'))) return null;
  if (!existingMedia && !media) return null;
  if (existingMedia && !existingMedia.mime.startsWith('image/')) return null;
  const topProblem = slotProblem(existingMedia ?? media, 'top');
  if (topProblem) { toast(topProblem); return null; }
  const existing = map.groups?.find((g) => g.objectId === objectId);
  const id = existing?.id ?? uid();
  const name = existing?.name ?? `${obj.name}·贴图`;
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    const o = m.objects.find((x) => x.id === objectId);
    if (!o || o.kind !== 'object' || isArchitectureObject(o)) return;
    if (media && !d.media.some((x) => x.id === media.id)) d.media.push(media);
    m.groups ??= [];
    let g = m.groups.find((x) => x.objectId === objectId);
    if (!g) { g = { id, name, cells: [], objectId: objectId }; m.groups.push(g); }
    g.cells = objectFootprintCells(m.width, m.height, o);
    const bounds = groupBounds(m.width, g.cells, m.height);
    if (bounds) g.bounds = bounds; else delete g.bounds;
    g.texture = {
      mediaId, fit: fit ?? g.texture?.fit ?? 'fill', opacity: g.texture?.opacity ?? 1,
      ...textureOrientationFields(g.texture),
    };
  });
  return id;
}

/** 批量套外观时按字段给：没给的字段不动，null 表示摘掉。 */
export interface ObjectLookPatch {
  topMediaId?: string | null;
  frontMediaId?: string | null;
  fit?: TextureFit;
  opacity?: number;
  rotate?: TextureRotation;
  flipX?: boolean;
  artHeight?: number | null;
}

const isTextureable = (o: MapObject) => o.kind === 'object' && !isArchitectureObject(o);

/**
 * 批量套外观：一次 update、一个撤销步，把同一份 look 落到多个物件上。
 * 顶图会顺手把贴图组的格子/包围盒按物件脚印重算（和单件 setObjectTexture 一致）。
 * 返回真正改到的物件 id：不是物件、是建筑、图不是图片的都会被跳过。
 */
export function applyObjectLook(mapId: string, ids: string[], patch: ObjectLookPatch, media?: MediaMeta): string[] {
  const world = getWorld();
  const map = findMap(world, mapId);
  if (!map) return [];
  const targets = [...new Set(ids)].filter((id) => {
    const o = map.objects.find((x) => x.id === id);
    return !!o && isTextureable(o);
  });
  if (!targets.length) return [];
  const imageOk = (id: string) => world.media.some((m) => m.id === id && m.mime.startsWith('image/'))
    || (media?.id === id && media.mime.startsWith('image/'));
  if (patch.topMediaId && !imageOk(patch.topMediaId)) return [];
  if (patch.frontMediaId && !imageOk(patch.frontMediaId)) return [];
  const slotMeta = (id: string) => world.media.find((m) => m.id === id) ?? (media?.id === id ? media : undefined);
  if (patch.topMediaId && slotProblem(slotMeta(patch.topMediaId), 'top')) return [];
  if (patch.frontMediaId && slotProblem(slotMeta(patch.frontMediaId), 'front')) return [];
  if (patch.fit !== undefined && patch.fit !== 'fill' && patch.fit !== 'contain') return [];
  if (patch.opacity !== undefined && !(patch.opacity >= 0 && patch.opacity <= 1)) return [];
  if (patch.rotate !== undefined && !isTextureRotation(patch.rotate)) return [];
  if (patch.flipX !== undefined && typeof patch.flipX !== 'boolean') return [];
  if (patch.artHeight !== undefined && patch.artHeight !== null && !(patch.artHeight > 0 && patch.artHeight <= 6)) return [];

  const changed: string[] = [];
  update((d) => {
    const m = findMap(d, mapId);
    if (!m) return;
    if (media && !d.media.some((x) => x.id === media.id)) d.media.push(media);
    for (const id of targets) {
      const o = m.objects.find((x) => x.id === id);
      if (!o || !isTextureable(o)) continue;
      let touched = false;
      if (patch.artHeight !== undefined) {
        if (patch.artHeight === null) {
          if (o.artHeight !== undefined) { delete o.artHeight; touched = true; }
        } else { o.artHeight = patch.artHeight; touched = true; }
      }
      if (patch.topMediaId !== undefined) {
        m.groups ??= [];
        if (patch.topMediaId === null) {
          const before = m.groups.length;
          m.groups = m.groups.filter((x) => x.objectId !== id);
          if (m.groups.length !== before) touched = true;
        } else {
          let g = m.groups.find((x) => x.objectId === id);
          if (!g) { g = { id: uid(), name: `${o.name}·贴图`, cells: [], objectId: id }; m.groups.push(g); }
          g.cells = objectFootprintCells(m.width, m.height, o);
          const bounds = groupBounds(m.width, g.cells, m.height);
          if (bounds) g.bounds = bounds; else delete g.bounds;
          g.texture = {
            ...(g.texture ?? {}),
            mediaId: patch.topMediaId,
            fit: patch.fit ?? g.texture?.fit ?? 'fill',
            opacity: patch.opacity ?? g.texture?.opacity ?? 1,
          };
          if (patch.frontMediaId !== undefined) {
            if (patch.frontMediaId) g.texture.frontMediaId = patch.frontMediaId; else delete g.texture.frontMediaId;
          }
          touched = true;
        }
      } else {
        const g = m.groups?.find((x) => x.objectId === id);
        if (g?.texture) {
          if (patch.frontMediaId !== undefined) {
            if (patch.frontMediaId) {
              if (g.texture.frontMediaId !== patch.frontMediaId) { g.texture.frontMediaId = patch.frontMediaId; touched = true; }
            } else if (g.texture.frontMediaId) { delete g.texture.frontMediaId; touched = true; }
          }
          if (patch.fit !== undefined) { g.texture.fit = patch.fit; touched = true; }
          if (patch.opacity !== undefined) { g.texture.opacity = patch.opacity; touched = true; }
        }
      }
      const textureGroup = m.groups?.find((x) => x.objectId === id);
      if (textureGroup?.texture && applyTextureOrientation(textureGroup.texture, { rotate: patch.rotate, flipX: patch.flipX })) touched = true;
      if (touched) changed.push(id);
    }
  });
  return changed;
}

/** 把主选那件的整套外观（顶图 / 立面 / 铺法 / 不透明度 / 立面高）复制给其余选中件。 */
export function copyObjectLook(mapId: string, fromId: string, ids: string[]): string[] {
  const map = findMap(getWorld(), mapId);
  const src = map?.objects.find((o) => o.id === fromId);
  if (!map || !src || !isTextureable(src)) return [];
  const tex = map.groups?.find((g) => g.objectId === fromId)?.texture;
  // 主选这件本来就没有外观：什么都不写，别把别人身上的图顺手扒了（要扒有专门的「全部摘掉贴图」）。
  if (!tex?.mediaId) return [];
  const patch: ObjectLookPatch = {
    topMediaId: tex.mediaId, fit: tex.fit, opacity: tex.opacity,
    rotate: normalizeTextureRotation(tex.rotate), flipX: !!tex.flipX,
  };
  if (tex.frontMediaId) patch.frontMediaId = tex.frontMediaId;
  if (src.artHeight !== undefined) patch.artHeight = src.artHeight;
  return applyObjectLook(mapId, ids.filter((id) => id !== fromId), patch);
}

/** 给某个方向配走图帧条（横向并排）；传 null 摘掉这个方向。 */
export function setTokenWalkSheet(mapId: string, tokenId: string, dir: 'down' | 'up' | 'side', mediaId: string | null) {
  update((d) => {
    const t = findMap(d, mapId)?.tokens.find((x) => x.id === tokenId);
    if (!t || !t.art) return;
    const walk = { ...(t.art.walk ?? {}) };
    if (mediaId) walk[dir] = mediaId; else delete walk[dir];
    if (!walk.down && !walk.up && !walk.side) delete t.art.walk;
    else t.art.walk = walk;
  });
}

/** 走图的帧数和速度。帧数按帧条横向切几份，默认 4。 */
export function setTokenWalkSettings(mapId: string, tokenId: string, patch: { cols?: number; fps?: number }) {
  update((d) => {
    const t = findMap(d, mapId)?.tokens.find((x) => x.id === tokenId);
    if (!t || !t.art) return;
    const walk = { ...(t.art.walk ?? {}) };
    if (patch.cols !== undefined) walk.cols = Math.max(1, Math.min(12, Math.round(patch.cols)));
    if (patch.fps !== undefined) walk.fps = Math.max(1, Math.min(30, Math.round(patch.fps)));
    if (!walk.down && !walk.up && !walk.side) delete t.art.walk;
    else t.art.walk = walk;
  });
}

/** 给物件配影子层；传 { mediaId: null } 摘掉，回到引擎画的椭圆。 */
export function setObjectShadow(mapId: string, objectId: string, patch: Partial<{ mediaId: string | null; dx: number; dy: number; h: number }>) {
  update((d) => {
    const o = findMap(d, mapId)?.objects.find((x) => x.id === objectId);
    if (!o) return;
    if (patch.mediaId === null) { delete o.shadow; return; }
    if (typeof patch.mediaId === 'string') {
      const bad = slotProblem(getWorld().media.find((m) => m.id === patch.mediaId), 'shadow');
      if (bad) { toast(bad); return; }
    }
    const prev = o.shadow;
    const mediaId = patch.mediaId ?? prev?.mediaId;
    if (!mediaId) return;
    o.shadow = {
      mediaId,
      dx: Math.max(-2, Math.min(2, Math.round((patch.dx ?? prev?.dx ?? 0) * 100) / 100)),
      dy: Math.max(-2, Math.min(2, Math.round((patch.dy ?? prev?.dy ?? 0.02) * 100) / 100)),
      h: Math.max(0.05, Math.min(2, Math.round((patch.h ?? prev?.h ?? 0.35) * 100) / 100)),
    };
  });
}

/**
 * 一件物件 → 元件快照。media 传当前工程的媒体表；顺带把这条元件用到的媒体元数据带出来，
 * 存进全局库时图片文件才跟着走（blob 本来就在全局 IndexedDB 里）。
 */
function prefabSnapshot(media: readonly MediaMeta[], map: GameMap, obj: MapObject, opts: { name?: string; category?: string } = {}) {
  const group = map.groups?.find((g) => g.objectId === obj.id);
  const prefab: ObjectPrefab = {
    id: uid(),
    name: (opts.name ?? '').trim() || obj.name || '新元件',
    icon: obj.icon || '',
    category: normalizeCategory(opts.category),
    w: obj.w, h: obj.h, height: obj.height,
    color: obj.color,
    states: [...obj.states],
    createdAt: Date.now(),
  };
  if (obj.artHeight != null) prefab.artHeight = obj.artHeight;
  if (group?.texture) prefab.texture = { ...group.texture };
  if (obj.shadow) prefab.shadow = { ...obj.shadow };
  if (obj.blocksWhen) prefab.blocksWhen = [...obj.blocksWhen];
  if (obj.physical) prefab.physical = { ...obj.physical };
  if (obj.pushable) prefab.pushable = true;
  if (obj.heavy) prefab.heavy = true;
  if (obj.notes) prefab.notes = obj.notes;
  const used = prefabUsedMediaIds(prefab)
    .map((id) => media.find((m) => m.id === id))
    .filter((m): m is MediaMeta => !!m);
  return { prefab, media: used };
}

/** 地图上这件物件能不能存成元件；不能就说清原因。 */
function prefabSource(mapId: string, objectId: string) {
  const world = getWorld();
  const map = findMap(world, mapId);
  const obj = map?.objects.find((o) => o.id === objectId);
  if (!map || !obj || obj.kind !== 'object') { toast('先选中一件物件'); return null; }
  if (isArchitectureObject(obj)) { toast('墙和门洞属于建筑，不能存成普通元件'); return null; }
  return { world, map, obj };
}

/** 把地图上一件物件连外观、尺寸、常用属性一起存成「成型的物件」（本工程）。返回元件 id。 */
export function savePrefabFromObject(mapId: string, objectId: string, opts: { name?: string; category?: string } = {}): string | null {
  const src = prefabSource(mapId, objectId);
  if (!src) return null;
  const { prefab } = prefabSnapshot(src.world.media, src.map, src.obj, opts);
  update((d) => { d.prefabs ??= []; d.prefabs.push(prefab); });
  return prefab.id;
}

/** 同上，但直接存进全局库（跨工程用）。 */
export function saveObjectToGlobal(mapId: string, objectId: string, opts: { name?: string; category?: string } = {}): string | null {
  const src = prefabSource(mapId, objectId);
  if (!src) return null;
  const { prefab, media } = prefabSnapshot(src.world.media, src.map, src.obj, opts);
  appendToGlobal([prefab], media);
  return prefab.id;
}

/** 把本工程里的元件复制一份到全局库（图片元数据一起带过去）。 */
export function copyPrefabToGlobal(prefabId: string): boolean {
  const world = getWorld();
  const p = world.prefabs?.find((x) => x.id === prefabId);
  if (!p) return false;
  const used = prefabUsedMediaIds(p, { includeThumb: true })
    .map((id) => world.media.find((m) => m.id === id))
    .filter((m): m is MediaMeta => !!m);
  appendToGlobal([{ ...structuredClone(p), id: uid() }], used);
  return true;
}

/** 导出全局库为 .tslib.zip（目录 + 图片）。返回数量，UI 负责提示缺图。 */
export async function exportGlobalLibrary(): Promise<{ prefabs: number; media: number; missing: number; dropped: number; bytes: number }> {
  const r = await buildLibraryZip(getPrefabCatalog());
  const stamp = new Date().toISOString().slice(0, 10);
  download(`素材库-${stamp}.tslib.zip`, r.blob);
  return { prefabs: r.prefabs, media: r.media, missing: r.missing.length, dropped: r.droppedPrefabs.length, bytes: r.blob.size };
}

/** 从库文件导入全局库。merge=保留现有、同 id 覆盖；overwrite=整体替换（先读成功再动旧的）。 */
export async function importGlobalLibrary(file: Blob, mode: 'merge' | 'overwrite' = 'merge'): Promise<{ prefabs: number; media: number; missing: string[]; dropped: number }> {
  const r = await readLibraryZip(file);
  if (mode === 'overwrite') replaceGlobalCatalog({ prefabs: r.prefabs, media: r.media });
  else appendToGlobal(r.prefabs, r.media);
  return { prefabs: r.prefabs.length, media: r.media.length, missing: r.missing, dropped: r.droppedPrefabs.length };
}

/** 把全局库里的元件复制进本工程（媒体缺什么补什么），返回工程内的新元件 id。 */
export function copyGlobalPrefabToProject(globalId: string): string | null {
  const cat = getPrefabCatalog();
  const src = cat.prefabs.find((p) => p.id === globalId);
  if (!src) return null;
  const clone: ObjectPrefab = { ...structuredClone(src), id: uid() };
  const used = prefabUsedMediaIds(clone, { includeThumb: true })
    .map((id) => cat.media.find((m) => m.id === id))
    .filter((m): m is MediaMeta => !!m);
  update((d) => {
    for (const m of used) if (!d.media.some((x) => x.id === m.id)) d.media.push({ ...m });
    d.prefabs ??= [];
    d.prefabs.push(clone);
  });
  return clone.id;
}

/** 用地图上的这件物件刷新全局元件的外观（名字/分类保留库里的）。 */
export function refreshGlobalFromObject(globalId: string, mapId: string, objectId: string): boolean {
  const src = prefabSource(mapId, objectId);
  if (!src) return false;
  const { prefab, media } = prefabSnapshot(src.world.media, src.map, src.obj);
  return replaceGlobalLook(globalId, prefab, media);
}

/** 批量导入：把准备好的元件和媒体一次性加进本工程（一步撤销）。 */
export function addPrefabsToProject(prefabs: ObjectPrefab[], media: MediaMeta[]) {
  if (!prefabs.length) return;
  update((d) => {
    for (const m of media) if (!d.media.some((x) => x.id === m.id)) d.media.push({ ...m });
    d.prefabs ??= [];
    d.prefabs.push(...prefabs);
  });
}

/** 远程媒体和本地媒体内容一样？本地 key 是 v:<sha256 前 20 字节>，远程是完整 sha256。 */
function sameMediaContent(existing: MediaMeta, incoming: MediaMeta): boolean {
  const sha = incoming.remote?.sha256?.toLowerCase();
  if (!sha) return false;
  return existing.remote?.sha256?.toLowerCase() === sha || existing.key?.toLowerCase() === `v:${sha.slice(0, 40)}`;
}

/** 同 id 但内容不同：给远程媒体换一个安全的新 id，避免把工程里已有的同名图顶掉。 */
function uniqueMediaId(base: string, sha: string | undefined, used: Set<string>): string {
  const stem = base.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'remote';
  const suffix = sha ? sha.slice(0, 8) : uid();
  const head = `${stem}_${suffix}`.slice(0, 58);
  let id = head;
  let n = 2;
  while (used.has(id)) id = `${head}_${n++}`.slice(0, 64);
  return id;
}

/** 把一个远程媒体落到某个媒体表里：复用同内容的旧 id，冲突才新建。 */
function targetMediaId(existing: MediaMeta | undefined, incoming: MediaMeta, used: Set<string>): { id: string; add: boolean } {
  if (!existing) { used.add(incoming.id); return { id: incoming.id, add: true }; }
  if (sameMediaContent(existing, incoming)) return { id: existing.id, add: false };
  const id = uniqueMediaId(incoming.id, incoming.remote?.sha256, used);
  used.add(id);
  return { id, add: true };
}

/** 克隆元件时把媒体引用换成落库后的 id；不认识的 id 原样保留。 */
function remapPrefabMedia(p: ObjectPrefab, ids: Map<string, string>): ObjectPrefab {
  const clone = structuredClone(p);
  const remap = (id: string | undefined) => (id && ids.has(id) ? ids.get(id)! : id);
  if (clone.thumbMediaId) clone.thumbMediaId = remap(clone.thumbMediaId)!;
  if (clone.texture) {
    if (clone.texture.mediaId) clone.texture.mediaId = remap(clone.texture.mediaId)!;
    if (clone.texture.frontMediaId) clone.texture.frontMediaId = remap(clone.texture.frontMediaId)!;
  }
  if (clone.shadow?.mediaId) clone.shadow.mediaId = remap(clone.shadow.mediaId)!;
  return clone;
}

/** 只把远程媒体引用进本工程：不复制字节，world.media 里带 remote URL 即可。 */
export function addRemoteMediaToProject(media: MediaMeta[]): number {
  let added = 0;
  update((d) => {
    const used = new Set(d.media.map((x) => x.id));
    for (const m of media) {
      const target = targetMediaId(d.media.find((x) => x.id === m.id), m, used);
      if (target.add) { d.media.push({ ...m, id: target.id }); added++; }
    }
  });
  return added;
}

/** 把远程元件引用进本工程：克隆元件 id，媒体按内容复用/换 id；返回新元件 id，方便 UI 直接拿在手上。 */
export function addRemotePrefabsToProject(prefabs: ObjectPrefab[], media: MediaMeta[]): string[] {
  if (!prefabs.length) return [];
  const ids: string[] = [];
  update((d) => {
    const used = new Set(d.media.map((x) => x.id));
    const remap = new Map<string, string>();
    for (const m of media) {
      const target = targetMediaId(d.media.find((x) => x.id === m.id), m, used);
      if (target.add) d.media.push({ ...m, id: target.id });
      remap.set(m.id, target.id);
    }
    d.prefabs ??= [];
    for (const p of prefabs) {
      const clone = { ...remapPrefabMedia(p, remap), id: uid() };
      d.prefabs.push(clone);
      ids.push(clone.id);
    }
  });
  return ids;
}

/** 把远程元件引用进全局库（跨工程）；同样只克隆元件 id，媒体保留远程引用。 */
export function addRemotePrefabsToGlobal(prefabs: ObjectPrefab[], media: MediaMeta[]): string[] {
  if (!prefabs.length) return [];
  const cat = getPrefabCatalog();
  const used = new Set(cat.media.map((x) => x.id));
  const remap = new Map<string, string>();
  const extra: MediaMeta[] = [];
  for (const m of media) {
    const target = targetMediaId(cat.media.find((x) => x.id === m.id), m, used);
    if (target.add) extra.push({ ...m, id: target.id });
    remap.set(m.id, target.id);
  }
  const clones = prefabs.map((p) => ({ ...remapPrefabMedia(p, remap), id: uid() }));
  appendToGlobal(clones, extra);
  return clones.map((p) => p.id);
}

/** 用地图上的这件物件覆盖元件的外观和尺寸（属性也一起）；已放下的实例不会跟着变。 */
export function refreshPrefabFromObject(prefabId: string, mapId: string, objectId: string): boolean {
  const world = getWorld();
  const map = findMap(world, mapId);
  const obj = map?.objects.find((o) => o.id === objectId);
  if (!map || !obj || obj.kind !== 'object' || isArchitectureObject(obj)) return false;
  if (!world.prefabs?.some((p) => p.id === prefabId)) return false;
  const group = map.groups?.find((g) => g.objectId === objectId);
  update((d) => {
    const p = d.prefabs?.find((x) => x.id === prefabId); if (!p) return;
    p.w = obj.w; p.h = obj.h; p.height = obj.height; p.color = obj.color;
    if (obj.icon) p.icon = obj.icon;
    if (obj.artHeight != null) p.artHeight = obj.artHeight; else delete p.artHeight;
    if (group?.texture) p.texture = { ...group.texture }; else delete p.texture;
    if (obj.shadow) p.shadow = { ...obj.shadow }; else delete p.shadow;
    if (obj.blocksWhen) p.blocksWhen = [...obj.blocksWhen]; else delete p.blocksWhen;
    if (obj.physical) p.physical = { ...obj.physical }; else delete p.physical;
    if (obj.pushable) p.pushable = true; else delete p.pushable;
    if (obj.heavy) p.heavy = true; else delete p.heavy;
  });
  return true;
}

export function setPrefabCategory(prefabId: string, category?: string | null) {
  const cat = normalizeCategory(category);
  update((d) => {
    const p = d.prefabs?.find((x) => x.id === prefabId); if (!p) return;
    if (cat) p.category = cat; else delete p.category;
  });
}

export function renamePrefab(prefabId: string, name: string) {
  const v = name.trim(); if (!v) return;
  update((d) => { const p = d.prefabs?.find((x) => x.id === prefabId); if (p) p.name = v.slice(0, 60); });
}

export function deletePrefab(prefabId: string) {
  update((d) => { if (d.prefabs) d.prefabs = d.prefabs.filter((x) => x.id !== prefabId); });
}

/** 放下一个元件快照（工程库和全局库共用）。extraMedia 是全局库元件需要补进工程的媒体。 */
function stampPrefabLike(mapId: string, pf: ObjectPrefab, x: number, y: number, extraMedia: MediaMeta[] = []): string | null {
  const ui = getUI();
  if (ui.trial || !canEditMap(ui)) return null;
  const map = findMap(getWorld(), mapId);
  if (!map) return null;
  if (pf.w > map.width || pf.h > map.height) { toast(`「${pf.name}」比这张地图还大（${pf.w}×${pf.h}），放不下`); return null; }
  const cx = Math.max(0, Math.min(map.width - pf.w, Math.floor(x)));
  const cy = Math.max(0, Math.min(map.height - pf.h, Math.floor(y)));
  const o = newObject('object', cx, cy, pf.w, pf.h);
  o.name = pf.name;
  o.icon = pf.icon || '';
  o.height = pf.height;
  o.color = pf.color;
  if (pf.artHeight != null) o.artHeight = pf.artHeight;
  if (pf.states?.length) { o.states = [...pf.states]; o.state = 0; }
  if (pf.blocksWhen) o.blocksWhen = [...pf.blocksWhen];
  if (pf.physical) o.physical = { ...pf.physical };
  if (pf.pushable) o.pushable = true;
  if (pf.heavy) o.heavy = true;
  if (pf.shadow) o.shadow = { ...pf.shadow };
  if (pf.notes) o.notes = pf.notes;
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    for (const mm of extraMedia) if (!d.media.some((x) => x.id === mm.id)) d.media.push({ ...mm });
    m.objects.push(o);
    if (pf.texture) {
      m.groups ??= [];
      const g: CellGroup = { id: uid(), name: `${pf.name}·贴图`, cells: [], objectId: o.id, texture: { ...pf.texture } };
      m.groups.push(g);
      g.cells = objectFootprintCells(m.width, m.height, o);
      const bounds = groupBounds(m.width, g.cells, m.height);
      if (bounds) g.bounds = bounds;
    }
  });
  return o.id;
}

/** 从本工程库放下一件元件。 */
export function stampPrefab(mapId: string, prefabId: string, x: number, y: number): string | null {
  const pf = getWorld().prefabs?.find((p) => p.id === prefabId);
  return pf ? stampPrefabLike(mapId, pf, x, y) : null;
}

/** 从全局库放下一件元件：先把用到的媒体补进本工程，再放。 */
export function stampGlobalPrefab(mapId: string, globalId: string, x: number, y: number): string | null {
  const cat = getPrefabCatalog();
  const pf = cat.prefabs.find((p) => p.id === globalId);
  if (!pf) return null;
  const used = prefabUsedMediaIds(pf, { includeThumb: true })
    .map((id) => cat.media.find((m) => m.id === id))
    .filter((m): m is MediaMeta => !!m);
  return stampPrefabLike(mapId, pf, x, y, used);
}

/** 贴图归类（单张）。 */
export function setMediaCategory(mediaId: string, category?: string | null) {
  const cat = normalizeCategory(category);
  update((d) => {
    const m = d.media.find((x) => x.id === mediaId); if (!m) return;
    if (cat) m.category = cat; else delete m.category;
  });
}

/** 一批贴图同一个分类（多选归类用）。 */
export function setMediaCategoryBulk(ids: readonly string[], category?: string | null) {
  const cat = normalizeCategory(category);
  update((d) => {
    if (!ids.length) return;
    const set = new Set(ids);
    for (const m of d.media) if (set.has(m.id)) { if (cat) m.category = cat; else delete m.category; }
  });
}

/** 给棋子配立绘。patch 只改传进来的那几项；三项都空了就整个删掉。 */
export function setTokenArt(mapId: string, tokenId: string, patch: Partial<{ down: string | null; up: string | null; side: string | null; height: number }>) {
  update((d) => {
    const t = findMap(d, mapId)?.tokens.find((x) => x.id === tokenId);
    if (!t) return;
    const next = { ...(t.art ?? {}) };
    for (const k of ['down', 'up', 'side'] as const) {
      if (patch[k] === null) delete next[k];
      else if (typeof patch[k] === 'string') next[k] = patch[k] as string;
    }
    if (patch.height !== undefined) {
      const v = Math.max(0.5, Math.min(6, Math.round(patch.height * 100) / 100));
      next.height = v;
    }
    if (!next.down && !next.up && !next.side && next.height === undefined) delete t.art;
    else t.art = next;
  });
}

/** 整张图共用一张墙皮。传 null 摘掉（回到色块墙）。 */
export function setMapWallSkin(mapId: string, skin: { mediaId?: string | null; topMediaId?: string | null; doorMediaId?: string | null; windowMediaId?: string | null; cap?: number; height?: number; tile?: number }) {
  update((d) => {
    const m = findMap(d, mapId); if (!m) return;
    // 正面摘掉＝整张墙皮没了；只改墙顶时不删。
    if (skin.mediaId === null) { delete m.wallSkin; return; }
    for (const id of [skin.mediaId, skin.topMediaId, skin.doorMediaId, skin.windowMediaId]) {
      if (typeof id !== 'string') continue;
      const bad = slotProblem(getWorld().media.find((x) => x.id === id), 'wall');
      if (bad) { toast(bad); return; }
    }
    const prev = m.wallSkin;
    const mediaId = skin.mediaId ?? prev?.mediaId;
    if (!mediaId) return;
    const next: typeof m.wallSkin = {
      mediaId,
      cap: Math.max(0, Math.min(512, Math.round(skin.cap ?? prev?.cap ?? 24))),
      height: Math.max(0.2, Math.min(6, Math.round((skin.height ?? prev?.height ?? 1.6) * 100) / 100)),
    };
    // 平铺宽 0 = 拉伸（老工程都这样），所以只在 > 0 时写进去。
    const tile = Math.round(skin.tile ?? prev?.tile ?? 0);
    if (tile > 0) next!.tile = Math.min(4096, tile);
    const top = skin.topMediaId === null ? undefined : (skin.topMediaId ?? prev?.topMediaId);
    if (top) next!.topMediaId = top;
    const door = skin.doorMediaId === null ? undefined : (skin.doorMediaId ?? prev?.doorMediaId);
    if (door) next!.doorMediaId = door;
    const win = skin.windowMediaId === null ? undefined : (skin.windowMediaId ?? prev?.windowMediaId);
    if (win) next!.windowMediaId = win;
    m.wallSkin = next;
  });
}

/** 给物件的贴图挂一张立面图；传 null 摘掉。立面图必须挂在已有的顶视图上。 */
export function setObjectFrontTexture(mapId: string, objectId: string, mediaId: string | null): string | null {
  const world = getWorld();
  const map = findMap(world, mapId);
  const obj = map?.objects.find((o) => o.id === objectId);
  if (!map || !obj || obj.kind !== 'object' || isArchitectureObject(obj)) return '找不到物件';
  const group = map.groups?.find((g) => g.objectId === objectId);
  if (!mediaId) {
    if (group?.texture) update((d) => {
      const g = findMap(d, mapId)?.groups?.find((x) => x.objectId === objectId);
      if (g?.texture) delete g.texture.frontMediaId;
    });
    return null;
  }
  const meta = world.media.find((m) => m.id === mediaId);
  if (!meta || !meta.mime.startsWith('image/')) return '这张不是图片';
  const bad = slotProblem(meta, 'front');
  if (bad) return bad;
  if (!group?.texture) return '先给物件选一张顶视图';
  update((d) => {
    const g = findMap(d, mapId)?.groups?.find((x) => x.objectId === objectId);
    if (g?.texture) g.texture.frontMediaId = mediaId;
  });
  return null;
}

/** 物件的立面高（格）。只认美术高度，和物理 height（米）分开。 */
export function setObjectArtHeight(mapId: string, objectId: string, cells: number | null) {
  update((d) => {
    const o = findMap(d, mapId)?.objects.find((x) => x.id === objectId);
    if (!o) return;
    const v = cells === null ? NaN : Number(cells);
    if (!Number.isFinite(v) || v <= 0) delete o.artHeight;
    else o.artHeight = Math.min(6, Math.round(v * 100) / 100);
  });
}

/** 解掉物件外观贴图：删掉这个物件的物件组，不留空组。 */
export function clearObjectTexture(mapId: string, objectId: string) {
  const map = findMap(getWorld(), mapId);
  const group = map?.groups?.find((g) => g.objectId === objectId);
  if (group) deleteCellGroup(mapId, group.id);
}

export function addArchitectureWall(mapId: string, a: { x: number; y: number }, b: { x: number; y: number }, material: 'wall' | 'glass', thickness: number): string | null {
  const m = findMap(getWorld(), mapId); if (!m) return '找不到地图';
  const o = { ...newObject('object', 0, 0, 1, 1), name: material === 'glass' ? '玻璃墙' : '墙', height: 2.4, icon: '', states: ['固定'], geometry: { kind: 'wall' as const, a, b, material, thickness } };
  Object.assign(o, architectureObjectBounds({ ...m, objects: [...m.objects, o] }, o));
  try { checkArchitecture({ ...m, objects: [...m.objects, o] }); } catch (e) { return (e as Error).message; }
  update(d => {
    const dm = findMap(d, mapId)!;
    dm.objects.push(o);
  });
  setUI({ selection: { type: 'object', mapId, id: o.id } }); return null;
}
export function addArchitectureDoor(mapId: string, wallId: string, offset: number, width = 3): string | null {
  const m = findMap(getWorld(), mapId); if (!m) return '找不到墙';
  const o = { ...newObject('object', 0, 0, 1, 1), name: '门', height: 2.4, icon: '', states: ['关闭', '打开'], blocksWhen: [0], opening: { wallId, offset, width, openStates: [1] } };
  Object.assign(o, architectureObjectBounds(m, o));
  const candidate = { ...m, objects: [...m.objects, o] };
  try { checkArchitecture(candidate); } catch (e) { return (e as Error).message; }
  const error = architectureTransitionError(m, candidate); if (error) return error;
  update(d => { findMap(d, mapId)!.objects.push(o); });
  setUI({ selection: { type: 'object', mapId, id: o.id } }); return null;
}
function doorInteractionError(m: GameMap, id: string): string | null {
  const door = m.objects.find(o => o.id === id && o.opening);
  if (!getUI().trial || !door) return null;
  const pl = getUI().trial!, t = m.tokens.find(t => t.id === pl.players[pl.current]?.tokenId);
  const rect = architectureGeometry(m, true).find(r => r.objectId === id);
  if (!rect || !t || door.hidden) return '需要靠近门才能开关';
  const mid = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  const geometry = architectureGeometry(m).filter(r => r.objectId !== id);
  const world = getWorld(), pc = world.party.find(p => p.id === t.pcId);
  if (Math.hypot(tokenPosition(t).x - mid.x, tokenPosition(t).y - mid.y) > 1.5 || !visiblePoint(world, m, viewerOf(t, { sex: pc?.sex, heightCm: pc?.heightCm }), mid, geometry)) return '需要靠近门才能开关';
  return null;
}
export function toggleArchitectureDoor(mapId: string, id: string): string | null {
  const m = findMap(getWorld(), mapId), door = m?.objects.find(o => o.id === id && o.opening); if (!m || !door) return '找不到门';
  const idx = door.states.findIndex((_, i) => door.opening!.openStates.includes(i) !== openingIsOpen(door));
  return idx < 0 ? '门缺少关闭或打开状态' : setObjectState(mapId, id, idx);
}
export function eraseArchitecture(mapId: string, id: string, _doorOnly = false) { deleteMapObject(mapId, id); }
export function moveMapToken(mapId: string, id: string, p: { x: number; y: number }): string | null {
  const m = findMap(getWorld(), mapId), t = m?.tokens.find(t => t.id === id); if (!m || !t) return '找不到棋子';
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return '无效位置';
  const fine = hasFineDetail(m, Math.floor(p.x), Math.floor(p.y));
  p = fine ? { x: (Math.floor(p.x * 3) + .5) / 3, y: (Math.floor(p.y * 3) + .5) / 3 } : { x: Math.floor(p.x) + .5, y: Math.floor(p.y) + .5 };
  // 尸体躺在地上，队友直接抬走就行：不管路径通不通，也不占路。
  if (!t.corpse && !characterPathClear(getWorld(), m, tokenPosition(t), p, id)) return '人物或墙体挡住了路径';
  update(d => {
    const dm = findMap(d, mapId)!;
    const dt = dm.tokens.find(t => t.id === id)!;
    setTokenPosition(dm, dt, p);
    // 死者的记录位置跟着尸体走，以后查「死在哪」不会指着旧地方。
    if (dt.corpse && dt.pcId) {
      const pc = d.party.find(x => x.id === dt.pcId);
      if (pc?.deathPlace) pc.deathPlace = { mapId, x: Math.floor(p.x), y: Math.floor(p.y) };
    }
  }); return null;
}


// ---------- 高度 ----------

/** 单格抬高/压低。delta 是 +1 或 −1；拖动时每经过一格调一次。返回实际改动了几格。 */
export function nudgeHeight(mapId: string, cells: [number, number][], delta: number): number {
  let changed = 0;
  update((d) => {
    const m = findMap(d, mapId);
    if (!m) return;
    for (const [x, y] of cells) {
      if (x < 0 || y < 0 || x >= m.width || y >= m.height) continue;
      const before = m.heights?.[y * m.width + x] ?? 0;
      // 负数就是往地面以下挖坑，不是错误值。
      const after = clampHeight(before + delta);
      if (after === before) continue;
      setHeight(m, x, y, after);
      changed++;
    }
  });
  return changed;
}

/** 框选的一片设成同一个高度。压平就是 0。返回改动了几格。 */
export function setHeightArea(mapId: string, rect: { x0: number; y0: number; x1: number; y1: number }, height: number): number {
  let changed = 0;
  update((d) => {
    const m = findMap(d, mapId);
    if (!m) return;
    const x0 = Math.max(0, Math.min(rect.x0, rect.x1));
    const y0 = Math.max(0, Math.min(rect.y0, rect.y1));
    const x1 = Math.min(m.width - 1, Math.max(rect.x0, rect.x1));
    const y1 = Math.min(m.height - 1, Math.max(rect.y0, rect.y1));
    const target = clampHeight(height);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const before = m.heights?.[y * m.width + x] ?? 0;
      if (before === target) continue;
      setHeight(m, x, y, target);
      changed++;
    }
  });
  return changed;
}
