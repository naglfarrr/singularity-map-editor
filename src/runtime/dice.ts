// 主持端权威的掷骰/属性检定。玩家只发请求，骰点在这里生成并写入 world。
import type { DiceEffect, DiceRecord, DiceRequest, DiceScale, PC } from '../core/types';
import { update, getRealWorld } from '../core/store';
import { uid } from '../core/util';
import { ATTRS, type Attr } from '../rules/interaction';
import { resolveAttributeCheck, rollCheckDice, rollDice } from '../rules/dice';

const DICE_SIDES = [4, 6, 8, 10, 12, 20, 100] as const;
const RECORD_CAP = 100;

const isAttr = (v: string | undefined): v is Attr => !!v && (ATTRS as readonly string[]).includes(v);
const isScale = (v: unknown): v is DiceScale => v === 20 || v === 100;
const isEffect = (v: unknown): v is DiceEffect => v === 'normal' || v === 'advantage' || v === 'disadvantage';

function actorOf(actorPcId: string | null | undefined): PC | undefined {
  const w = getRealWorld();
  return actorPcId ? w.party.find((pc) => pc.id === actorPcId) : undefined;
}

function append(record: DiceRecord): void {
  // 骰点记录是日志，不该占撤销步。
  update((d) => {
    d.diceRecords ??= [];
    d.diceRecords.unshift(record);
    if (d.diceRecords.length > RECORD_CAP) d.diceRecords.length = RECORD_CAP;
  }, { history: false });
}

/**
 * 结算并落账，不做广播。
 *
 * `forcedActorPcId` 用于玩家请求：主持端不信任请求里的角色 id，强制改成绑定角色。
 * 返回 null 表示请求非法（例如玩家想检定别人的角色），调用方静默丢弃即可。
 */
export function hostDice(
  request: DiceRequest,
  by: 'gm' | 'player',
  forcedActorPcId?: string | null,
): DiceRecord | null {
  if (request.kind !== 'dice' && request.kind !== 'check') return null;
  const w = getRealWorld();
  const wantedId = forcedActorPcId ?? request.actorPcId ?? undefined;
  const actor = wantedId ? actorOf(wantedId) : undefined;
  if (forcedActorPcId && request.actorPcId && request.actorPcId !== forcedActorPcId) return null;
  if (forcedActorPcId && !actor) return null;

  const scale = isScale(request.scale) ? request.scale : (isScale(w.diceScale) ? w.diceScale : 20);
  const effect = isEffect(request.effect) ? request.effect : 'normal';
  const actorName = actor?.name ?? '自由骰';

  if (request.kind === 'check') {
    const attr = request.attribute;
    if (!isAttr(attr)) return null;
    const raw = Math.max(0, Math.min(100, Math.floor(actor?.attributes?.[attr] ?? 0)));
    const result = resolveAttributeCheck(raw, scale, effect, rollCheckDice(scale, effect));
    const record: DiceRecord = {
      id: uid(),
      at: Date.now(),
      session: w.session,
      by,
      kind: 'check',
      actorPcId: actor?.id ?? null,
      actorName,
      sides: scale,
      values: result.rolls,
      used: result.used,
      total: result.total,
      scale,
      effect,
      attribute: attr,
      raw,
      threshold: result.threshold,
      segment: result.segment,
      label: result.label,
    };
    append(record);
    return record;
  }

  const count = Number.isFinite(request.count) ? Math.floor(request.count!) : 1;
  const sides = DICE_SIDES.includes(request.sides as typeof DICE_SIDES[number]) ? request.sides! : 20;
  const modifier = Number.isFinite(request.modifier) ? Math.floor(request.modifier!) : 0;
  if (count < 1 || count > 100 || Math.abs(modifier) > 1_000_000) return null;
  const values = rollDice(sides, count);
  const record: DiceRecord = {
    id: uid(),
    at: Date.now(),
    session: w.session,
    by,
    kind: 'dice',
    actorPcId: actor?.id ?? null,
    actorName,
    sides,
    values,
    used: values.reduce((sum, v) => sum + v, 0),
    modifier,
    total: values.reduce((sum, v) => sum + v, 0) + modifier,
    label: '自由骰',
  };
  append(record);
  return record;
}
