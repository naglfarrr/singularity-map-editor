import { identityKnowledge, playerObject } from '../scene/identity';
import { isArchitectureObject, openingIsOpen, architectureObjectBounds, furnitureSweepBlocked, tokenPosition } from '../scene/architecture';
import { objectEnabled } from '../core/objectData.js';
import { toggleArchitectureDoor } from '../runtime/actions';
import type { Draft } from 'immer';
import { useEffect, useRef, useState } from 'react';
import { canEditMap, getUI, getWorld, setUI, toast, update, useUI, useWorld, worldContext, selectedObjectIds, type UIState } from '../core/store';
import type { Connection, GameMap, MapObject, MediaMeta, Secret, TextureFit, TextureRotation, Token, World } from '../core/types';
import { CONN_LABEL, TIERS, TIER_LABEL } from '../core/types';
import { TEXTURE_ROTATIONS } from '../core/texture';
import {
  deleteMap, duplicateMap, fillEmptyCells, findMap, giveMapKnowledge, reshapeMaps, setVisionMode, findObj, fireAttach, hideSecret, itemsAt, jumpTo, resizeMap, revealSecret,
  revealObjectIdentity, hideObjectIdentity, sameSel, setObjectEnabled, setObjectState, setObjectStates, resetRoom, applyRoomLayout, moveSlidingObject, deleteMapObject,
  addCellGroup, deleteCellGroup, renameCellGroup, setCellGroupTexture, setCellGroupFit, setCellGroupTile, setCellGroupOpacity, setCellGroupOrientation, setCellGroupZ, setObjectTexture, clearObjectTexture, offerDeleteOrphanBlob,
  applyObjectLook, copyObjectLook, setObjectFrontTexture, savePrefabFromObject, copyObjectsToClipboard, hasObjectClipboard, pasteObjectsFromClipboard, alignObjects, setObjectsHeight, setObjectsColor, deleteMapObjects, transformObjects,
} from '../runtime/actions';
import { imageDims, dimsLabel, fitsSlot, ROLE_LABEL, SLOT_LABEL, slotProblem, type MediaSlot } from '../runtime/mediaSlot';
import { checkSlidingMove, seesSlidingObject, slidingPuzzleForObject } from '../scene/sliding';
import { CELL_METERS, nearestPc, type Nearest } from '../scene/perception';
import { cellName, parseCell, rangeName, uid } from '../core/util';
import { MAX_SIDE } from '../core/schema.js';
import { storeBlobStatus, useBlobUrl } from '../runtime/media';
import { blankCellCount } from '../core/grid';
import { clampHpToMax, npcHpPool, parseNpcHpMaxInput } from '../rules/combat';
import { Area, Check, Num, Row, Section, Txt } from './fields';
import { ObjectInteractionPanel } from './ObjectInteraction';

/** 上传是异步的：文件存完回来时，只有仍然停在同一个工程、编辑模式、同一个物件上，才允许挂图。
 *  抽出来是为了能单独测守卫顺序；调用方负责把返回的提示 toast 出来、把文件交给孤儿清理。 */
export function objectTextureUploadError(ctxBefore: unknown, ctxNow: unknown, now: UIState, mapId: string, objectId: string, exists: boolean): string | null {
  // 试玩开始/结束也会换 worldContext；先报“离开编辑模式”，比一律说“工程换了”准确。
  if (!canEditMap(now) || now.trial) return '上传完成时已经离开编辑模式，没有加进去';
  if (ctxBefore !== ctxNow) return '上传完成时世界已经变了（换工程或试玩结束），没有加进去';
  if (!exists) return '上传完成时物件已经不在了';
  const sel = now.selection;
  if (!(sel?.type === 'object' && sel.mapId === mapId && sel.id === objectId)) return '上传完成时已经不在这个物件上了，没有加进去';
  return null;
}

export function Inspector() {
  const w = useWorld();
  const ui = useUI();
  const sel = ui.selection;
  const map = findMap(w, ui.mapId);
  if (!map) return null;
  let body: JSX.Element | null = null;
  if (sel?.type === 'object') {
    const o = findObj(w, sel.mapId, sel.id);
    const selectedMap = findMap(w, sel.mapId);
    if (o && selectedMap && (objectEnabled(selectedMap, o) || canEditMap(ui)))
      body = <ObjectInspector key={o.id} world={w} mapId={sel.mapId} o={o} ui={ui} />;
  } else if (sel?.type === 'token') {
    const t = findMap(w, sel.mapId)?.tokens.find((x) => x.id === sel.id);
    if (t) body = <TokenInspector world={w} mapId={sel.mapId} t={t} />;
  } else if (sel?.type === 'conn') {
    const c = w.connections.find((x) => x.id === sel.id);
    if (c) body = <ConnInspector world={w} c={c} editable={canEditMap(ui)} />;
  }
  const batchIds = sel?.type === 'object' ? selectedObjectIds(sel) : [];
  // 组合模板里常有墙：批量面板的主选尽量落到普通物件，墙和门只在数量提示里出现。
  const batchMapId = sel?.type === 'object' ? sel.mapId : '';
  const batchPrimary = batchIds.find((id) => {
    const o = findObj(w, batchMapId, id); return o && !isArchitectureObject(o);
  }) ?? (sel?.type === 'object' ? sel.id : '');
  const batch = sel?.type === 'object' && batchIds.length > 1
    ? <BatchObjectsPanel key={`batch-${sel.mapId}-${batchPrimary}-${batchIds.join('|')}`} world={w} mapId={sel.mapId} ids={batchIds} primaryId={batchPrimary} ui={ui} />
    : null;
  const batchPrimaryName = batchPrimary ? findObj(w, batchMapId, batchPrimary)?.name ?? batchPrimary : '';
  return (
    <>
      {batch}
      {batch && body
        ? <details className="single-fold"><summary>主选单件：{batchPrimaryName}（仅改这一件）</summary>{body}</details>
        : body}
      <StackList world={w} map={map} ui={ui} />
      {!body && (
        <>
          {sel?.type === 'cell' && sel.mapId === map.id && <CellInfo world={w} map={map} x={sel.x} y={sel.y} editable={canEditMap(ui)} />}
          <MapInspector world={w} map={map} editable={canEditMap(ui)} />
        </>
      )}
      <RoomReset map={map} />
      <CellGroups world={w} map={map} ui={ui} editable={canEditMap(ui)} />
      <Section title="建筑层">
        {map.objects.filter(o => objectEnabled(map, o) && isArchitectureObject(o) && (!ui.trial || !o.hidden && (() => {
          const t = map.tokens.find(t => t.id === ui.trial!.players[ui.trial!.current]?.tokenId), b = architectureObjectBounds(map, o);
          return t && Math.hypot(tokenPosition(t).x - b.x - b.w / 2, tokenPosition(t).y - b.y - b.h / 2) <= 1.5;
        })())).map(o => <div key={o.id} className="card">
          <button onClick={() => setUI({ selection: { type: 'object', mapId: map.id, id: o.id }, tab: 'inspect' })}>{o.name}</button>
          {o.opening && <> · 净宽 {o.opening.width * .25}m <button onClick={() => { const e = toggleArchitectureDoor(map.id, o.id); if (e) toast(e); }}>{openingIsOpen(o) ? '关门' : '开门'}</button></>}
        </div>)}
      </Section>
      <SlidingPuzzles world={w} map={map} ui={ui} />
    </>
  );
}


/** 按用途过滤的选图下拉：合用的排前面；不合用的也列出来但置灰，
 *  让人知道「媒体库里确实有这张，只是它标的是立面」，而不是干脆看不见。 */
function MediaOptions({ images, slot }: { images: MediaMeta[]; slot: MediaSlot }) {
  const ok = images.filter((m) => fitsSlot(m, slot));
  const bad = images.filter((m) => !fitsSlot(m, slot));
  const label = (m: MediaMeta) => (dimsLabel(m) ? `${m.name} · ${dimsLabel(m)}` : m.name);
  return (
    <>
      {ok.map((m) => <option key={m.id} value={m.id}>{label(m)}</option>)}
      {bad.map((m) => <option key={m.id} value={m.id} disabled>{m.name}（{ROLE_LABEL[m.role!]}，不能当{SLOT_LABEL[slot]}）</option>)}
    </>
  );
}

/** 已经挂着、但用途对不上的图：老工程里会有（那时还没有用途标注），给一句人话。 */
function SlotWarn({ images, mediaId, slot }: { images: MediaMeta[]; mediaId?: string | null; slot: MediaSlot }) {
  const problem = slotProblem(images.find((m) => m.id === mediaId), slot);
  return problem ? <div className="hint">⚠︎ {problem}</div> : null;
}

/** 贴图组：地面 / 贴花是纯外观层，不参与规则。 */
function CellGroups({ world, map, ui, editable }: { world: World; map: GameMap; ui: UIState; editable: boolean }) {
  const [busy, setBusy] = useState(false);
  if (!editable || ui.trial) return null;
  // 物件贴图组不当地面/贴花组用；它的入口在物件检查器（3-B 接）。
  const groups = (map.groups ?? []).filter((g) => !g.objectId);
  const group = groups.find((g) => g.id === ui.groupId);
  const images = world.media.filter((m) => m.mime.startsWith('image/'));
  const make = () => {
    const id = addCellGroup(map.id);
    if (id) setUI({ groupId: id, tool: 'groupPaint', selection: null, tab: 'inspect' });
  };
  const upload = async (file: File | null) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) return toast('贴图要图片文件');
    setBusy(true);
    const ctx = worldContext(); // 上传途中换工程：传完不挂到另一个世界
    const id = uid();
    let stored: { key: string; created: boolean } | null = null;
    try {
      stored = await storeBlobStatus(file);
      if (ctx !== worldContext()) {
        toast('上传完成时工程已经换了，没有加进去');
        await offerDeleteOrphanBlob(file.name, stored);
        return;
      }
      const dims = await imageDims(file);
      update((d) => {
        d.media.push({ id, name: file.name, mime: file.type, size: file.size, key: stored!.key, role: 'floor', ...dims });
        const g = findMap(d, map.id)?.groups?.find((x) => x.id === group!.id);
        if (g) g.texture = {
          mediaId: id, fit: g.texture?.fit ?? 'fill', opacity: g.texture?.opacity ?? 1,
          ...(g.texture?.rotate ? { rotate: g.texture.rotate } : {}),
          ...(g.texture?.flipX ? { flipX: true } : {}),
        };
      });
    } catch {
      if (stored) await offerDeleteOrphanBlob(file.name, stored);
      toast(`上传失败：${file.name}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="贴图组" extra={<button className="small" onClick={make}>＋ 新建</button>}>
      <div className="hint">贴图只改外观，不影响移动、视野、高度。整组铺一张图，可以铺任意形状的格子。</div>
      {!groups.length && <div className="hint">还没有贴图组。新建一个，切到「分组贴图」在地图上拖。</div>}
      {groups.map((g) => (
        <div key={g.id} className="list-row">
          <button className={ui.groupId === g.id ? 'chip on' : 'chip'} onClick={() => setUI({ groupId: g.id, tool: 'groupPaint', selection: null, tab: 'inspect' })}>
            {g.name} <span className="muted">{g.cells.length} 小格</span>
          </button>
          <button className="danger small" title="删除这个贴图组" onClick={() => {
            if (!confirm(`删除贴图组「${g.name}」？`)) return;
            deleteCellGroup(map.id, g.id);
          }}>×</button>
        </div>
      ))}
      {group && (
        <div className="sub">
          <div className="sub-title">正在画：{group.name}</div>
          <Row label="名字"><Txt value={group.name} onChange={(v) => renameCellGroup(map.id, group.id, v)} /></Row>
          <Row label="层"><span className="inline">
            <Num value={group.z ?? 0} onChange={(v) => setCellGroupZ(map.id, group.id, v)} />
            <span className="hint">地面 0–9，贴花 10–19</span>
          </span></Row>
          <Row label="贴图"><select value={group.texture?.mediaId ?? ''} onChange={(e) => setCellGroupTexture(map.id, group.id, e.target.value || null)}>
            <option value="">不贴图</option>
            <MediaOptions images={images} slot="floor" />
          </select></Row>
          <label className="upload" title="上传一张图片作为这张图的贴图">
            {busy ? '上传中…' : '上传图片'}
            <input type="file" accept="image/*" disabled={busy} onChange={(e) => { upload(e.target.files?.[0] ?? null); e.target.value = ''; }} />
          </label>
          {group.texture && <TexturePreview mediaId={group.texture.mediaId} />}
          <SlotWarn images={images} mediaId={group.texture?.mediaId} slot="floor" />
          <Row label="铺法"><select value={group.texture?.fit ?? 'fill'} onChange={(e) => setCellGroupFit(map.id, group.id, e.target.value as TextureFit)}>
            <option value="fill">铺满整组</option>
            <option value="contain">完整放进整组</option>
          </select></Row>
          <Row label="素材方向"><span className="inline">
            <select value={group.texture?.rotate ?? 0} disabled={!group.texture} onChange={(e) => setCellGroupOrientation(map.id, group.id, { rotate: Number(e.target.value) as TextureRotation })}>
              {TEXTURE_ROTATIONS.map((r) => <option key={r} value={r}>{r}°</option>)}
            </select>
            <label className="check"><input type="checkbox" disabled={!group.texture} checked={!!group.texture?.flipX}
              onChange={(e) => setCellGroupOrientation(map.id, group.id, { flipX: e.target.checked })} /> 镜像</label>
          </span></Row>
          <div className="hint">方向只改贴图内容，不改格子形状；90° 的斑马线适合做南北向。</div>
          <Row label="重复（格）"><Num value={group.texture?.tile ?? 0} step={1} min={0} max={64} onChange={(v) => setCellGroupTile(map.id, group.id, v)} /></Row>
          <Row label="不透明度"><Num value={group.texture?.opacity ?? 1} step={0.1} min={0} max={1} onChange={(v) => setCellGroupOpacity(map.id, group.id, v)} /></Row>
          <div className="hint">「重复」填几，贴图就按几格一小块平铺；0 = 拉伸整组。地板一般填素材里画了几块砖。</div>
          <div className="hint">用「分组贴图」拖：Shift 擦掉。一次拖动只算一步撤销。</div>
        </div>
      )}
    </Section>
  );
}

function TexturePreview({ mediaId }: { mediaId: string }) {
  const url = useBlobUrl(mediaId);
  return url ? <div className="texture-preview"><img src={url} alt="贴图预览" /></div> : <div className="hint">图片载入中…</div>;
}

/** 记过复位点的房间：带团、试玩时随手把家具和状态挪回去。 */
function RoomReset({ map }: { map: GameMap }) {
  const ui = useUI();
  const rooms = map.rooms.filter((r) => r.reset || r.layouts?.length);
  if (!rooms.length) return null;
  const choose = (roomId: string, layoutId: string) => {
    const error = applyRoomLayout(map.id, roomId, layoutId);
    if (error) toast(error);
  };
  return (
    <Section title="房间排布与复位">
      {rooms.map((r) => {
        const active = r.layouts?.find((l) => l.id === r.activeLayoutId);
        return <div key={r.id} className="card" style={{ borderLeft: `3px solid ${r.color}` }}>
          <div className="card-title"><b>{r.name}</b><span className="spacer" />
            {r.reset && <button className="small" onClick={() => resetRoom(map.id, r.id)}>复位</button>}
          </div>
          {!!r.layouts?.length && <div className="hint">本场排布：{active?.name ?? '尚未选择'}</div>}
          {(ui.mode === 'run' || ui.trial) && r.layouts?.some(l => l.interactive) && <>
            <div className="btns">{r.layouts.filter(l => l.interactive).map(l => <button key={l.id} className={r.activeLayoutId === l.id ? 'small on' : 'small'}
              title={l.description} onClick={() => choose(r.id, l.id)}>{l.name}</button>)}</div>
            <div className="hint">互动排布：一次切换到目标位置，不模拟搬运路径；目标被人物或挡路物件占用时拒绝，保留原复位点。</div>
          </>}
          {ui.trial && r.layouts?.some(l => l.interactive) && <div className="hint">试玩同样可在右侧「检查器」切换；关闭右侧面板时按 ] 展开。</div>}
          {ui.mode === 'prep' && !ui.trial && <>
            <div role="radiogroup" aria-label={`${r.name}的本场排布`}>
              {r.layouts?.map((l) => <label key={l.id} className="card" style={{ display: 'block', cursor: 'pointer' }}>
                <input type="radio" name={`room-layout-${map.id}-${r.id}`} checked={r.activeLayoutId === l.id}
                  onChange={() => choose(r.id, l.id)} /> {l.name}
                {l.description && <div className="hint">{l.description}</div>}
              </label>)}
            </div>
            {active && <button className="small" onClick={() => {
              if (confirm(`重新应用「${active.name}」？将重置当前房间进度，家具的位置和状态会回到这个排布。`)) choose(r.id, active.id);
            }}>重新应用已选排布</button>}
            {!!r.layouts?.length && <div className="hint">每个房间本场只选一种。选择会重置当前房间进度，并更新复位点。</div>}
          </>}
        </div>;
      })}
      <div className="hint">复位恢复家具的位置和状态。编辑地图时在左侧「房间」保存排布；备团时选择本场排布。</div>
    </Section>
  );
}

/** 试玩仅列出当前角色可见的滑块，按钮与画布拖动共用移动规则。 */
function SlidingPuzzles({ world, map, ui }: { world: World; map: GameMap; ui: UIState }) {
  const [message, setMessage] = useState<{ mapId: string; text: string } | null>(null);
  const allowed = !ui.trial || ui.trial.mapId === map.id;
  const visible = (id: string) => objectEnabled(map, map.objects.find(o => o.id === id)) &&
    (!ui.trial || seesSlidingObject(world, map, id, ui.trial.players[ui.trial.current]?.tokenId ?? ''));
  return <>{map.slidingPuzzles?.map((puzzle) => {
    const selected = ui.selection;
    const block = selected?.type === 'object' && selected.mapId === map.id && puzzle.objectIds.includes(selected.id) && visible(selected.id)
      ? map.objects.find((o) => o.id === selected.id) : undefined;
    const target = map.objects.find((o) => o.id === puzzle.targetId);
    const gate = map.objects.find((o) => o.id === puzzle.gateId);
    const solved = puzzle.goal && objectEnabled(map, target) && objectEnabled(map, gate) && gate?.state === 1 &&
      target?.x === puzzle.goal.x && target?.y === puzzle.goal.y;
    return <Section key={puzzle.id} title={`滑块棋盘 · ${puzzle.name}`}>
      <div className="kv">边界 {rangeName(puzzle)}{puzzle.goal ? ` · 目标左上角 ${cellName(puzzle.goal.x, puzzle.goal.y)}${solved ? ' · 已到位，门已打开' : ''}` : ' · 腾挪书架，实际走通通道'}</div>
      <div className="chips">
        {puzzle.objectIds.filter(visible).map((id) => {
          const o = map.objects.find((x) => x.id === id);
          return o && <button key={id} className={block?.id === id ? 'chip on' : 'chip'} disabled={!allowed}
            onClick={() => { setMessage(null); setUI({ selection: { type: 'object', mapId: map.id, id } }); }}>
            {ui.trial ? playerObject(o, ui.trial.players[ui.trial.current]?.pcId).name : o.name}{id === puzzle.targetId ? '（目标）' : ''} · {cellName(o.x, o.y)} · {o.w}×{o.h}
          </button>;
        })}
      </div>
      <div className="btns">
        {([['上', 0, -1], ['下', 0, 1], ['左', -1, 0], ['右', 1, 0]] as const).map(([label, dx, dy]) => {
          const error = block ? checkSlidingMove(world, map, block.id, block.x + dx, block.y + dy) : '先选一个滑块';
          return <button key={label} disabled={!allowed || !!error} title={error ?? `向${label}移一格`}
            onClick={() => {
              if (!block) return;
              const error = moveSlidingObject(map.id, block.id, block.x + dx, block.y + dy);
              setMessage({ mapId: map.id, text: error ?? `${ui.trial ? playerObject(block, ui.trial.players[ui.trial.current]?.pcId).name : block.name}向${label}移动一格` });
            }}>{label}</button>;
        })}
      </div>
      {message?.mapId === map.id && <div role="status" className="hint">{message.text}</div>}
      <div className="hint">可直接拖动家具，松手时提交整段直线移动；也可选块后按方向按钮，每次一格。试玩只能操作当前角色看得见的家具。人物不必站在推动侧；不能旋转或穿过其它家具、人物。{puzzle.goal ? '目标块到位开门，移开关门。' : '腾挪书架，实际走通通道。'}</div>
      {!allowed && <div className="hint">试玩时只能操作当前试玩地图的棋盘。</div>}
    </Section>;
  })}</>;
}

/** 一格多物：列出这一格上的所有东西。 */
function StackList({ world, map, ui }: { world: World; map: GameMap; ui: UIState }) {
  const p = ui.pick;
  if (!p || p.mapId !== map.id) return null;
  const items = itemsAt(world, map, p.x, p.y);
  if (items.length < 2) return null;
  return (
    <Section title={`${cellName(p.x, p.y)} 这一格有 ${items.length} 样东西`}>
      {items.map((it, i) => (
        <button key={i} type="button" className={`stack-row ${sameSel(it.sel, ui.selection) ? 'on' : ''}`}
          aria-pressed={sameSel(it.sel, ui.selection)}
          onClick={() => setUI({ selection: it.sel })}>
          <span>{it.label}</span><span className="muted">{it.kind}</span>
        </button>
      ))}
      <div className="hint">在地图上同一格再点一下，也会依次切换。</div>
    </Section>
  );
}

function CellInfo({ world, map, x, y, editable }: { world: World; map: GameMap; x: number; y: number; editable: boolean }) {
  const i = y * map.width + x;
  const t = world.terrains.find((t) => t.id === map.cells[i]);
  const fog = ['没去过', '看得见', '记忆（灰）'][map.fog[i]] ?? '?';
  const room = map.rooms.find((r) => r.id === map.roomCells[i]);
  return (
    <Section title={`格子 ${cellName(x, y)}`}>
      <div className="kv">地形：{t ? `${t.name}（视野衰减 ${t.visionCoef}${t.blocksMove ? '，不可通行' : ''}）` : '空'}</div>
      <div className="kv">检定区域：{map.d100[i] ? 'D100' : 'D20'}　迷雾：{fog}</div>
      {room && (
        <div className="card">
          <div className="card-title"><i className="dot" style={{ background: room.color }} />{room.name}{room.tags.map((t) => <span key={t} className="badge">{t}</span>)}</div>
          {room.note && <div className="note-text">{room.note}</div>}
          <button className="small" onClick={() => setUI({ tool: 'room', roomId: room.id })}>编辑这个房间</button>
        </div>
      )}
      <div className="btns">
        <button className="small" onClick={() => update((d) => { const m = findMap(d, map.id); if (m) m.spawn = { x, y }; })}>
          {map.spawn?.x === x && map.spawn?.y === y ? '⚑ 已是试玩出生点' : '设为试玩出生点'}
        </button>
        {editable && hasObjectClipboard() && (
          <button className="small" onClick={() => {
            const r = pasteObjectsFromClipboard(map.id, x, y);
            if ('error' in r) toast(r.error);
          }}>粘贴剪贴板里的整组到这里（⌘V）</button>
        )}
      </div>
    </Section>
  );
}

function MapInspector({ world, map, editable }: { world: World; map: GameMap; editable: boolean }) {
  const ui = useUI();
  const [size, setSize] = useState({ w: map.width, h: map.height, id: map.id });
  if (size.id !== map.id) setSize({ w: map.width, h: map.height, id: map.id });
  const up = (fn: (m: Draft<GameMap>) => void, key?: string) =>
    update((d) => { const m = findMap(d, map.id); if (m) fn(m); }, { coalesce: key });
  const layers = [...new Set(world.maps.map((m) => m.layer))];
  const conns = world.connections.filter((c) => c.a.mapId === map.id || c.b.mapId === map.id);
  const mapName = (id: string) => { const m = findMap(world, id); return m ? `${m.layer}·${m.name}` : '?'; };
  return (
    <Section title="地图">
      {editable ? (
        <>
          <Row label="名字"><Txt value={map.name} onChange={(v) => up((m) => { m.name = v; }, 'mapname' + map.id)} /></Row>
          <Row label="层">
            <Txt value={map.layer} list="layers" onChange={(v) => up((m) => { m.layer = v; }, 'maplayer' + map.id)} />
            <datalist id="layers">{layers.map((l) => <option key={l} value={l} />)}</datalist>
          </Row>
          <Row label="楼层"><Num value={map.floor} onChange={(v) => up((m) => { m.floor = clampInt(v, -1000, 1000); })} /></Row>
          <Row label="尺寸">
            <span className="inline">
              <Num value={size.w} min={2} onChange={(v) => setSize({ ...size, w: v })} />×
              <Num value={size.h} min={2} onChange={(v) => setSize({ ...size, h: v })} />
              {(size.w !== map.width || size.h !== map.height) && <button onClick={() => resizeMap(map.id, size.w, size.h)}>应用</button>}
            </span>
          </Row>
          <ReshapeRow world={world} map={map} />
          <Row label="大格尺寸"><span className="inline">
            <Num value={map.cellCm ?? 75} step={25} min={15} max={1500} onChange={(v) => up((m) => {
              const n = Number.isFinite(v) ? Math.round(v) : 75;
              m.cellCm = (75 % n === 0 || n % 75 === 0) && n >= 15 && n <= 1500 ? n : 75;
            })} /> cm
          </span></Row>
          <div className="hint">默认 75cm。只影响尺度、贴墙精度和 1/3 小格的物理大小（现在 {(map.cellCm ?? 75) / 3}cm）；移动、射程等规则仍按格算。必须是 75 的整倍数或整因数。</div>
          <Row label="备注"><Area value={map.notes} onChange={(v) => up((m) => { m.notes = v; }, 'mapnotes' + map.id)} /></Row>
          {hasObjectClipboard() && (
            <div className="btns">
              <button className="small" title="把剪贴板里的一整组贴到地图中心；也可以先点目标格再按 ⌘V"
                onClick={() => {
                  const r = pasteObjectsFromClipboard(map.id, Math.floor(map.width / 2), Math.floor(map.height / 2));
                  if ('error' in r) toast(r.error);
                }}>粘贴剪贴板整组（⌘V）</button>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="card-title">{map.layer} · F{map.floor} · {map.name} <span className="muted">{map.width}×{map.height}</span></div>
          {map.notes && <div className="hint">{map.notes}</div>}
        </>
      )}
      {editable && !ui.trial && map.objects.some(o => !objectEnabled(map, o)) && <div className="sub">
        <div className="sub-title">停用物件</div>
        <div className="hint">选择后可编辑或恢复启用；父墙停用的门也列在这里。</div>
        {map.objects.filter(o => !objectEnabled(map, o)).map(o => <div key={o.id} className="list-row">
          <button onClick={() => setUI({ selection: { type: 'object', mapId: map.id, id: o.id }, tab: 'inspect' })}>
            {o.name}{o.enabled !== false ? '（父墙停用）' : ''}
          </button>
        </div>)}
      </div>}
      {map.variantOf && <div className="hint">复制自：{mapName(map.variantOf)}</div>}
      <div className="sub">
        <div className="sub-title">视野与试玩</div>
        <Row label="迷雾 / 赠图目标"><select value={ui.knowledgeTarget} onChange={e => setUI({ knowledgeTarget: e.target.value })}>
          <option value="">全队</option>
          {world.party.map(p => <option key={p.id} value={p.id}>{p.name}{world.visionMode === 'grouped' ? ' 所在视野组' : ''}</option>)}
        </select></Row>
        <Row label="视野">
          <select value={world.visionMode} onChange={(e) => setVisionMode(e.target.value as World['visionMode'])}>
            <option value="shared">全队共享</option>
            <option value="grouped">按组共享</option>
            <option value="individual">各自独立（A 看到的 B 看不到）</option>
          </select>
        </Row>
        <div className="kv">试玩出生点：{map.spawn ? <>{cellName(map.spawn.x, map.spawn.y)} <a className="link" onClick={() => update((d) => { const m = findMap(d, map.id); if (m) m.spawn = null; })}>改回自动</a></> : '自动（最北、最居中的门外）'}</div>
        <div className="btns">
          <button className="small" title="所有没去过的地方变成灰色记忆，只知道地形，不知道里面有什么" onClick={() => giveMapKnowledge(map.id, ui.knowledgeTarget ? [ui.knowledgeTarget] : undefined)}>玩家拿到了这张图的地图</button>
        </div>
      </div>
      <div className="btns">
        <button className={world.playerMapId === map.id ? 'on' : ''} onClick={() => update((d) => { d.playerMapId = map.id; })}>
          {world.playerMapId === map.id ? '👁 玩家正在看这张' : '推送给玩家'}
        </button>
        {editable && <>
          <button onClick={() => duplicateMap(map.id)}>复制</button>
          <button onClick={() => duplicateMap(map.id, '梦境')}>复制为梦境版</button>
          <button className="danger" onClick={() => confirm(`删除地图「${map.name}」？`) && deleteMap(map.id)}>删除</button>
        </>}
      </div>
      {conns.length > 0 && (
        <div className="sub">
          <div className="sub-title">连接点</div>
          {conns.map((c) => {
            const here = c.a.mapId === map.id ? c.a : c.b;
            const there = c.a.mapId === map.id ? c.b : c.a;
            return (
              <div key={c.id} className="list-row">
                <span>{CONN_LABEL[c.kind]}{c.label && `「${c.label}」`} {cellName(here.x, here.y)} → {mapName(there.mapId)}</span>
                <button onClick={() => jumpTo(there.mapId, there.x, there.y)}>跳过去</button>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

const rangeBadge = (s: Secret) => `${s.kind === 'auto' ? '自动浮现' : `${s.check || '检定'}骰`} · ≤${s.range}格`;

function distanceNote(s: Secret, near: Nearest | null) {
  if (!near) return <span className="badge">场上没有玩家角色</span>;
  const ok = near.los && near.d <= s.range;
  return (
    <span className={`badge ${ok ? 'ok' : 'warn'}`}>
      {near.name} {near.d} 格{near.los ? '' : '·隔着墙'}{ok ? ' · 在范围内' : ' · 太远'}
    </span>
  );
}

/** 取整并夹在范围里（输入框里打了小数、负数、特别大的数都兜住）。 */
const clampInt = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(Number.isFinite(v) ? v : lo)));

/** 多选物件的批量套图：一堆家具共用同一张顶图/立面时，别一件一件点。
 *  顶上「照这件复制」是把主选的整套外观（顶图 + 立面 + 铺法 + 不透明度 + 立面高）推给其余件。 */
export function BatchObjectsPanel({ world, mapId, ids, primaryId, ui }: {
  world: World; mapId: string; ids: string[]; primaryId: string; ui: UIState;
}) {
  const map = findMap(world, mapId);
  // 墙、门洞这些建筑件不参与套图（applyObjectLook 也会跳过它们），先剔掉免得数字虚高
  const picked = ids.map((id) => findObj(world, mapId, id))
    .filter((o): o is MapObject => !!o && !isArchitectureObject(o));
  const primary = picked.find((o) => o.id === primaryId);
  const edit = canEditMap(ui) && !ui.trial;
  const images = world.media.filter((m) => m.mime.startsWith('image/'));
  const withTexture = picked.filter((o) => map?.groups?.some((g) => g.objectId === o.id && g.texture)).length;
  const primaryTex = map?.groups?.find((g) => g.objectId === primaryId)?.texture;
  const [bulkHeight, setBulkHeight] = useState(primary?.height ?? 1);
  const [bulkColor, setBulkColor] = useState(primary?.color ?? '#c8a06a');
  const apply = (patch: Parameters<typeof applyObjectLook>[2]) => {
    const n = applyObjectLook(mapId, ids, patch).length;
    toast(n ? `套到 ${n} 件` : '这批里没有能贴外观的物件（建筑墙不算）');
  };
  return (
    <Section title={`整组编辑 · ${ids.length} 件`}>
      <div className="hint">空白处左键拖 = 框选；Shift / ⌘ 点物件或墙门可以加进这一组，再点一次取消。
        按住组里任一件普通物件拖动 = 整组移动（一步撤销）。当前主选：{primary?.name ?? '建筑件'}。
        可套图/对齐 {picked.length} 件；已贴图 {withTexture} 件。
        {ids.length > picked.length && `（另有 ${ids.length - picked.length} 件是墙/门洞，不参与套图和对齐）`}</div>
      {edit && (
        <div className="btns">
          <button className="small" onClick={() => copyObjectsToClipboard(mapId, ids)}>复制整组（⌘C）</button>
          <button className="danger small" onClick={() => deleteMapObjects(mapId, ids)}>删除整组</button>
        </div>
      )}
      {!edit && <div className="hint">只有编辑模式能批量套图。</div>}
      {edit && <>
        <div className="hint">对齐按真实 1/3 格脚印算外框；需要时会保留/写回 anchor。整组移动要按住组里任一件普通物件拖。</div>
        <div className="align-grid">
          <button className="small" onClick={() => { const n = alignObjects(mapId, ids, 'left'); if (n) toast(`左对齐 ${n} 件`); }}>左对齐</button>
          <button className="small" onClick={() => { const n = alignObjects(mapId, ids, 'right'); if (n) toast(`右对齐 ${n} 件`); }}>右对齐</button>
          <button className="small" onClick={() => { const n = alignObjects(mapId, ids, 'top'); if (n) toast(`顶对齐 ${n} 件`); }}>顶对齐</button>
          <button className="small" onClick={() => { const n = alignObjects(mapId, ids, 'bottom'); if (n) toast(`底对齐 ${n} 件`); }}>底对齐</button>
          <button className="small" onClick={() => { const n = alignObjects(mapId, ids, 'hcenter'); if (n) toast(`水平居中 ${n} 件`); }}>水平居中</button>
          <button className="small" onClick={() => { const n = alignObjects(mapId, ids, 'vcenter'); if (n) toast(`垂直居中 ${n} 件`); }}>垂直居中</button>
          <button className="small" disabled={picked.length < 3} title={picked.length < 3 ? '至少三件普通物件才能等距' : ''} onClick={() => { const n = alignObjects(mapId, ids, 'hdistribute'); if (n) toast(`水平等距 ${n} 件`); }}>水平等距</button>
          <button className="small" disabled={picked.length < 3} title={picked.length < 3 ? '至少三件普通物件才能等距' : ''} onClick={() => { const n = alignObjects(mapId, ids, 'vdistribute'); if (n) toast(`垂直等距 ${n} 件`); }}>垂直等距</button>
        </div>
        <div className="btns">
          <button className="small" onClick={() => transformObjects(mapId, ids, 1, false)}>整组转 90°</button>
          <button className="small" onClick={() => transformObjects(mapId, ids, 2, false)}>整组转 180°</button>
          <button className="small" onClick={() => transformObjects(mapId, ids, 3, false)}>整组转 270°</button>
          <button className="small" onClick={() => transformObjects(mapId, ids, 0, true)}>整组镜像</button>
        </div>
        <div className="hint">旋转/镜像以整组外框左上角为基准，墙和门会一起带；转完压墙或超出地图会整批不动。</div>
        <Row label="统一高度 (m)"><span className="inline"><Num value={bulkHeight} step={0.1} min={0} onChange={setBulkHeight} />
          <button className="small" onClick={() => { const n = setObjectsHeight(mapId, ids, bulkHeight); toast(n ? `统一高度 ${n} 件` : '没有可改高度的普通物件'); }}>应用</button></span></Row>
        <Row label="统一颜色"><span className="inline"><input type="color" value={bulkColor} onChange={(e) => setBulkColor(e.target.value)} />
          <button className="small" onClick={() => { const n = setObjectsColor(mapId, ids, bulkColor); toast(n ? `统一颜色 ${n} 件` : '没有可改颜色的物件'); }}>应用</button></span></Row>
        <Row label="套顶图"><select value="" onChange={(e) => { const id = e.target.value; if (id) apply({ topMediaId: id }); }}>
          <option value="">选一张图套到全部…</option>
          <MediaOptions images={images} slot="top" />
        </select></Row>
        <Row label="套立面"><select value="" onChange={(e) => { const id = e.target.value; if (id) apply({ frontMediaId: id }); }}>
          <option value="">选一张立面图套到全部…</option>
          <MediaOptions images={images} slot="front" />
        </select></Row>
        <SlotWarn images={images} mediaId={primaryTex?.mediaId} slot="top" />
        <SlotWarn images={images} mediaId={primaryTex?.frontMediaId} slot="front" />
        <Row label="铺法"><select value={primaryTex?.fit ?? 'fill'} onChange={(e) => apply({ fit: e.target.value as TextureFit })}>
          <option value="fill">铺满物件</option>
          <option value="contain">完整放进物件</option>
        </select></Row>
        <Row label="素材方向"><span className="inline">
          <select value={primaryTex?.rotate ?? 0} onChange={(e) => apply({ rotate: Number(e.target.value) as TextureRotation })}>
            {TEXTURE_ROTATIONS.map((r) => <option key={r} value={r}>{r}°</option>)}
          </select>
          <label className="check"><input type="checkbox" checked={!!primaryTex?.flipX}
            onChange={(e) => apply({ flipX: e.target.checked })} /> 镜像</label>
        </span></Row>
        <Row label="立面高 (格)"><Num value={primary?.artHeight ?? 0} step={0.1} min={0} onChange={(v) => apply({ artHeight: Number.isFinite(v) && v > 0 ? Math.min(6, v) : null })} /></Row>
        <div className="inline">
          <button className="small" onClick={() => {
            const n = copyObjectLook(mapId, primaryId, ids).length;
            toast(n ? `把「${primary?.name ?? primaryId}」的外观复制到 ${n} 件` : '主选这件没有外观可复制');
          }}>照「{primary?.name ?? '主选'}」复制外观</button>
          <button className="danger small" onClick={() => apply({ topMediaId: null })}>全部摘掉贴图</button>
        </div>
        <button className="small" onClick={() => setUI({ selection: { type: 'object', mapId, id: primaryId } })}>只留这一件</button>
        {!images.length && <div className="hint">媒体库里还没有图片，先去「媒体库」上传。</div>}
      </>}
    </Section>
  );
}

export function ObjectInspector({ world, mapId, o, ui }: { world: World; mapId: string; o: MapObject; ui: UIState }) {
  const edit = canEditMap(ui);
  const up = (fn: (x: Draft<MapObject>) => void, key?: string) =>
    update((d) => { const x = findObj(d, mapId, o.id); if (x) fn(x); }, { coalesce: key && key + o.id });
  const [privTo, setPrivTo] = useState('');
  const [texBusy, setTexBusy] = useState(false);
  const architecture = isArchitectureObject(o);
  const isZone = o.kind === 'zone';
  const map = findMap(world, mapId)!;
  const textureGroup = map.groups?.find((g) => g.objectId === o.id);
  const objectTexture = textureGroup?.texture;
  const images = world.media.filter((m) => m.mime.startsWith('image/'));
  const canTexture = edit && !ui.trial && !architecture && o.kind === 'object';
  const enabled = objectEnabled(map, o);
  const run = ui.mode === 'run' && enabled;
  const puzzle = slidingPuzzleForObject(map, o.id);
  const mapW = map.width, mapH = map.height;
  const near = run ? nearestPc(world, map, o) : null;
  const upSecret = (id: string, fn: (s: Draft<Secret>) => void, key?: string) =>
    up((x) => { fn(x.secrets.find((y) => y.id === id)!); }, key && key + id);

  const uploadTexture = async (file: File | null) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) return toast('物件贴图要图片文件');
    setTexBusy(true);
    const ctx = worldContext();
    const id = uid();
    let stored: { key: string; created: boolean } | null = null;
    try {
      stored = await storeBlobStatus(file);
      const error = objectTextureUploadError(ctx, worldContext(), getUI(), mapId, o.id, !!o && !!findObj(getWorld(), mapId, o.id));
      if (error) {
        toast(error);
        await offerDeleteOrphanBlob(file.name, stored);
        return;
      }
      const gid = setObjectTexture(mapId, o.id, id, undefined, { id, name: file.name, mime: file.type, size: file.size, key: stored.key });
      if (!gid) {
        toast('这张图不能挂到这个物件上');
        await offerDeleteOrphanBlob(file.name, stored);
      }
    } catch {
      if (stored) await offerDeleteOrphanBlob(file.name, stored);
      toast(`上传失败：${file.name}`);
    } finally {
      setTexBusy(false);
    }
  };

  return (
    <>
      <Section title={isZone ? '触发区' : '物件'} extra={edit && (
        <span className="inline">
          {!isZone && !architecture && (
            <button className="small" title="把尺寸、外观和常用属性存成「成型的物件」，以后从左边拖出来"
              onClick={() => { if (savePrefabFromObject(mapId, o.id)) toast('已存进物件库'); }}>存进物件库</button>
          )}
          {!architecture && <button className="small" title="复制这件；切到目标地图点一格后 ⌘V 粘贴" onClick={() => copyObjectsToClipboard(mapId, [o.id])}>复制</button>}
          <button className="danger small" onClick={() => deleteMapObject(mapId, o.id)}>删除</button>
        </span>
      )}>
        {edit && !ui.trial && <Check label="启用物件" value={o.enabled !== false} onChange={(v) => {
          const error = setObjectEnabled(mapId, o.id, v);
          if (error) toast(error);
        }} />}
        {!enabled && <div className="hint">已停用，不参与地图和带团互动。
          {o.opening && map.objects.find(w => w.id === o.opening!.wallId)?.enabled === false && <>
            父墙已停用，需先恢复父墙。
            <button className="small" onClick={() => setUI({ selection: { type: 'object', mapId, id: o.opening!.wallId } })}>选择父墙</button>
          </>}
        </div>}
        {edit ? (
          <>
            <Row label="名字"><Txt value={o.name} onChange={(v) => up((x) => { x.name = v; }, 'name')} /></Row>
            {!isZone && <Row label="图标"><Txt value={o.icon} placeholder="可填 emoji" onChange={(v) => up((x) => { x.icon = v; }, 'icon')} /></Row>}
            <Row label="颜色"><input type="color" value={o.color} onChange={(e) => up((x) => { x.color = e.target.value; }, 'color')} /></Row>
            {!architecture && <><Row label="位置"><CellInput x={o.x} y={o.y} onChange={(p) => {
              if (puzzle) { const error = moveSlidingObject(mapId, o.id, p.x, p.y); if (error) toast(error); }
              else { const m = findMap(world, mapId)!; if (o.kind === 'object' && furnitureSweepBlocked(m, o, p.x, p.y)) toast('建筑墙或关闭的门挡住了路径'); else up((x) => { x.x = clampInt(p.x, 0, mapW - o.w); x.y = clampInt(p.y, 0, mapH - o.h); }); }
            }} /></Row>
            <Row label="大小">
              {puzzle ? <span>{o.w}×{o.h}（滑块不旋转）</span> : <span className="inline">
                <Num value={o.w} min={1} max={MAX_SIDE} onChange={(v) => up((x) => { x.w = clampInt(v, 1, MAX_SIDE); })} />×
                <Num value={o.h} min={1} max={MAX_SIDE} onChange={(v) => up((x) => { x.h = clampInt(v, 1, MAX_SIDE); })} />
              </span>}
            </Row>
            {!architecture && !puzzle && <Row label="位置吸附（1/3 格）"><span className="inline">
              <select value={o.anchor?.x ?? 0} onChange={e => up(x => { const v = +e.target.value; if (v || (x.anchor?.y ?? 0)) x.anchor = { x: v, y: x.anchor?.y ?? 0 }; else delete x.anchor; })}>
                {[0, 1, 2].map(v => <option key={v} value={v} disabled={v > 0 && o.x + o.w >= mapW}>{v > 0 && o.x + o.w >= mapW ? `${v}（贴边）` : v}</option>)}
              </select> /
              <select value={o.anchor?.y ?? 0} onChange={e => up(x => { const v = +e.target.value; if (v || (x.anchor?.x ?? 0)) x.anchor = { x: x.anchor?.x ?? 0, y: v }; else delete x.anchor; })}>
                {[0, 1, 2].map(v => <option key={v} value={v} disabled={v > 0 && o.y + o.h >= mapH}>{v > 0 && o.y + o.h >= mapH ? `${v}（贴边）` : v}</option>)}
              </select>
            </span></Row>}
            </>}
            {o.geometry && <><div className="kv">墙中心线 ({o.geometry.a.x},{o.geometry.a.y}) → ({o.geometry.b.x},{o.geometry.b.y}) · 单位250mm</div><Row label="材质"><select value={o.geometry.material} onChange={e => up(x => { x.geometry!.material = e.target.value as 'wall' | 'glass'; })}><option value="wall">实墙</option><option value="glass">玻璃</option></select></Row><Row label="厚度 mm"><Num value={o.geometry.thickness} min={1} max={750} onChange={v => up(x => { x.geometry!.thickness = Math.max(1, Math.min(750, v)); })} /></Row></>}
            {o.opening && <div className="kv">门洞 · 墙 {o.opening.wallId} · 偏移 {o.opening.offset * .25}m · 净宽 {o.opening.width * .25}m</div>}
            {!isZone && <Row label="高度 (m)"><Num value={o.height} step={0.1} min={0} onChange={(v) => up((x) => { x.height = Number.isFinite(v) ? Math.min(1000, Math.max(0, v)) : 0; })} /></Row>}
            {!isZone && <Row label="立面高 (格)"><Num value={o.artHeight ?? 0} step={0.1} min={0} onChange={(v) => up((x) => { if (Number.isFinite(v) && v > 0) x.artHeight = Math.min(6, v); else delete x.artHeight; })} /></Row>}
            {!isZone && <Check label="对玩家隐藏" value={o.hidden} onChange={(v) => up((x) => { x.hidden = v; })} />}
            {!isZone && !architecture && <Check label="可推动（推书架／推车）" value={!!o.pushable} onChange={(v) => up((x) => { if (v) x.pushable = true; else delete x.pushable; })} />}
            {!isZone && o.pushable && !puzzle && <Check label="沉重：要两个人一起推" value={!!o.heavy} onChange={(v) => up((x) => { if (v) x.heavy = true; else delete x.heavy; })} />}
            {!isZone && o.pushable && !puzzle && <div className="hint">试玩时朝着它走过去，整件东西会向同方向挪一格；后面有墙、家具或人时推不动。勾了"沉重"就还要另一个棋子贴着它，才推得动。带团时仍可直接拖动。</div>}
            <Row label="主持人备注"><Area value={o.notes} onChange={(v) => up((x) => { x.notes = v; }, 'notes')} /></Row>
          </>
        ) : (
          <>
            <div className="card-title">{o.icon} {o.name} <span className="muted">{rangeName(o)}</span> {!isZone && <span className="muted">{o.height}m</span>}{o.hidden && <span className="badge">对玩家隐藏</span>}</div>
            {o.notes && <div className="hint">备注：{o.notes}</div>}
          </>
        )}
      </Section>

      {canTexture && <Section title="外观（物件贴图）">
        <div className="hint">贴图替换物件外观：图片盖住原来的彩色方块，透明区直接露地形。整件东西铺一张图，大小和位置仍按物件脚印走。</div>
        <Row label="贴图"><select value={objectTexture?.mediaId ?? ''} onChange={(e) => {
          const id = e.target.value;
          if (!id) { clearObjectTexture(mapId, o.id); return; }
          if (!setObjectTexture(mapId, o.id, id)) toast('这张图不能挂到这个物件上');
        }}>
          <option value="">不贴图（用颜色）</option>
          <MediaOptions images={images} slot="top" />
        </select></Row>
        <SlotWarn images={images} mediaId={objectTexture?.mediaId} slot="top" />
        <label className="upload" title="上传一张图片作为物件外观">
          {texBusy ? '上传中…' : '上传图片'}
          <input type="file" accept="image/*" disabled={texBusy} onChange={(e) => { uploadTexture(e.target.files?.[0] ?? null); e.target.value = ''; }} />
        </label>
        {textureGroup && <>
          {objectTexture && <>
            <TexturePreview mediaId={objectTexture.mediaId} />
            <Row label="铺法"><select value={objectTexture.fit ?? 'fill'} onChange={(e) => setCellGroupFit(mapId, textureGroup.id, e.target.value as TextureFit)}>
              <option value="fill">铺满物件</option>
              <option value="contain">完整放进物件</option>
            </select></Row>
            <Row label="素材方向"><span className="inline">
              <select value={objectTexture.rotate ?? 0} onChange={(e) => setCellGroupOrientation(mapId, textureGroup.id, { rotate: Number(e.target.value) as TextureRotation })}>
                {TEXTURE_ROTATIONS.map((r) => <option key={r} value={r}>{r}°</option>)}
              </select>
              <label className="check"><input type="checkbox" checked={!!objectTexture.flipX}
                onChange={(e) => setCellGroupOrientation(mapId, textureGroup.id, { flipX: e.target.checked })} /> 镜像</label>
            </span></Row>
            <div className="hint">顶图和立面图共用这个方向；只改图片，不动物件脚印。</div>
            <Row label="不透明度"><Num value={objectTexture.opacity ?? 1} step={0.1} min={0} max={1} onChange={(v) => setCellGroupOpacity(mapId, textureGroup.id, v)} /></Row>
            <Row label="立面图"><select value={objectTexture.frontMediaId ?? ''} onChange={(e) => {
              const error = setObjectFrontTexture(mapId, o.id, e.target.value || null);
              if (error) toast(error);
            }}>
              <option value="">没有（保持平面）</option>
              <MediaOptions images={images} slot="front" />
            </select></Row>
            <SlotWarn images={images} mediaId={objectTexture?.frontMediaId} slot="front" />
            <div className="hint">有立面图，假俯视才把这一件画成立体：顶面用上面的俯视图，正面用它。没有就还是平铺——俯视图硬拉成正面只会糊。</div>
          </>}
          <button className="danger small" onClick={() => clearObjectTexture(mapId, o.id)}>清除贴图</button>
        </>}
        {!images.length && <div className="hint">媒体库里还没有图片；先上传一张，或去「媒体库」加图。</div>}
      </Section>}

      {!isZone && !architecture && <IdentityControls world={world} mapId={mapId} o={o} enabled={enabled} />}

      {!isZone && !o.geometry && <ObjectInteractionPanel world={world} mapId={mapId} o={o} edit={ui.mode === 'edit' && !ui.trial} defaultActorId={ui.trial ? ui.trial.players[ui.trial.current]?.pcId : undefined} />}

      <Section title="多媒体" extra={edit && world.media.length > 0 && (
        <button className="small" onClick={() => up((x) => {
          x.media.push({ id: uid(), mediaId: world.media[0].id, label: '', trigger: isZone ? 'enter' : 'manual', broadcast: true, once: false });
        })}>＋</button>
      )}>
        {o.media.length === 0 && <div className="hint">没有。{edit && world.media.length === 0 && '先去「媒体库」上传，再回来挂上。'}</div>}
        {o.media.map((a) => {
          const set = (fn: (y: Draft<MapObject['media'][number]>) => void, key?: string) =>
            up((x) => { fn(x.media.find((y) => y.id === a.id)!); }, key);
          const meta = world.media.find((m) => m.id === a.mediaId);
          return (
            <div key={a.id} className="card">
              {edit ? (
                <>
                  <div className="inline">
                    <select value={a.mediaId} onChange={(e) => set((y) => { y.mediaId = e.target.value; })}>
                      {world.media.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                    </select>
                    <button className="danger small" onClick={() => up((x) => { x.media = x.media.filter((y) => y.id !== a.id); })}>×</button>
                  </div>
                  <Row label="标签"><Txt value={a.label} placeholder={meta?.name} onChange={(v) => set((y) => { y.label = v; }, 'ml' + a.id)} /></Row>
                  <Row label="触发">
                    <select value={a.trigger} onChange={(e) => set((y) => { y.trigger = e.target.value as 'manual' | 'enter'; })}>
                      <option value="manual">主持人手动</option>
                      <option value="enter">棋子走进来自动播</option>
                    </select>
                  </Row>
                  <div className="inline">
                    <Check label="同步给玩家" value={a.broadcast} onChange={(v) => set((y) => { y.broadcast = v; })} />
                    <Check label="只触发一次" value={a.once} onChange={(v) => set((y) => { y.once = v; y.fired = false; })} />
                  </div>
                </>
              ) : (
                <div className="list-row">
                  <span>{a.label || meta?.name || '（丢失的文件）'}{a.trigger === 'enter' && ' · 自动'}{a.fired && ' · 已触发'}</span>
                </div>
              )}
              {run && <button className="small" onClick={() => fireAttach(mapId, o.id, a)}>▶ 播放</button>}
            </div>
          );
        })}
      </Section>

      {!isZone && (
        <Section title="状态">
          <div className="chips">
            {o.states.map((s, i) => (
              <button key={i} className={i === o.state ? 'chip on' : 'chip'} disabled={!enabled || !run && !edit}
                onClick={() => { setObjectState(mapId, o.id, i); }}>{s || '（空）'}</button>
            ))}
          </div>
          {edit && !o.opening && o.states.length > 1 && (
            <>
              <Check label="按状态挡路（不勾＝按高度算）" value={o.blocksWhen !== undefined}
                onChange={(v) => up((x) => { if (v) x.blocksWhen = [x.state]; else delete x.blocksWhen; })} />
              {o.blocksWhen && (
                <div className="chips">
                  {o.states.map((s, i) => (
                    <label key={i} className="check">
                      <input type="checkbox" checked={o.blocksWhen!.includes(i)}
                        onChange={(e) => up((x) => {
                          const set = new Set(x.blocksWhen ?? []);
                          if (e.target.checked) set.add(i); else set.delete(i);
                          x.blocksWhen = [...set].sort((a, b) => a - b);
                        })} /> {s || '（空）'}
                    </label>
                  ))}
                </div>
              )}
              {o.blocksWhen && <div className="hint">勾上的状态挡路、挡视线；没勾的状态可以从这里穿过。隔断、门这类可开合的物件用这个。</div>}
            </>
          )}
          {edit && o.opening && <><div className="hint">勾选打开门洞的状态；其余状态关闭。所有切换共用人物与家具防夹规则。</div><div className="chips">{o.states.map((s, i) => <label key={i} className="check"><input type="checkbox" checked={o.opening!.openStates.includes(i)} onChange={e => up(x => { const set = new Set(x.opening!.openStates); if (e.target.checked) set.add(i); else if (set.size > 1) set.delete(i); else { toast('门至少要留一个「打开」状态'); return; } x.opening!.openStates = [...set]; x.blocksWhen = x.states.map((_, i) => i).filter(i => !set.has(i)); })} />{s}</label>)}</div></>}
          {edit && o.opening && (
            <>
              <div className="hint">锁具：门锁和开合是两位。锁着就开不了；巧力撬锁只有解锁【开锁副手】的角色能做（智慧＋敏捷），暴力开锁谁都能试（力量＋敏捷）。卡死＝锁着但配不出钥匙，只能强行打开。</div>
              <div className="chips">
                {([['', '无锁'], ['physical', '物理锁'], ['electronic', '电子锁（玩家输密码）']] as const).map(([k, label]) => (
                  <button key={k} className={`chip ${(o.lock?.kind ?? '') === k ? 'on' : ''}`}
                    onClick={() => up(x => { if (!k) delete x.lock; else x.lock = { kind: k, locked: true, keyable: true }; })}>{label}</button>
                ))}
              </div>
              {o.lock && <div className="chips">
                <Check label="锁着" value={o.lock.locked}
                  onChange={(v) => up(x => { x.lock!.locked = v; if (!v) x.lock!.keyable = true; })} />
                <Check label="还能配钥匙（巧力撬锁）" value={o.lock.keyable}
                  onChange={(v) => up(x => { x.lock!.keyable = v; })} />
              </div>}
              {o.lock?.kind === 'electronic' && <label className="field">密码（作者设；只给主持人看）
                <input value={o.lock.code ?? ''} placeholder="留空＝主持人临场裁定" autoComplete="off"
                  onChange={(e) => up(x => { const v = e.target.value; if (v) x.lock!.code = v; else delete x.lock!.code; })} />
              </label>}
            </>
          )}
          {edit && <Area rows={2} placeholder="一行一个状态" value={o.states.join('\n')}
            onChange={(v) => setObjectStates(mapId, o.id, v.split('\n'))} />}
          {run && <div className="hint">带团时切换状态会写进记录。</div>}
        </Section>
      )}

      <Section title="看清（隐藏信息）" extra={edit && (
        <button className="small" onClick={() => up((x) => {
          x.secrets.push({ id: uid(), label: '新线索', check: '观察', kind: 'roll', range: 1, tiers: { crit: '', success: '', fail: '', fumble: '' } });
        })}>＋</button>
      )}>
        {o.secrets.length === 0 && <div className="hint">没有。{edit && '点 ＋ 添加。'}</div>}
        {run && o.secrets.some((s) => s.kind === 'roll') && (
          <Row label="私密给">
            <select value={privTo} onChange={(e) => setPrivTo(e.target.value)}>
              <option value="">（选择角色）</option>
              {world.party.map((p, i) => <option key={p.id} value={p.id}>{p.name}{world.party.some(other => other.id !== p.id && other.name === p.name) ? `（队伍第 ${i + 1} 位）` : ''}</option>)}
            </select>
          </Row>
        )}
        {o.secrets.map((s) => (
          <div key={s.id} className="card">
            {edit ? (
              <>
                <div className="inline">
                  <Txt value={s.label} onChange={(v) => upSecret(s.id, (y) => { y.label = v; }, 'sl')} />
                  <button className="danger small" onClick={() => up((x) => { x.secrets = x.secrets.filter((y) => y.id !== s.id); })}>×</button>
                </div>
                <div className="secret-meta">
                  <select value={s.kind} onChange={(e) => upSecret(s.id, (y) => { y.kind = e.target.value as Secret['kind']; })}>
                    <option value="auto">自动浮现</option>
                    <option value="roll">要过骰</option>
                  </select>
                  {s.kind === 'roll' ? <Txt value={s.check} placeholder="检定" onChange={(v) => upSecret(s.id, (y) => { y.check = v; }, 'sc')} /> : <span />}
                  <span className="muted">≤</span>
                  <Num value={s.range} min={0} onChange={(v) => upSecret(s.id, (y) => { y.range = clampInt(v, 0, MAX_SIDE * 2); })} />
                  <span className="muted">格</span>
                </div>
                {s.kind === 'auto' ? (
                  <Row label="看到什么"><Area rows={2} value={s.tiers.success} onChange={(v) => upSecret(s.id, (y) => { y.tiers.success = v; }, 'st')} /></Row>
                ) : TIERS.map((t) => (
                  <Row key={t} label={TIER_LABEL[t]}>
                    <Area rows={2} value={s.tiers[t]} onChange={(v) => upSecret(s.id, (y) => { y.tiers[t] = v; }, 'st' + t)} />
                  </Row>
                ))}
              </>
            ) : (
              <>
                <div className="card-title">{s.label} <span className="badge">{rangeBadge(s)}</span></div>
                {(s.kind === 'auto' ? (['success'] as const) : TIERS).map((t) => (
                  <div key={t} className="tier">
                    <div className="tier-text">{s.kind === 'roll' && <b>{TIER_LABEL[t]} </b>}{s.tiers[t] || <span className="muted">（没写）</span>}</div>
                    {run && !edit && <RevealButtons mapId={mapId} o={o} s={s} t={t} privTo={privTo} />}
                  </div>
                ))}
              </>
            )}
            {run && (
              <div className="reveal-bar">
                {distanceNote(s, near)}
                {s.revealed && <span className="badge ok">已揭示：{s.kind === 'auto' ? '浮现' : TIER_LABEL[s.revealed.tier]}·{s.revealed.scope === 'party' ? '全队' : `私密 ${s.revealed.to ?? ''}`}</span>}
                {edit && (s.kind === 'auto' ? <RevealButtons mapId={mapId} o={o} s={s} t="success" privTo={privTo} />
                  : TIERS.map((t) => <button key={t} className="small" onClick={() => revealSecret(mapId, o.id, s.id, t, 'party')}>{TIER_LABEL[t]}</button>))}
                {s.revealed && <button className="small" onClick={() => hideSecret(mapId, o.id, s.id)}>撤回</button>}
              </div>
            )}
          </div>
        ))}
        {run && o.secrets.some((s) => s.kind === 'auto') && <div className="hint">自动浮现：玩家角色走到范围内、中间没墙，就自动揭示给全队。</div>}
      </Section>
    </>
  );
}

function IdentityControls({ world, mapId, o, enabled }: { world: World; mapId: string; o: MapObject; enabled: boolean }) {
  const [recipient, setRecipient] = useState('');
  const known = identityKnowledge(o);
  return <Section title="物件辨识">
    <div className="hint">玩家先看到轮廓；主持人确认观察成功或见证者揭幕后，显示名称、图标和状态。</div>
    <Row label="告知谁"><select value={recipient} onChange={e => setRecipient(e.target.value)}>
      <option value="">全队</option>{world.party.map(p => <option key={p.id} value={p.id}>{p.name}（私密）</option>)}
    </select></Row>
    <div className="btns">{(['观察成功', '见证者揭幕'] as const).map(method => <button key={method} disabled={!enabled} onClick={() => revealObjectIdentity(mapId, o.id, method, recipient || undefined)}>{method}</button>)}</div>
    <div className="hint">{known.party ? '全队已辨识' : known.recipients?.length ? `已辨识：${world.party.filter(p => known.recipients!.includes(p.id)).map(p => p.name).join('、')}` : '尚未辨识'}</div>
    {(known.party || !!known.recipients?.length) && <button className="small" onClick={() => hideObjectIdentity(mapId, o.id)}>撤回辨识及相关检定</button>}
  </Section>;
}

function RevealButtons({ mapId, o, s, t, privTo }: { mapId: string; o: MapObject; s: Secret; t: (typeof TIERS)[number]; privTo: string }) {
  return (
    <div className="tier-btns">
      <button className="small" onClick={() => revealSecret(mapId, o.id, s.id, t, 'party')}>全队</button>
      <button className="small" onClick={() => revealSecret(mapId, o.id, s.id, t, 'private', privTo)}>私密</button>
    </div>
  );
}

export function TokenInspector({ world, mapId, t }: { world: World; mapId: string; t: Token }) {
  const up = (fn: (x: Draft<Token>) => void, key?: string) =>
    update((d) => { const x = findMap(d, mapId)?.tokens.find((y) => y.id === t.id); if (x) fn(x); }, { coalesce: key && key + t.id });
  return (
    <Section title="棋子" extra={
      <button className="danger small" onClick={() => {
        update((d) => { const m = findMap(d, mapId)!; m.tokens = m.tokens.filter((x) => x.id !== t.id); });
        setUI({ selection: null });
      }}>删除</button>
    }>
      <Row label="名字"><Txt value={t.name} onChange={(v) => up((x) => { x.name = v; }, 'tn')} /></Row>
      <Row label="颜色"><input type="color" value={t.color} onChange={(e) => up((x) => { x.color = e.target.value; }, 'tc')} /></Row>
      <Row label="角色">
        <select value={t.pcId ?? ''} onChange={(e) => up((x) => { x.pcId = e.target.value || null; })}>
          <option value="">（非玩家）</option>
          {world.party.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </Row>
      <div className="kv">位置 {cellName(t.x, t.y)}{t.subcell ? ` · 子格(${t.subcell.x}, ${t.subcell.y})` : ''}</div>
      {!t.pcId && <>
        <div className="inline">
          <span className="muted">HP</span>
          <Num value={npcHpPool(t).hp} min={0} max={npcHpPool(t).max}
            onChange={(v) => up((x) => { const max = npcHpPool(x).max; x.hp = Math.max(0, Math.min(Math.round(v), max)); x.hpMax ??= max; })} />
          <span className="muted">/</span>
          <NpcHpMaxInput key={`${mapId}:${t.id}`} value={npcHpPool(t).max}
            onChange={(v) => up((x) => {
              x.hpMax = v;
              x.hp = clampHpToMax(x.hp, v);
            })} />
        </div>
        <div className="inline">
          <span className="muted">ME</span>
          <Num value={t.me ?? 0} min={0} onChange={(v) => up((x) => { x.me = Math.max(0, v); })} />
          <span className="muted">/</span>
          <Num value={t.meMax ?? 0} min={0} onChange={(v) => up((x) => { x.meMax = Math.max(0, v); })} />
        </div>
        <div className="hint">NPC 默认 HP 上限 10；不填上限就是 10，填了才按填的值硬夹。</div>
      </>}
      <div className="inline">
        <Check label="物理弱点已知" value={!!t.weakness?.physical}
          onChange={(v) => up((x) => { x.weakness = { ...(x.weakness ?? {}), physical: v || undefined }; })} />
        <Check label="有心理弱点" value={!!t.weakness?.psychological}
          onChange={(v) => up((x) => {
            x.weakness = { ...(x.weakness ?? {}), psychological: v || undefined };
            if (v) x.weaknessKnownBy ??= {};
            else delete x.weaknessKnownBy;
          })} />
      </div>
      {t.weakness?.psychological && (
        <div>
          <div className="hint">谁知道（演到「被这个人知道」才勾；不自动共享，玩家端只下发各自知道的那份）</div>
          <div className="inline">
            {world.party.map((p) => (
              <Check key={p.id} label={p.name} value={!!t.weaknessKnownBy?.[p.id]?.psychological}
                onChange={(v) => up((x) => {
                  x.weaknessKnownBy = { ...(x.weaknessKnownBy ?? {}) };
                  if (v) x.weaknessKnownBy[p.id] = { psychological: true };
                  else delete x.weaknessKnownBy[p.id];
                }, `wk${p.id}`)} />
            ))}
          </div>
          {!world.party.length && <div className="hint">队里还没有角色。</div>}
        </div>
      )}
      {t.pcId && <div className="hint">地图上的三圈是"看清"范围：1 格触手可及 / 5 格一步之遥 / 15 格屋子那头（1 格 = {CELL_METERS} 米，只画看得见的格子）。</div>}
    </Section>
  );
}

function ConnInspector({ world, c, editable }: { world: World; c: Connection; editable: boolean }) {
  const up = (fn: (x: Draft<Connection>) => void, key?: string) =>
    update((d) => { const x = d.connections.find((y) => y.id === c.id); if (x) fn(x); }, { coalesce: key });
  const end = (label: string, p: Connection['a']) => {
    const m = findMap(world, p.mapId);
    return (
      <div className="list-row">
        <span>{label}：{m ? `${m.layer}·${m.name}` : '?'} {cellName(p.x, p.y)}</span>
        <button className="small" onClick={() => jumpTo(p.mapId, p.x, p.y)}>跳过去</button>
      </div>
    );
  };
  return (
    <Section title="连接点" extra={editable && (
      <button className="danger small" onClick={() => {
        update((d) => { d.connections = d.connections.filter((x) => x.id !== c.id); });
        setUI({ selection: null });
      }}>删除</button>
    )}>
      {editable ? (
        <>
          <Row label="类型">
            <select value={c.kind} onChange={(e) => up((x) => { x.kind = e.target.value as Connection['kind']; })}>
              {Object.entries(CONN_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </Row>
          <Row label="名字"><Txt value={c.label} onChange={(v) => up((x) => { x.label = v; }, 'cl' + c.id)} /></Row>
          <Check label="对玩家隐藏" value={c.hidden} onChange={(v) => up((x) => { x.hidden = v; })} />
        </>
      ) : (
        <div className="card-title">{CONN_LABEL[c.kind]}{c.label && `「${c.label}」`}{c.hidden && <span className="badge">对玩家隐藏</span>}</div>
      )}
      {end('一端', c.a)}
      {end('另一端', c.b)}
      <div className="hint">双击地图上的连接点也能跳过去。</div>
    </Section>
  );
}

/** 左上角格子，用 Excel 式坐标输入（例如 B8）。 */
function CellInput({ x, y, onChange }: { x: number; y: number; onChange: (p: { x: number; y: number }) => void }) {
  const [text, setText] = useState<string | null>(null);
  const commit = () => {
    if (text === null) return;
    const p = parseCell(text);
    if (p) onChange(p);
    setText(null);
  };
  return (
    <input value={text ?? cellName(x, y)} placeholder="例如 B8" onChange={(e) => setText(e.target.value)}
      onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setText(null); }} />
  );
}

/** NPC 上限输入：清空后失焦回默认 10；小数按 helper 的四舍五入口径走（0.4→1）。 */
function NpcHpMaxInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const cancelledRef = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  // 输入框所在的棋子检查器被切走/卸载时，先把没失焦的文本提交掉，别把用户刚敲的
  // 上限悄悄丢掉；已经 blur/Enter 提交过的话 text 是 null，这里不会重复提交。
  // Escape 会同步置 cancelledRef：App 的全局 Escape 可能在同一拍清掉选择、卸载检查器，
  // React 还来不及把 text=null 刷进 ref —— 不能让取消键反而把输入提交掉。
  useEffect(() => () => {
    if (!cancelledRef.current && textRef.current !== null) {
      onChangeRef.current(parseNpcHpMaxInput(textRef.current));
    }
  }, []);
  const commit = () => {
    if (text === null) return;
    onChange(parseNpcHpMaxInput(text));
    setText(null);
  };
  return (
    <input type="number" min={0} step={1} aria-label="NPC HP 上限" value={text ?? String(value)}
      onChange={(e) => { cancelledRef.current = false; setText(e.target.value); }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') { cancelledRef.current = true; setText(null); }
      }} />
  );
}

/** 四周扩展（所有楼层一起，保持对齐），以及把空白格铺成某种地形。 */
function ReshapeRow({ world, map }: { world: World; map: GameMap }) {
  const [n, setN] = useState(1);
  const [all, setAll] = useState(true);
  const [terrain, setTerrain] = useState(world.terrains.find((t) => !t.blocksMove)?.id ?? 'floor');
  const empty = blankCellCount(map);
  return (
    <>
      <Row label="四周扩展">
        <span className="inline">
          <Num value={n} onChange={setN} />
          <span className="muted">格</span>
          <button onClick={() => reshapeMaps(all ? world.maps.map((m) => m.id) : [map.id], n, n, n, n)}>{n >= 0 ? '扩展' : '收缩'}</button>
        </span>
      </Row>
      <Check label="所有楼层一起（保持上下对齐）" value={all} onChange={setAll} />
      {empty > 0 && (
        <Row label="空白格">
          <span className="inline">
            <select value={terrain} onChange={(e) => setTerrain(e.target.value)}>
              {world.terrains.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <button onClick={() => fillEmptyCells(map.id, terrain)}>铺满 {empty} 格</button>
          </span>
        </Row>
      )}
    </>
  );
}
