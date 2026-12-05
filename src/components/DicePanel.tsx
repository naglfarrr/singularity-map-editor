// 掷骰与属性检定面板：只负责收集请求和显示结果。
// 真正的骰点由主持端生成；玩家端调用方把请求发给主持人，GM 端调用方直接结算。
import { useState } from 'react';
import type { DiceEffect, DiceRecord, DiceRequest, DiceScale, PublicSquadCard } from '../core/types';
import { ATTRS, attrValue, type Scale } from '../rules/interaction';

const DICE_SIDES = [4, 6, 8, 10, 12, 20, 100] as const;

export interface DiceActor {
  id: string;
  name: string;
  attributes?: Record<string, number>;
}

function actorsOf(cards: PublicSquadCard[]): DiceActor[] {
  return cards.map((c) => ({ id: c.id, name: c.name, attributes: c.attributes }));
}

function numberValue(v: number, fallback: number): number {
  return Number.isFinite(v) ? Math.floor(v) : fallback;
}

function recordText(record: DiceRecord): string {
  if (record.kind === 'check') {
    const value = record.total - record.used;
    return `${record.actorName} · ${record.attribute ?? '属性'} D${record.scale} `
      + `${record.values.join(' / ')} → ${record.used} + ${value} = ${record.total}（${record.label}）`;
  }
  return `${record.actorName} · ${record.values.length}d${record.sides} `
    + `${record.values.join(' + ')}${record.modifier ? ` ${record.modifier > 0 ? '+' : ''}${record.modifier}` : ''} = ${record.total}`;
}

export function DicePanel({ mode, cards, selectedActorId, onActorChange, scale, onScaleChange, records, busy, onRequest }: {
  mode: 'gm' | 'player';
  cards: PublicSquadCard[];
  selectedActorId?: string | null;
  onActorChange?: (id: string) => void;
  scale: DiceScale;
  onScaleChange?: (scale: DiceScale) => void;
  records: DiceRecord[];
  busy?: boolean;
  onRequest: (request: DiceRequest) => void;
}) {
  const actors = actorsOf(cards);
  const actor = actors.find((a) => a.id === selectedActorId) ?? actors[0];
  const [sides, setSides] = useState<typeof DICE_SIDES[number]>(20);
  const [count, setCount] = useState(1);
  const [modifier, setModifier] = useState(0);
  const [effect, setEffect] = useState<DiceEffect>('normal');
  const [scaleOverride, setScaleOverride] = useState<DiceScale | null>(null);
  const effectiveScale = scaleOverride ?? scale;

  return (
    <div className={`dice-panel ${mode}`}>
      <div className="dice-panel-head">
        <div>
          <b>掷骰与检定</b>
          <span className="muted"> {mode === 'gm' ? '主持端结算 · 公开' : '由主持人结算后广播'}</span>
        </div>
        <div className="dice-scale">
          <span className="muted">房间尺</span>
          {mode === 'gm' && onScaleChange
            ? <select value={scale} onChange={(e) => onScaleChange(Number(e.target.value) as DiceScale)}>
                <option value={20}>D20</option><option value={100}>D100</option>
              </select>
            : <span className="badge">D{scale}</span>}
        </div>
      </div>

      {mode === 'gm' && actors.length > 1 && (
        <label className="dice-field">
          检定角色
          <select value={actor?.id ?? ''} disabled={busy} onChange={(e) => onActorChange?.(e.target.value)}>
            {actors.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
      )}
      {mode === 'player' && actor && <div className="dice-target muted">检定角色：{actor.name}</div>}

      <div className="dice-columns">
        <section className="dice-free">
          <h4>自由投掷（公开）</h4>
          <div className="die-types">
            {DICE_SIDES.map((v) => (
              <button key={v} className={v === sides ? 'chosen' : ''} disabled={busy} onClick={() => setSides(v)}>d{v}</button>
            ))}
          </div>
          <div className="dice-fields">
            <label className="dice-field">数量<input type="number" min={1} max={100} value={count} disabled={busy}
              onChange={(e) => setCount(numberValue(e.target.valueAsNumber, 1))} /></label>
            <label className="dice-field">修正<input type="number" min={-1000000} max={1000000} value={modifier} disabled={busy}
              onChange={(e) => setModifier(numberValue(e.target.valueAsNumber, 0))} /></label>
          </div>
          <button className="small primary" disabled={busy || count < 1 || count > 100 || Math.abs(modifier) > 1000000}
            onClick={() => onRequest({ kind: 'dice', actorPcId: actor?.id ?? null, count, sides, modifier })}>
            掷自由骰
          </button>
        </section>

        <section className="dice-check">
          <h4>属性检定</h4>
          <div className="dice-effect" role="group" aria-label="检定模式">
            {(['normal', 'advantage', 'disadvantage'] as const).map((v) => (
              <button key={v} className={effect === v ? 'on' : ''} disabled={busy} onClick={() => setEffect(v)}>
                {v === 'normal' ? '普通' : v === 'advantage' ? '优势' : '劣势'}
              </button>
            ))}
          </div>
          <div className="dice-effect" role="group" aria-label="检定尺">
            {([null, 20, 100] as const).map((v) => (
              <button key={v ?? 'room'} className={scaleOverride === v ? 'on' : ''} disabled={busy} onClick={() => setScaleOverride(v)}>
                {v === null ? `跟随房间（D${scale}）` : `D${v}`}
              </button>
            ))}
          </div>
          <div className="attr-buttons">
            {ATTRS.map((attr) => {
              const raw = actor?.attributes?.[attr] ?? 0;
              const has = !!actor?.attributes;
              return (
                <button key={attr} disabled={busy || !actor || !has} onClick={() => onRequest({
                  kind: 'check', actorPcId: actor?.id ?? null, attribute: attr, effect, scale: effectiveScale,
                })}>
                  <span>{attr}</span>
                  <strong>{actor && has ? attrValue(raw, (effectiveScale === 20 ? 'd20' : 'd100') as Scale) : '—'}</strong>
                </button>
              );
            })}
          </div>
          <p className="dice-help">D{effectiveScale} · 骰点 + {effectiveScale === 20 ? '⌊原始属性 / 5⌋' : '原始属性'} ≥ {effectiveScale} 成功；自然极值优先。</p>
        </section>
      </div>

      <div className="dice-records">
        <div className="dice-records-head"><b>最近骰点</b><span className="muted">{records.length}</span></div>
        {records.length === 0
          ? <div className="muted">还没有骰点。</div>
          : records.slice(0, 8).map((r) => (
            <div key={r.id} className={`dice-record ${r.kind}`}>
              <span className="dice-record-text">{recordText(r)}</span>
              <span className={`dice-record-label ${r.segment ?? ''}`}>{r.label}</span>
            </div>
          ))}
      </div>
    </div>
  );
}
