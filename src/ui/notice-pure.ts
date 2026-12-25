/* T13 · 提示条纯逻辑（零 DOM）：贴球提示、自由球提示、AI 回合提示、手动 Miss 提示。 */

import { KIND_LABEL, ballKind, isOn, touchingBalls } from '../core/rules';
import type { BallPosition, Frame } from '../core/rules';
import type { PlayerIndex } from '../core/rules';
import { freeBallNotice } from '../core/nomination';

/**
 * 母球贴球的提示文案：区分贴的是目标球（on）还是非目标球（off）。
 * 「贴 粉球（非目标球，须先碰目标球）」—— 贴非目标球时把母球打走不算已碰目标球。
 * 没有贴球返回空串。纯函数。
 */
export function touchingNotice(frame: Frame, balls: readonly BallPosition[] | null | undefined): string {
  if (!frame || frame.over || frame.phase === 'over') return '';
  if (frame.handInHand) return '';                       // 手中球还没放母球，谈不上贴球
  const layout = balls as readonly BallPosition[] | null | undefined;
  const t = touchingBalls(layout, frame);
  if (!t.on.length && !t.off.length) return '';
  const name = (id: string): string => {
    const k = ballKind(id);
    return (k && KIND_LABEL[k]) || id;
  };
  const parts: string[] = [];
  for (const id of t.on) {
    // 自由球未申报时 isOn 对任何球都为真；仍按「目标球」提示（旧行为：先碰到哪颗算哪颗）
    parts.push(`贴 ${name(id)}（${isOn(frame, id) ? '目标球' : '非目标球'}）`);
  }
  for (const id of t.off) parts.push(`贴 ${name(id)}（非目标球，须先碰目标球）`);
  return `贴球：母球${parts.join('、')}`;
}

export interface NoticeInput {
  placingCue: boolean;
  mode: string;
  frame: Frame;
  balls: readonly BallPosition[];
  /** AI 回合（AI 模式且轮到 AI） */
  aiTurn: boolean;
  /** AI 档位显示名（如「进阶」） */
  aiLevelLabel?: string;
  /** AI 正在思考（延迟中） */
  aiThinking?: boolean;
  /** 玩家可用：当前自由球是否已申报（用于提示条） */
  freeBallMenuOpen?: boolean;
}

/** 计算状态提示条文案（优先级：摆母球 > 手中球 > 自由球 > AI 回合 > 贴球）。 */
export function noticeText(input: NoticeInput): string {
  const { placingCue, frame, balls } = input;
  if (placingCue) {
    return input.aiTurn ? 'AI 手中球：正在摆母球…' : '手中球：点击 D 区放下母球（右键取消）';
  }
  if (frame.handInHand && !input.aiTurn) return '手中球：点 D 区放下母球';
  if (frame.freeBall) {
    if (input.aiTurn) return input.aiThinking ? '自由球：AI 正在考虑申报…' : '自由球：AI 申报中…';
    return freeBallNotice(frame);
  }
  if (input.aiTurn) {
    const who = `AI${input.aiLevelLabel ? `（${input.aiLevelLabel}）` : ''}`;
    return input.aiThinking ? `${who} 思考中…` : `轮到 ${who}`;
  }
  if (frame.handInHand) return '手中球：只能朝 D 区外打';
  return touchingNotice(frame, balls);
}

/** 玩家座位的显示名（AI 模式：你 / AI（档位）） */
export function seatNames(mode: string, levelLabel: string): [string, string] {
  return mode === 'ai' ? ['你', `AI（${levelLabel}）`] : ['甲', '乙'];
}

/** 按座位名更新 frame.players 的 name（返回新 frame，不改入参） */
export function withSeatNames(frame: Frame, names: readonly [string, string]): Frame {
  const players = frame.players.map((p, i) => ({ ...p, name: names[i] })) as Frame['players'];
  return { ...frame, players };
}

/** 当前是否轮到 AI（AI 模式且 turn === 1） */
export const aiTurnNow = (mode: string, frame: Frame, aiSeat: PlayerIndex = 1): boolean =>
  mode === 'ai' && !!frame && !frame.over && frame.phase !== 'over' && frame.turn === aiSeat;
