// 主持端 ↔ 玩家端的业务消息形状。传输层只搬它，不解释它。
import type { CodeRequest, DiceRecord, DiceRequest, PendingJudgment, PlayerLedger, World, Focus, SkillCast, PublicSkill, PublicSquadCard, Token } from '../core/types';

export type TrialMoveSignal = 'turn' | 'move' | 'prompt' | 'failed';

/** 回执里带的最少位置信息：玩家端先动起来，不等下一份完整 world。 */
export type MoveToken = Pick<Token, 'id' | 'x' | 'y' | 'subcell' | 'facing'>;

/** 主持人端执行一步移动后的统一回执；试玩和正式带团都走这一种。 */
export type MoveOutcome = { ok: boolean; msg: string; kind: TrialMoveSignal; token?: MoveToken };

export type AssetFailReason = 'missing' | 'forbidden' | 'too-large' | 'read-failed';
/** 线上房间按需搬媒体：请求只带存储名，分块走现有 relay，服务器不解析。 */
export type AssetBody =
  | { type: 'asset-request'; requestId: string; keys: string[] }
  | { type: 'asset-start'; requestId: string; key: string; bytes?: number }
  | { type: 'asset-chunk'; requestId: string; key: string; mime: string; index: number; count: number; data: string }
  | { type: 'asset-end'; requestId: string; key: string; bytes: number }
  | { type: 'asset-fail'; requestId: string; key: string; reason: AssetFailReason }
  | { type: 'asset-cancel'; requestId: string; key?: string };

/** 观众端的附加信息：可跟随的角色名单，以及当前跟随谁。普通玩家收不到。 */
export type SpectateInfo = {
  roster: { id: string; name: string }[];
  viewing: string | null;
};

export type SyncBody =
  | { type: 'world'; world: World; focus?: Focus | null; cast?: SkillCast | null; you?: string; skills?: PublicSkill[]; squad?: PublicSquadCard[]; pathway?: string | null; avatar?: string | null; ledger?: PlayerLedger; spectate?: SpectateInfo }
  | { type: 'world-patch'; moves: MoveToken[] } // 主持端→已收到完整 world 的玩家：只改棋子位置/朝向，迷雾稍后由完整 world 补齐
  | { type: 'spectate'; pcId: string } // 观众→主持：切换跟随角色
  | { type: 'skill-decision'; castId: string; ok: boolean } // 玩家窗口回传：同不同意发动
  | { type: 'hello'; binding?: string }
  | { type: 'judge-request'; judgment: PendingJudgment } // 见证者→玩家：轮到你自己掷
  | { type: 'judge-cancel'; id: string } // 见证者取消整个判定
  | { type: 'code-request'; request: CodeRequest } // 见证者→玩家：到电子锁前输密码
  | { type: 'code-submit'; id: string; code: string } // 玩家窗口→见证者：这次输入的密码
  | { type: 'code-result'; id: string; text?: string } // 见证者→玩家：反馈（口头时可空，只为收掉输入框）
  | { type: 'judge-roll'; id: string; title: string; sides: number; value: number; values?: number[]; tens: number | null; units: number | null; material: string; seed: number; rollId: string } // 玩家掷完回传；value 是采信的那颗，优势/劣势时 values 带两颗
  | { type: 'dice-request'; requestId: string; request: DiceRequest } // 玩家→主持：我要掷自由骰/做属性检定，主持端算
  | { type: 'dice-result'; record: DiceRecord } // 主持→全队：公开骰点结果
  | { type: 'say'; text: string; targetTokenId: string | null } // 玩家窗口→见证者：玩家说了什么
  | { type: 'move'; dx: number; dy: number; id?: string } // 玩家窗口→见证者：我要往这个方向走一格；id 用来丢过期回执
  | { type: 'move-result'; ok: boolean; msg: string; kind?: TrialMoveSignal; id?: string; token?: MoveToken } // 见证者→玩家：这一走成没成/是转身还是确认；token 是执行后的位置
  | { type: 'clear' }
  | { type: 'play'; mediaId: string; label: string; mime: string; blob?: Blob; url?: string }
  | { type: 'stop' }
  | { type: 'claim' } // 编辑器启动时：这个会话标识有人在用吗？
  | { type: 'taken' } // 回答：在用（复制标签页时会碰上），换一个
  | { type: 'alive' } // 编辑器每两秒报一声"我还在"：玩家窗口靠它判断原来那个编辑器是不是已经关了 / 刷新了
  | AssetBody;
/** from：发送方的会话；to：只给某个会话（玩家窗口打招呼时用）。 */
/** inst / born：发送的是哪个页面实例、什么时候打开的（同一个会话标识出现在两个实例上时，后打开的让）。 */
export type SyncMsg = SyncBody & { __ts: 'ts-map'; seq: string; from: string; to?: string; inst: string; born: number };

export const isSyncMsg = (d: unknown): d is SyncMsg => !!d && typeof d === 'object' && (d as SyncMsg).__ts === 'ts-map' && typeof (d as SyncMsg).from === 'string' && typeof (d as SyncMsg).inst === 'string' && typeof (d as SyncMsg).born === 'number';
