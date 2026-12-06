import { clearPendingFocus, deleteVisionGroup, jumpTo, setVisionGroup, setVisionMode } from '../runtime/actions';
import { openPlayerWindow } from '../runtime/sync';
import { useEffect, useState } from 'react';
import { getUI, setUI, update, useUI, useWorld } from '../core/store';
import { PATHWAY_SUGGESTIONS } from '../core/defaults';
import { SKILL_LIBRARY, currentPathwayOf } from '../rules/skills';
import { ATTRS, hpOf } from '../rules/combat';
import { CS, uid } from '../core/util';
import { tokenPosition } from '../scene/architecture';
import { Num, Row, Section, Txt } from './fields';
import { SkillTreeEditor } from './SkillTreeEditor';
import { PcLedger, SessionBar } from './Ledger';
import { SingularityImport } from './SingularityImport';
import type { PC, Token, World } from '../core/types';

const COLORS = ['#e07a5f', '#81b29a', '#f2cc8f', '#3d85c6', '#b07cc6', '#e0a458'];

const VISION_LABEL = {
  shared: '全队共享',
  individual: '各自独立',
  grouped: '按组共享',
} as const;

function pct(value: number, max: number): number {
  return max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
}

/** 把画布视图对准棋子；不走 jumpTo 的 cell 对中，原子格棋子也能落在正中。 */
function centerOnToken(world: World, mapId: string, token: Token) {
  const map = world.maps.find((m) => m.id === mapId);
  const wrap = document.querySelector<HTMLElement>('.canvas-wrap');
  const current = getUI();
  const pos = tokenPosition(token);
  const storedZoom = current.views[mapId]?.zoom;
  const zoom = storedZoom && storedZoom > 0
    ? storedZoom
    : (wrap && map ? Math.min(wrap.clientWidth / (map.width * CS), wrap.clientHeight / (map.height * CS)) * 0.9 : 1);

  // 清掉别处留下的跳转目标，免得画布切图时又按旧目标对一次。
  clearPendingFocus();

  if (!map || !wrap || wrap.clientWidth <= 0 || wrap.clientHeight <= 0 || !Number.isFinite(zoom) || zoom <= 0) {
    jumpTo(mapId, token.x, token.y);
    setUI({ selection: { type: 'token', mapId, id: token.id } });
    return;
  }

  setUI({
    mapId,
    selection: { type: 'token', mapId, id: token.id },
    views: {
      ...current.views,
      [mapId]: {
        zoom,
        panX: wrap.clientWidth / 2 - pos.x * CS * zoom,
        panY: wrap.clientHeight / 2 - pos.y * CS * zoom,
      },
    },
  });
}

function TagInput({ tags, onChange }: { tags: string[]; onChange: (t: string[]) => void }) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const t = draft.trim();
    if (t && !tags.includes(t)) onChange([...tags, t]);
    setDraft('');
  };
  return (
    <div>
      <div className="chips">
        {tags.map((t) => (
          <span key={t} className="chip on">{t} <a onClick={() => onChange(tags.filter((x) => x !== t))}>×</a></span>
        ))}
      </div>
      <input value={draft} list="pathway-sugg" placeholder="加途径/职业标签，回车" onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} onBlur={add} />
      <datalist id="pathway-sugg">{PATHWAY_SUGGESTIONS.map((p) => <option key={p} value={p} />)}</datalist>
    </div>
  );
}

/** 一个队员：标题栏常驻 HP/ME 摘要（可直接改），点标题展开低频编辑区。 */
function PcCard({ pc, open, onToggle, onRemove }: {
  pc: PC;
  open: boolean;
  onToggle: () => void;
  onRemove: () => void;
}) {
  const w = useWorld();
  const ui = useUI();
  const hp = hpOf(pc);
  const me = pc.me ?? 0;
  const meMax = pc.meMax ?? 10;
  const credits = pc.credits ?? 0;
  const tags = [...new Set(pc.tags)];

  // 优先找当前地图上的棋子；没有再看别的图。0 个就进入放置模式。
  const tokenHit = (() => {
    const here = w.maps.find((m) => m.id === ui.mapId)?.tokens.find((t) => t.pcId === pc.id);
    if (here) return { mapId: ui.mapId, token: here };
    for (const m of w.maps) {
      const t = m.tokens.find((x) => x.pcId === pc.id);
      if (t) return { mapId: m.id, token: t };
    }
    return null;
  })();
  const tokenMap = tokenHit ? w.maps.find((m) => m.id === tokenHit.mapId) : null;

  const setPc = (fn: (x: PC) => void, coalesce?: string) => update((d) => {
    const x = d.party.find((q) => q.id === pc.id);
    if (x) fn(x);
  }, coalesce ? { coalesce } : {});

  const setHp = (v: number) => setPc((x) => { x.hp = Math.max(0, Number.isFinite(v) ? v : 0); }, 'hp' + pc.id);
  const setHpMax = (v: number) => setPc((x) => { x.hpMax = Math.max(0, Number.isFinite(v) ? v : 0); }, 'hp' + pc.id);
  const setMe = (v: number) => setPc((x) => { x.me = Math.max(0, Number.isFinite(v) ? v : 0); }, 'me' + pc.id);
  const setMeMax = (v: number) => setPc((x) => { x.meMax = Math.max(0, Number.isFinite(v) ? v : 0); }, 'me' + pc.id);

  return (
    <div className={`card pc-card ${open ? 'open' : ''} ${pc.dead ? 'dead' : ''}`} style={{ borderLeft: `3px solid ${pc.color}` }}>
      <div className="pc-head">
        <div className="pc-head-top">
          <button
            type="button"
            className="pc-head-toggle"
            id={`pc-head-${pc.id}`}
            aria-expanded={open}
            aria-controls={`pc-body-${pc.id}`}
            onClick={onToggle}
          >
            <span className="pc-head-main">
              {pc.avatar
                ? <img className="pc-head-avatar" src={pc.avatar} alt="" />
                : <span className="pc-head-avatar pc-head-avatar-empty">{pc.name.slice(0, 1) || '?'}</span>}
              <span className="pc-head-name" title={pc.name || undefined}>{pc.name || '未命名角色'}</span>
              {tags.length > 0 && (
                <span className="pc-tags" title={pc.tags.join('、')}>
                  {tags.map((t) => <span key={t} className="pc-tag">{t}</span>)}
                </span>
              )}
              {pc.dead && <span className="badge warn">死亡</span>}
              {credits < 0 && <span className="badge warn" title="信用点余额">欠 {Math.abs(credits)}</span>}
              {pc.me == null && <span className="badge warn" title="还没填 ME，技能暂时不能发动">ME 未填</span>}
            </span>
            <span className="pc-chevron" aria-hidden>{open ? '▴' : '▾'}</span>
          </button>
          <button
            type="button"
            className={`pc-token-btn ${tokenHit ? 'has-token' : ''}`}
            title={tokenHit
              ? `居中到 ${pc.name || '该角色'} 的棋子${tokenMap ? `（${tokenMap.layer}·${tokenMap.name}）` : ''}`
              : `在地图上放置 ${pc.name || '该角色'} 的棋子`}
            aria-label={tokenHit
              ? `居中到 ${pc.name || '该角色'} 的棋子`
              : `在地图上放置 ${pc.name || '该角色'} 的棋子`}
            onClick={() => {
              if (tokenHit) centerOnToken(w, tokenHit.mapId, tokenHit.token);
              else setUI({ tool: 'token', tokenPcId: pc.id });
            }}
          >♟</button>
        </div>

        <div className="pc-vitals">
          <div className="pc-vital">
            <span className="pc-vital-label">HP</span>
            <span className="pc-bar" aria-hidden><span className="pc-bar-fill hp" style={{ width: `${pct(hp.hp, hp.max)}%` }} /></span>
            <span className="pc-vital-inputs">
              <Num ariaLabel={`${pc.name || '角色'} HP 当前`} value={hp.hp} min={0} onChange={setHp} />
              <span className="muted">/</span>
              <Num ariaLabel={`${pc.name || '角色'} HP 上限`} value={hp.max} min={0} onChange={setHpMax} />
            </span>
            {hp.max === 0 && <span className="badge" title="六维未填，HP 上限按 0 算；可直接填上限，或展开后填六维">未填</span>}
          </div>
          <div className="pc-vital">
            <span className="pc-vital-label">ME</span>
            <span className="pc-bar" aria-hidden><span className="pc-bar-fill me" style={{ width: `${pct(me, meMax)}%` }} /></span>
            <span className="pc-vital-inputs">
              <Num ariaLabel={`${pc.name || '角色'} ME 当前`} value={me} min={0} onChange={setMe} />
              <span className="muted">/</span>
              <Num ariaLabel={`${pc.name || '角色'} ME 上限`} value={meMax} min={0} onChange={setMeMax} />
            </span>
          </div>
        </div>
      </div>

      {open && (
        <div className="pc-body" id={`pc-body-${pc.id}`}>
          <div className="inline">
            <input type="color" value={pc.color} onChange={(e) => setPc((x) => { x.color = e.target.value; }, 'pc' + pc.id)} />
            <Txt value={pc.name} onChange={(v) => setPc((x) => { x.name = v; }, 'pn' + pc.id)} />
          </div>
          <Row label="视野归属">
            <select
              value={pc.visionGroupId === null ? 'individual' : pc.visionGroupId ?? ''}
              onChange={(e) => setVisionGroup(pc.id, e.target.value === 'individual' ? null : e.target.value || undefined)}
            >
              <option value="">公共队伍组</option>
              <option value="individual">独立</option>
              {(w.visionGroups ?? []).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </Row>
          <Row label="途径"><TagInput tags={pc.tags} onChange={(t) => setPc((x) => { x.tags = t; })} /></Row>
          <Row label="当前途径">
            <select
              value={pc.pathway ?? ''}
              onChange={(e) => setPc((x) => {
                if (e.target.value) x.pathway = e.target.value; else delete x.pathway;
              }, 'pw' + pc.id)}
            >
              <option value="">按已解锁技能自动（{currentPathwayOf(pc) ?? '未设定'}）</option>
              {[...new Set([
                ...SKILL_LIBRARY.map((s) => s.pathway),
                ...(pc.skillCards ?? []).map((s) => s.pathway),
                ...(pc.pathway ? [pc.pathway] : []),
              ])].map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </Row>
          <Row label="头像">
            <span className="inline">
              {pc.avatar && <img className="pc-avatar" src={pc.avatar} alt="" />}
              <label className="upload small">上传<input type="file" accept="image/*" onChange={(e) => {
                const f = e.target.files?.[0]; e.target.value = '';
                if (!f) return;
                const img = new Image();
                img.onload = () => {
                  const c = document.createElement('canvas'); c.width = c.height = 96;
                  const ctx = c.getContext('2d')!; const s = Math.min(img.width, img.height);
                  ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, 96, 96);
                  setPc((x) => { x.avatar = c.toDataURL('image/png'); });
                };
                img.src = URL.createObjectURL(f);
              }} /></label>
              {pc.avatar && <button className="small" onClick={() => setPc((x) => { delete x.avatar; })}>清除</button>}
            </span>
          </Row>

          <div className="btns">
            <button className="small" onClick={() => openPlayerWindow(pc.id)}>打开 {pc.name || '该角色'} 的玩家窗口</button>
          </div>

          {pc.me == null && <div className="hint">还没填 ME：这个角色暂时不能发动技能。直接在上面的摘要栏填。</div>}

          <details className="pc-skills">
            <summary>六维与战斗状态 <span className="muted">{ATTRS.filter((a) => pc.attributes?.[a] != null).length}/6</span></summary>
            {ATTRS.map((a) => (
              <Row key={a} label={a}>
                <span className="inline">
                  <Num
                    value={pc.attributes?.[a] ?? 0}
                    min={0}
                    max={100}
                    onChange={(v) => setPc((x) => {
                      x.attributes ??= {};
                      // 属性是 0–100 的刻度，超出去区值就没有意义了。
                      x.attributes[a] = Math.min(100, Math.max(0, Number.isFinite(v) ? v : 0));
                    }, 'at' + pc.id + a)}
                  />
                  <span className="muted">区值 {Math.floor((pc.attributes?.[a] ?? 0) / 5)}</span>
                </span>
              </Row>
            ))}
            <Row label="携带锐器">
              <label className="check">
                <input
                  type="checkbox"
                  checked={!!pc.sharp}
                  onChange={(e) => setPc((x) => { if (e.target.checked) x.sharp = true; else delete x.sharp; })}
                /> 有刀 / 利器
              </label>
            </Row>
            <div className="hint">HP/ME 直接在上面的摘要栏改。HP 上限默认按「0.4 魅 + 0.3 力 + 0.2 敏 + 0.1 志」的区值算（规则书）；填了 HP 上限就按你填的。攻击扣血只改当前 HP。</div>
            <div className="hint">勾了「携带锐器」，战斗里攻击时才能勾「锐器」。钝器把人打倒是<b>昏厥</b>（战斗结束自动醒），锐器打倒是<b>濒死</b>（3 回合内要救治）。</div>
          </details>

          <PcLedger pc={pc} />

          <div className="hint">只能发动「当前途径」下的技能；换途径多付 1 ME。</div>
          <SkillTreeEditor pc={pc} />

          <div className="pc-danger">
            <button className="danger small" onClick={onRemove}>删除角色</button>
          </div>
        </div>
      )}
    </div>
  );
}

export function PartyPanel() {
  const w = useWorld();
  const [importOpen, setImportOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const active = (w.records ?? []).find((r) => r.status === 'scheduled');

  // 外部删掉/换工程时，别让 openId 指着一个已经不存在的人。
  useEffect(() => {
    if (openId && !w.party.some((p) => p.id === openId)) setOpenId(null);
  }, [w.party, openId]);

  // 展开后把标题拉回可见区，避免长内容把视口顶走。
  useEffect(() => {
    if (!openId) return;
    const el = document.getElementById(`pc-head-${openId}`);
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [openId]);

  const addPc = () => {
    const id = uid();
    update((d) => {
      d.party.push({ id, name: '新角色', tags: [], color: COLORS[d.party.length % COLORS.length] });
    });
    setOpenId(id);
  };

  const removePc = (id: string) => {
    update((d) => { d.party = d.party.filter((x) => x.id !== id); });
    setOpenId((prev) => (prev === id ? null : prev));
  };

  return (
    <Section title={`队伍（${w.party.length}）`} extra={<span className="inline">
      <button className="small" onClick={() => setUI({ squadOpen: true })}>小队面板</button>
      <button className="small" onClick={() => setImportOpen(true)}>主站导入</button>
      <button className="small" title="追加空白角色" onClick={addPc}>＋</button>
    </span>}>
      <details className="single-fold party-settings">
        <summary>
          本场与视野
          <span className="muted"> · {active ? `${active.title} · 进行中` : '未开始'} · {VISION_LABEL[w.visionMode]}</span>
        </summary>
        <SessionBar />
        <Row label="视野模式">
          <select value={w.visionMode} onChange={(e) => setVisionMode(e.target.value as typeof w.visionMode)}>
            <option value="shared">全队共享</option>
            <option value="individual">各自独立</option>
            <option value="grouped">按组共享</option>
          </select>
        </Row>
        <div className="hint">同组共享实时视野与已知地图；拆组保留已知内容。新角色默认公共组。各自独立时保留分组设置。</div>
        {(w.visionGroups ?? []).map((g) => (
          <div key={g.id} className="inline">
            <Txt value={g.name} onChange={(name) => update((d) => { d.visionGroups!.find((x) => x.id === g.id)!.name = name; }, { coalesce: 'vg' + g.id })} />
            <button className="small danger" title="删除后成员转为独立" onClick={() => deleteVisionGroup(g.id)}>×</button>
          </div>
        ))}
        <button className="small" onClick={() => update((d) => { (d.visionGroups ??= []).push({ id: uid(), name: '新视野组' }); })}>＋视野组</button>
      </details>

      {w.party.map((p) => (
        <PcCard
          key={p.id}
          pc={p}
          open={openId === p.id}
          onToggle={() => setOpenId((prev) => (prev === p.id ? null : p.id))}
          onRemove={() => removePc(p.id)}
        />
      ))}
      {w.party.length === 0 && <div className="hint">队伍里还没有角色。点右上角的 ＋ 追加一个。</div>}

      {importOpen && <SingularityImport onClose={() => setImportOpen(false)} />}
    </Section>
  );
}
