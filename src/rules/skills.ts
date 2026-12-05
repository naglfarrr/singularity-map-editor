// 技能：随编辑器走的数据（玩家说明是公开的，实现细节留在私有侧）。
// 一个技能可以反复调用，ME 消耗按卡走；locked 由角色自己的已解锁列表决定。

import type { CheckSpec } from './interaction';
import type { PC, PublicSkill } from '../core/types';
import { SKILL_DATA } from './skills-data';

export interface SkillDef {
  id: string; // 技能序号，例如 037-9-101
  name: string; // 【冥想】
  pathway: string; // 金手指途径
  group: string; // 技能组（UI 二级菜单；生成的数据借「作用」第一个标签，如 分析/控制/社交）
  sequence: number; // 序列
  me: number; // ME 消耗：技能动作默认 1
  desc: string; // 玩家说明（可公开）
  check?: CheckSpec; // 判定口径；没有就按动作卡
  actionId?: string; // 指向公共动作卡；现在是空，等 actions.json
}

/** 本地技能库 → 玩家可见形状。导入快照优先，只有本地库时用它兜底。 */
function toPublicSkill(s: SkillDef): PublicSkill {
  return { id: s.id, name: s.name, pathway: s.pathway, group: s.group, sequence: s.sequence, desc: s.desc, me: s.me };
}

/**
 * 发给玩家窗口的公开说明。
 *
 * 传 PC 时优先用导入时冻结的 `skillCards`；缺快照的旧角色回退本地 `SKILL_LIBRARY`。
 * 传 id 数组时保持旧调用方式（测试和旧插件还在用）。
 */
export function publicSkillsOf(source: Pick<PC, 'skills' | 'skillCards'> | readonly string[]): PublicSkill[] {
  const fromIds = Array.isArray(source);
  const ids = [...new Set(fromIds
    ? source as readonly string[]
    : ((source as Pick<PC, 'skills'>).skills ?? []))];
  const snapshot = fromIds
    ? undefined
    : new Map(((source as Pick<PC, 'skillCards'>).skillCards ?? []).map((s) => [s.id, s]));
  return ids
    .map((id) => snapshot?.get(id) ?? (skillById(id) ? toPublicSkill(skillById(id)!) : undefined))
    .filter((s): s is PublicSkill => !!s);
}

export const skillById = (id: string): SkillDef | undefined => SKILL_LIBRARY.find((s) => s.id === id);

/** 当前的途径：角色没指定时，按第一个已解锁技能的途径算；一个技能都没有就是 null。 */
export function currentPathwayOf(pc: Pick<PC, 'pathway' | 'skills' | 'skillCards'>): string | null {
  if (pc.pathway) return pc.pathway;
  const snapshots = new Map((pc.skillCards ?? []).map((s) => [s.id, s.pathway]));
  for (const id of pc.skills ?? []) {
    const pathway = snapshots.get(id) ?? skillById(id)?.pathway;
    if (pathway) return pathway;
  }
  return null;
}

/** 发动一个技能的 ME 消耗：技能自己的，加上换途径的 1 点。 */
export function castCost(pc: Pick<PC, 'pathway' | 'skills' | 'skillCards'>, skill: SkillDef): { cost: number; switching: boolean; from: string | null } {
  const from = currentPathwayOf(pc);
  const switching = !!from && from !== skill.pathway;
  return { cost: skill.me + (switching ? 1 : 0), switching, from };
}

/** Ian 的 4 条（动作库解锁明细 037-9-*）。密档里还有 2 条，等拿到再补。 */
const IAN_SKILLS: SkillDef[] = [
  { id: '037-9-101', name: '冥想', pathway: '金手指途径', group: '医疗·调养', sequence: 9, me: 1, desc: '静坐收敛心神，把杂念清出去；恢复类的入口。' },
  { id: '037-9-102', name: '以慢制快', pathway: '金手指途径', group: '战斗·兵器', sequence: 9, me: 1, desc: '后发先至：让对方先动，再把它的节奏打断。' },
  { id: '037-9-003', name: '定式回响', pathway: '金手指途径', group: '技术·骇入', sequence: 9, me: 1, desc: '把见过的局面当成定式调出来，重复推演一遍。' },
  { id: '037-9-201', name: '长考', pathway: '金手指途径', group: '知识·技艺', sequence: 9, me: 1, desc: '花时间把整盘读完，换一次更稳的判断。' },
];

/** 技能库 = 手录的 Ian 4 条 + 自动生成的 16 条途径序列9 194 条。 */
export const SKILL_LIBRARY: SkillDef[] = [...IAN_SKILLS, ...SKILL_DATA];

export interface SkillGroup {
  pathway: string;
  groups: { name: string; skills: SkillDef[] }[];
}

/** 一级：途径 → 二级：技能组。锁定技能不进这一层。 */
export function groupSkills(skills: SkillDef[], unlocked?: Set<string>, opts: { levelUp?: boolean } = {}): SkillGroup[] {
  const visible = skills.filter((s) => !unlocked || unlocked.has(s.id) || opts.levelUp);
  const byPath = new Map<string, Map<string, SkillDef[]>>();
  for (const s of visible) {
    const groups = byPath.get(s.pathway) ?? new Map<string, SkillDef[]>();
    const list = groups.get(s.group) ?? [];
    list.push(s);
    groups.set(s.group, list);
    byPath.set(s.pathway, groups);
  }
  return [...byPath.entries()].map(([pathway, groups]) => ({
    pathway,
    groups: [...groups.entries()].map(([name, list]) => ({ name, skills: list.sort((a, b) => a.name.localeCompare(b.name, 'zh')) })),
  }));
}

/** 搜索：名字、组名、说明都能命中。锁定的只在升级视图里出现。 */
export function filterSkills(skills: SkillDef[], q: string, unlocked?: Set<string>, opts: { levelUp?: boolean } = {}): SkillDef[] {
  const needle = q.trim();
  const pool = skills.filter((s) => !unlocked || unlocked.has(s.id) || opts.levelUp);
  if (!needle) return pool;
  return pool.filter((s) => `${s.name}${s.group}${s.pathway}${s.desc}`.includes(needle));
}

/** 每个技能用不用得了：ME 不够时灰掉（ME 结算在战斗阶段接）。 */
export function canCast(skill: SkillDef, meLeft: number | null): { ok: boolean; reason?: string } {
  if (meLeft !== null && skill.me > meLeft) return { ok: false, reason: `ME 不够（要 ${skill.me}）` };
  return { ok: true };
}

/** 主持人端技能树：途径 → 技能组 → 技能；不持久化，PC.skills 仍是唯一真相。 */
export interface SkillTreePathway {
  pathway: string;
  /** 是不是角色当前的途径。 */
  current: boolean;
  unlockedCount: number;
  totalCount: number;
  groups: { name: string; skills: SkillDef[] }[];
}

export function buildSkillTree(
  pc: Pick<PC, 'skills' | 'pathway'>,
  opts: { levelUp?: boolean } = {},
): SkillTreePathway[] {
  const unlocked = new Set(pc.skills ?? []);
  const current = currentPathwayOf(pc);
  return groupSkills(SKILL_LIBRARY, unlocked, { levelUp: opts.levelUp }).map((group): SkillTreePathway => {
    const skills = group.groups.flatMap((g) => g.skills);
    return {
      pathway: group.pathway,
      current: current === group.pathway,
      unlockedCount: skills.filter((s) => unlocked.has(s.id)).length,
      totalCount: skills.length,
      groups: group.groups,
    };
  });
}
