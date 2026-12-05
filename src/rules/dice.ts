// 旧 web 房间的属性检定口径：骰点 + 区值 ≥ 尺；自然极值覆盖总数。
//
// 这里只做纯结算，不碰网络/React。主持端负责生成骰点，玩家端只显示结果。
import type { DiceEffect, DiceScale, DiceSegment } from '../core/types';
import { attrValue, type Scale } from './interaction';

export const SEGMENT_LABEL: Record<DiceSegment, string> = {
  'critical-failure': '大失败',
  failure: '失败',
  success: '成功',
  'critical-success': '大成功',
  unknown: '???',
};

export interface CheckResolution {
  raw: number;
  scale: DiceScale;
  effect: DiceEffect;
  rolls: number[];
  used: number;
  threshold: number;
  total: number;
  segment: DiceSegment;
  label: string;
}

export function checkThreshold(raw: number, scale: DiceScale): number {
  return scale - Math.floor(raw / (scale === 20 ? 5 : 1));
}

export function pickRoll(rolls: readonly number[], effect: DiceEffect): number {
  if (effect === 'advantage') return Math.max(...rolls);
  if (effect === 'disadvantage') return Math.min(...rolls);
  return rolls[0] ?? 1;
}

/** 旧 webRoomCheck 的分段口径；自然极值优先于阈值。 */
export function segmentOf(used: number, threshold: number, scale: DiceScale): DiceSegment {
  if (scale === 20) {
    if (used === 1) return 'critical-failure';
    if (used === 20) return 'critical-success';
    return used < threshold ? 'failure' : 'success';
  }
  if (used <= 5) return 'critical-failure';
  if (used === 100) return 'unknown';
  if (used >= 96) return 'critical-success';
  return used < threshold ? 'failure' : 'success';
}

/**
 * 结算一次属性检定。
 *
 * - D20：`used + floor(raw / 5) ≥ 20` 成功；1 大失败、20 大成功。
 * - D100：`used + raw ≥ 100` 成功；1–5 大失败、96–99 大成功、100 为 ???。
 * - 优势取高、劣势取低，只影响采信哪颗。
 */
export function resolveAttributeCheck(
  raw: number,
  scale: DiceScale,
  effect: DiceEffect,
  rolls: readonly number[],
): CheckResolution {
  const clean = rolls.map((v) => Math.max(1, Math.min(scale, Math.round(v))));
  const used = pickRoll(clean.length ? clean : [1], effect);
  const threshold = checkThreshold(raw, scale);
  const total = used + attrValue(raw, (scale === 20 ? 'd20' : 'd100') as Scale);
  const segment = segmentOf(used, threshold, scale);
  return {
    raw,
    scale,
    effect,
    rolls: clean,
    used,
    threshold,
    total,
    segment,
    label: SEGMENT_LABEL[segment],
  };
}

/** 主持端生成骰点；用 crypto，不用 Math.random。 */
export function rollDie(sides: number): number {
  const max = Math.max(1, Math.min(100, Math.floor(sides)));
  const buf = new Uint32Array(1);
  // 模偏差很小，但多取几次直到落在整倍数区间，保证每面概率一致。
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  for (let i = 0; i < 32; i++) {
    crypto.getRandomValues(buf);
    if (buf[0]! < limit) return (buf[0]! % max) + 1;
  }
  return (buf[0]! % max) + 1;
}

export function rollDice(sides: number, count: number): number[] {
  const n = Math.max(1, Math.min(100, Math.floor(count)));
  return Array.from({ length: n }, () => rollDie(sides));
}

/** 属性检定的骰：普通一颗，优势/劣势两颗。 */
export function rollCheckDice(scale: DiceScale, effect: DiceEffect): number[] {
  return rollDice(scale, effect === 'normal' ? 1 : 2);
}
