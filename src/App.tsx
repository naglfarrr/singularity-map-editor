import { isPlayerEntry } from './core/deployment';
import { useEffect, useRef, useState } from 'react';
import { JudgmentPanel } from './components/JudgmentPanel';
import { HostDicePanel } from './components/HostDicePanel';
import { HostSquadPanel } from './components/HostSquadPanel';
import { SessionAI } from './components/SessionAI';
import { SkillPanel } from './components/SkillPanel';
import { listenPlayerDecisions } from './rules/consent';
import { canEditMap, getRealWorld, getUI, getWorld, redo, selectedObjectIds, setUI, toast, undo, update, useUI, useWorld, type Mode, type Tab } from './core/store';
import { copyObjectsToClipboard, exportWorldJson, autoLoadFromLauncher, checkDiskTarget, deleteMapObjects, exportProject, findMap, hasBackup, hasObjectClipboard, importAnyFile, pasteObjectsFromClipboard, restoreBackup, saveToDisk, startFreshWorld } from './runtime/actions';
import { demoWorld, emptyWorld } from './core/defaults';
import { broadcastWorld, listenAsEditor, openPlayerWindow, send } from './runtime/sync';
import { saveFailedNow, storageOK } from './core/store';
import { MapCanvas } from './components/MapCanvas';
import { cellName } from './core/util';
import { Sidebar } from './components/Sidebar';
import { pickToolForKey, toolsFor } from './components/toolGroups';
import { Inspector } from './components/Inspector';
import { RecordPanel } from './components/RecordPanel';
import { FlowPanel } from './components/FlowPanel';
import { PartyPanel } from './components/PartyPanel';
import { NpcPanel } from './components/NpcPanel';
import { MediaDock, MediaPanel } from './components/MediaPanel';
import { PlayerView } from './components/PlayerView';
import { OnlinePanel } from './components/OnlinePanel';
import { Splitter, usePanel } from './components/Splitter';
import { useModalEscape } from './components/useModalEscape';
import { closeTopModal } from './core/modalStack';
import { endTrial, startTrial, switchTrialPlayer, toggleMarkMode, trialClick, trialEndTurn, trialMove } from './runtime/trial';
// 正式带团的自由移动引擎在这里注册；没有这行 onMove 会落到“移动功能还没加载”。
import './runtime/liveMove';
import { TrialHud } from './components/TrialHud';
import { TrialEventCard } from './components/TrialEventCard';
import { ArtStudio } from './components/ArtStudio';
import { RecapView } from './components/RecapView';

const MODES: { mode: Mode; label: string; tab: Tab }[] = [
  { mode: 'edit', label: '编辑', tab: 'inspect' },
  { mode: 'art', label: '美术', tab: 'inspect' },
  { mode: 'prep', label: '备团', tab: 'inspect' },
  { mode: 'run', label: '带团', tab: 'log' },
  { mode: 'recap', label: '复盘', tab: 'log' },
];
const TABS: Record<Mode, [Tab, string][]> = {
  edit: [['inspect', '检查器'], ['media', '媒体库']],
  prep: [['inspect', '检查器'], ['party', '队伍'], ['npc', 'NPC'], ['media', '媒体库']],
  run: [['inspect', '检查器'], ['log', '记录'], ['party', '队伍'], ['npc', 'NPC'], ['media', '媒体库']],
  art: [['inspect', '物件'], ['media', '媒体库']],
  recap: [['log', '记录']],
};

export default function App() {
  return isPlayerEntry() ? <PlayerView /> : <Editor />;
}

function deleteSelection() {
  const sel = getUI().selection;
  if (!sel) return;
  if (sel.type !== 'token' && !canEditMap(getUI())) return;
  if (sel.type === 'object') return deleteMapObjects(sel.mapId, selectedObjectIds(sel));
  update((d) => {
    if (sel.type === 'token') { const m = findMap(d, sel.mapId); if (m) m.tokens = m.tokens.filter((t) => t.id !== sel.id); }
    if (sel.type === 'conn') d.connections = d.connections.filter((c) => c.id !== sel.id);
  });
  setUI({ selection: null });
}

/** 入门页只在第一次打开时自动弹出；关掉以后就不烦人了。 */
const GUIDE_SEEN = 'ts-guide-seen-v0.2';

function Editor() {
  const world = useWorld();
  const ui = useUI();
  const [desk, setDesk] = useState<'dice' | 'roll' | 'ai' | 'skill' | null>(null);
  const [guide, setGuide] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const left = usePanel('left', 220);
  const right = usePanel('right', 360);
  const panels = useRef({ left, right });
  panels.current = { left, right };
  const map = findMap(world, ui.mapId) ?? world.maps[0];
  /** 关掉入门页。记住看过，下次不再自动弹（菜单里还能再打开）。 */
  const closeGuide = (seen: boolean) => {
    setGuide(false);
    if (seen) { try { localStorage.setItem(GUIDE_SEEN, '1'); } catch { /* ignore */ } }
  };
  useModalEscape(guide, () => closeGuide(true));
  useModalEscape(!!ui.privateNote, () => setUI({ privateNote: null }));

  useEffect(() => { if (map && map.id !== ui.mapId) setUI({ mapId: map.id }); }, [map, ui.mapId]);
  useEffect(() => { autoLoadFromLauncher(); checkDiskTarget(); }, []);
  // 自动保存失败：横幅一直挂着，直到下一次存成功。存在内存里的东西关页就没了，所以要说清楚怎么救。
  useEffect(() => {
    const fail = () => setSaveFailed(true);
    const ok = () => setSaveFailed(false);
    window.addEventListener('ts-save-failed', fail);
    window.addEventListener('ts-save-ok', ok);
    setSaveFailed(saveFailedNow());
    return () => { window.removeEventListener('ts-save-failed', fail); window.removeEventListener('ts-save-ok', ok); };
  }, []);
  // 第一次打开（这台浏览器没看过）就先给一页「5 步做一间房」。
  useEffect(() => { try { if (!localStorage.getItem(GUIDE_SEEN)) setGuide(true); } catch { /* 存不了就不弹 */ } }, []);
  useEffect(() => { broadcastWorld(world); }, [world]);
  // 切地图时，自动切到关联这张图的流程图
  useEffect(() => {
    const f = getWorld().flows.find((x) => x.mapId === ui.mapId);
    if (f) setUI({ flowId: f.id });
  }, [ui.mapId]);
  useEffect(() => {
    return listenAsEditor(() => send({ type: 'world', world: getWorld() }));
  }, []);
  // 玩家窗口点「同意/不同意」时回传到这里（技能发动状态机在等它）
  useEffect(() => listenPlayerDecisions(), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 弹窗优先：Esc 先关最上面那层，不继续退试玩/清选择。
      if (e.key === 'Escape' && closeTopModal()) { e.preventDefault(); return; }
      const typing = (e.target as HTMLElement).closest('input,textarea,select');
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        if (typing) return;
        e.preventDefault();
        e.shiftKey ? redo() : undo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y' && !typing) { e.preventDefault(); redo(); return; }
      if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); if (!getUI().trial) saveToDisk(); return; }
      // 复制/粘贴一整组物件：只在地图画布上用，输入框里的 ⌘C/⌘V 照常交给浏览器。
      if (mod && !typing && e.key.toLowerCase() === 'c') {
        const sel = getUI().selection;
        if (sel?.type === 'object') {
          e.preventDefault();
          copyObjectsToClipboard(sel.mapId, selectedObjectIds(sel));
        }
        return;
      }
      if (mod && !typing && e.key.toLowerCase() === 'v') {
        const ui = getUI();
        if (!canEditMap(ui)) { toast('当前状态不能改地图，先回编辑模式'); return; }
        const map = findMap(getWorld(), ui.mapId);
        if (!map) return;
        // 有目标格就贴那儿；没有目标格就贴当前地图中心，不让 ⌘V 变成一句“先去点一格”。
        const target = ui.selection?.type === 'cell' && ui.selection.mapId === ui.mapId
          ? ui.selection
          : ui.pick?.mapId === ui.mapId
            ? ui.pick
            : { mapId: map.id, x: Math.floor(map.width / 2), y: Math.floor(map.height / 2) };
        e.preventDefault();
        const r = pasteObjectsFromClipboard(ui.mapId, target.x, target.y);
        if ('error' in r) toast(r.error);
        return;
      }
      // Alt/Option + 字母是在打字（macOS 上 Option+U 出「¨」），别当成快捷键。
      if (typing || mod || e.altKey) return;
      // 按住不放的连发不算新的一次按键：不然后双工具的字母会来回切。
      if (e.repeat) return;
      if (getUI().trial) {
        const k = e.key.toLowerCase();
        const dir: Record<string, [number, number]> = { w: [0, -1], a: [-1, 0], s: [0, 1], d: [1, 0] };
        if (dir[k]) { e.preventDefault(); trialMove(...dir[k]); }
        else if (e.key === ' ') { e.preventDefault(); trialEndTurn(); }
        else if (e.key === 'Tab') { e.preventDefault(); switchTrialPlayer(); }
        else if (k === 'g') { e.preventDefault(); toggleMarkMode(); }
        else if (e.key === 'Escape') { if (getUI().trial?.markMode) toggleMarkMode(false); else endTrial(); }
        return;
      }
      if (e.key === '[') { const p = panels.current.left; p.setOpen(!p.open); return; }
      if (e.key === ']') { const p = panels.current.right; p.setOpen(!p.open); return; }
      if (e.key === 'Escape') setUI({ pendingConn: null, pendingPrefab: null, pendingGlobalPrefab: null, pendingCombo: null, selection: null, tool: 'select', heightRect: null });
      else if (e.key === 'Delete' || e.key === 'Backspace') deleteSelection();
      else {
        // 一个字母可能带两个工具：按一下用上次的，再按一下切到另一个。
        const picked = pickToolForKey(e.key.toLowerCase(), getUI().tool);
        if (!picked) return;
        if (!toolsFor(getUI()).includes(picked.tool)) return;
        setUI({ tool: picked.tool, pendingConn: null });
        if (picked.hint) toast(picked.hint);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!map) return null;
  const run = ui.mode === 'run';
  const playerMap = findMap(world, world.playerMapId ?? '');

  return (
    <div className={`app mode-${ui.mode}`}>
      <header className="topbar">
        <input className="world-name" value={world.name} onChange={(e) => update((d) => { d.name = e.target.value; }, { coalesce: 'wname' })} />
        <div className="seg">
          {MODES.map((m) => (
            <button key={m.mode} className={ui.mode === m.mode ? 'on' : ''}
              onClick={() => ui.mode !== m.mode && setUI({ mode: m.mode, tool: 'select', tab: m.tab, pendingConn: null, unlock: false })}>{m.label}</button>
          ))}
        </div>
        <button onClick={() => setDesk(desk === 'roll' ? null : 'roll')}>掷骰与检定</button>
        <button onClick={() => setDesk(desk === 'dice' ? null : 'dice')}>骰子判定（旧）</button>
        <button onClick={() => setDesk(desk === 'ai' ? null : 'ai')}>本场 AI</button>
        <button onClick={() => setUI({ squadOpen: !ui.squadOpen })}>小队面板</button>
        <button onClick={() => setDesk(desk === 'skill' ? null : 'skill')}>技能</button>
        {ui.trial && <button onClick={() => openPlayerWindow(ui.trial!.players[ui.trial!.current]?.pcId, true)}>打开试玩玩家端</button>}
        {run && <span className="session">第 {world.session} 场</span>}
        {(ui.mode === 'prep' || ui.mode === 'run') && (
          <button className={ui.unlock ? 'unlock on' : 'unlock'} title="兜底：临时允许修改上一级的内容"
            onClick={() => setUI({ unlock: !ui.unlock, tool: 'select' })}>
            {ui.unlock ? '🔓 已解锁编辑' : `🔒 ${ui.mode === 'prep' ? '地图' : '地图和预测'}只读`}
          </button>
        )}
        <span className="spacer" />
        <span className="muted">玩家看到：{playerMap ? `${playerMap.layer}·${playerMap.name}` : '（没推送）'}</span>
        {map.id !== world.playerMapId && <button onClick={() => update((d) => { d.playerMapId = map.id; })}>推送当前地图</button>}
        <button className={ui.trial ? 'trial-btn on' : 'trial-btn'} onClick={() => (ui.trial ? endTrial() : startTrial())}>{ui.trial ? '■ 结束试玩' : '▶ 试玩'}</button>
        <select aria-label="打开绑定角色的玩家窗口" value="" onChange={e => { if (e.target.value) openPlayerWindow(e.target.value); }}>
          <option value="">打开玩家窗口…</option>{getRealWorld().party.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <OnlinePanel />
        <button title="撤销 ⌘Z" onClick={undo}>↶</button>
        <button title="重做 ⇧⌘Z" onClick={redo}>↷</button>
        {hasObjectClipboard() && canEditMap(ui) && !ui.trial && (
          <button title="把剪贴板里的一整组贴到当前地图中心" onClick={() => {
            const m = findMap(getWorld(), ui.mapId);
            if (!m) return;
            const r = pasteObjectsFromClipboard(m.id, Math.floor(m.width / 2), Math.floor(m.height / 2));
            if ('error' in r) toast(r.error);
          }}>粘贴整组</button>
        )}
        <details className="menu">
          <summary>文件</summary>
          <div className="menu-body" onClick={(e) => (e.currentTarget.parentElement as HTMLDetailsElement).open = false}>
            {ui.diskTarget && <button onClick={saveToDisk} title={ui.diskTarget}>保存回文件（⌘S）</button>}
            <button onClick={exportProject}>导出成 zip（文字数据＋全部媒体）</button>
            <button onClick={exportWorldJson}>导出成 JSON（只文字数据，不含媒体）</button>
            <button onClick={() => confirm('导入会替换当前内容。当前内容请先用「导出成 zip」留一份。继续？') && fileRef.current?.click()}>导入 zip / JSON（工程或 Rabbithole 地图，会替换当前内容）…</button>
            <button onClick={() => startFreshWorld(emptyWorld(), '新建空白世界')}>新建空白世界</button>
            <button onClick={() => startFreshWorld(demoWorld(), '载入示例数据')}>载入示例</button>
            <button onClick={() => setGuide(true)}>入门：5 步做一间房</button>
            {hasBackup() && <button onClick={() => confirm('换回上一次导入前的内容？（现在的内容会存成备份，可以再换回来）') && restoreBackup()}>恢复导入前的内容</button>}
            <div className="menu-ver">奇点之后 · 地图编辑器 v{__APP_VERSION__}</div>
          </div>
        </details>
        <input ref={fileRef} type="file" accept=".zip,.json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) importAnyFile(f); e.target.value = ''; }} />
      </header>

      {saveFailed && <div className="storage-warn">⚠︎ 自动保存失败：这个浏览器存不下了。现在的内容只在内存里，关掉标签页就没了——立刻用「文件 → 导出成 zip」留一份。</div>}
      {!storageOK && <div className="storage-warn">这个浏览器不让本页保存数据（无痕模式或用某些浏览器直接打开本地文件时会这样）。关掉之前请用「文件 → 导出成 zip」保存。推荐用 Chrome 或 Edge 打开。</div>}
      {ui.mode === 'art' ? (
        <ArtStudio map={map} />
      ) : ui.mode === 'recap' ? (
        <RecapView />
      ) : (
      <div className="main">
        {left.open && <div className="side-wrap" style={{ width: left.width }}><Sidebar /></div>}
        <Splitter side="left" panel={left} max={480} />
        <div className="center">
          <div className="map-area">
            {(() => {
              const tr = ui.trial && ui.trial.mapId === map.id ? ui.trial : null;
              const cur = tr?.players[tr.current];
              return <MapCanvas world={world} map={map} mode={ui.mode} follow={cur?.tokenId} onCellClick={tr?.markMode ? trialClick : undefined} cursor={tr?.markMode ? 'crosshair' : undefined} />;
            })()}
            <TrialEventCard />
            <TrialHud />
            <div className="map-badge">{map.layer} · F{map.floor} · {map.name}　<span className="muted">{map.width}×{map.height}</span></div>
            <button className="fit-btn" title="把整张图缩放到可见范围" onClick={() => setUI((st) => { const v = { ...st.views }; delete v[map.id]; return { views: v }; })}>⤢ 适配</button>
            {ui.pendingConn && <div className="banner">正在连线：起点在「{findMap(world, ui.pendingConn.mapId)?.name}」{cellName(ui.pendingConn.x, ui.pendingConn.y)}，点终点（可以先切到别的地图），Esc 取消</div>}
            <div className="help">滚轮缩放 · 空白拖动框选 · 空格/右键拖动平移 · ⌘C/⌘V 复制粘贴 · 删除整组 · 双击连接点跳转</div>
            <MediaDock />
            {ui.squadOpen && (
              <div className="map-squad-float">
                <HostSquadPanel onClose={() => setUI({ squadOpen: false })} />
              </div>
            )}
          </div>
          {!ui.trial && ui.mode !== 'edit' && <FlowPanel />}
        </div>
        <Splitter side="right" panel={right} />
        {right.open && <aside className="right" style={{ width: right.width }}>
          <nav className="tabs">
            {TABS[ui.mode].filter(([k]) => !ui.trial || k === 'inspect').map(([k, l]) => (
              <button key={k} className={ui.tab === k ? 'on' : ''} onClick={() => setUI({ tab: k })}>{l}</button>
            ))}
          </nav>
          <div className="tab-body">
            {(ui.trial || ui.tab === 'inspect') && <Inspector />}
            {!ui.trial && ui.tab === 'log' && ui.mode === 'run' && <RecordPanel />}
            {!ui.trial && ui.tab === 'party' && ui.mode !== 'edit' && <PartyPanel />}
            {!ui.trial && ui.tab === 'npc' && ui.mode !== 'edit' && <NpcPanel />}
            {!ui.trial && ui.tab === 'media' && <MediaPanel />}
          </div>
        </aside>}
      </div>
      )}

      <aside className="session-desk" hidden={!desk}>
        <button className="desk-close" onClick={() => setDesk(null)}>关闭面板</button>
        <div hidden={desk !== 'roll'}><HostDicePanel /></div>
        <div hidden={desk !== 'dice'}><JudgmentPanel /></div>
        <div hidden={desk !== 'ai'}><SessionAI active={desk === 'ai'} /></div>
        <div hidden={desk !== 'skill'}><SkillPanel /></div>
      </aside>
        {guide && (
          <div className="modal-bg" onClick={() => closeGuide(true)}>
            <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 560, maxHeight: '82vh', overflow: 'auto' }}>
              <div className="modal-title">5 步做一间房</div>
              <ol className="modal-text" style={{ paddingLeft: 20, margin: '6px 0 10px' }}>
                <li><b>选一张图。</b>左上「地图」面板点「现实 · F1 书房」；F1 / F2 是楼层。</li>
                <li><b>铺地面。</b>左侧「地形 → 画笔」刷 floor。要贴图就「贴图 → 分组贴图」拉一个组，在检查器里上传地板图，「重复」填素材里画了几块砖（比如 4）。</li>
                <li><b>拉墙。</b>左侧「建筑 → 薄墙」，沿房间边界拖。墙是独立物件，能单独改材质、状态、说明。</li>
                <li><b>摆家具。</b>左侧「内容 → 物件」放下，检查器「外观」里选顶图；有立面图就再选一张立面图——假俯视里它就立起来、能挡住后面的东西。</li>
                <li><b>试玩。</b>顶栏「▶ 试玩」另开一个玩家窗口，看雾、遮挡和视野对不对。带团模式默认开假俯视。</li>
              </ol>
              <p className="hint">想先看「对的例子」：把包里的 <b>示例·美术房.tsmap.zip</b> 用「文件 → 导入」载进来——一间贴好地板、墙皮和两件带立面的家具的房间。素材怎么画、怎么命名，见 docs/高清素材规范-v0.2.md。</p>
              <div className="inline">
                <button className="small" onClick={() => { setUI({ mode: 'edit' }); closeGuide(true); }}>开始画</button>
                <button className="small" onClick={() => closeGuide(false)}>先随便看看</button>
              </div>
            </div>
          </div>
        )}
      {ui.privateNote && (
        <div className="modal-bg" onClick={() => setUI({ privateNote: null })}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">私密给 {ui.privateNote.to || '（没选人）'}</div>
            <div className="muted">{ui.privateNote.title}</div>
            <p className="modal-text">{ui.privateNote.text}</p>
            <div className="btns">
              <button onClick={() => navigator.clipboard.writeText(ui.privateNote!.text)}>复制文字</button>
              <button onClick={() => setUI({ privateNote: null })}>关闭</button>
            </div>
            <div className="hint">第一阶段还没联网，私密信息请复制后私聊发给这位玩家。</div>
          </div>
        </div>
      )}
      {ui.toast && <div className="toast">{ui.toast}</div>}
    </div>
  );
}
