/* T13 · 自由球申报的纯逻辑（零 DOM / 零 WebGL / 零 Node API）。
   依据 WPBSA Section 3 Rule 12 与 core/rules.ts 的 nominateFreeBall：
   · 只有 frame.freeBall 为 true 时才可申报；
   · 只能指定一颗**彩球**（黄/绿/棕/蓝/粉/黑），且必须是台面上的球；
   · 清彩阶段不能指定当前真正的 ball on 本身；
   · 红球阶段（ballOn === 'red'）与红后任意彩（ballOn === 'colour'）任选台面彩球；
   · 允许「不指定」（null）—— 维持旧行为：这一杆任何球都算目标球（先碰到的算球 on）。 */

import { COLOUR_ORDER, ballKind, labelOf, nominateFreeBall } from './rules';
import type { BallPosition, Frame } from './rules';

/** 自由球申报的候选球（一颗可指定的台面彩球） */
export interface FreeBallCandidate {
  /** 球的 id，例如 'black' / 'pink' */
  id: string;
  /** 显示名，例如 '黑球' */
  label: string;
}

/** ballId 能否作为这一杆的自由球申报（颜色 + 可见 + 不是当前真正的 ball on）。 */
export function isFreeBallCandidate(
  frame: Frame,
  ballId: string | null | undefined,
  layout?: readonly BallPosition[] | null,
): boolean {
  if (!frame || !frame.freeBall || frame.over) return false;
  const k = ballKind(ballId);
  if (!k || k === 'cue' || k === 'red') return false;
  if (frame.ballOn === k) return false;
  if (layout) {
    const b = layout.find(x => x.id === ballId);
    if (!b || b.onTable === false) return false;
  }
  return true;
}

/** 这一杆可申报为自由球的全部候选（按彩球顺序 黄→绿→棕→蓝→粉→黑）。
    layout 给出时只列台面上的球；省略时按「全部彩球都在台面」保守列出（供无球位的纯 frame 逻辑用）。 */
export function freeBallCandidates(frame: Frame, layout?: readonly BallPosition[] | null): FreeBallCandidate[] {
  if (!frame || !frame.freeBall || frame.over) return [];
  const out: FreeBallCandidate[] = [];
  for (const c of COLOUR_ORDER) {
    if (!isFreeBallCandidate(frame, c, layout)) continue;
    out.push({ id: c, label: labelOf(c) });
  }
  return out;
}

/** 当前有效的自由球申报（彩球 id）。未申报 / 不合法时返回 null。 */
export function currentFreeBallNominee(frame: Frame): string | null {
  if (!frame || !frame.freeBall) return null;
  const n = frame.freeBallNominee;
  if (!n) return null;
  const k = ballKind(n);
  if (!k || k === 'cue' || k === 'red') return null;
  if (frame.ballOn === k) return null;
  return k;
}

/** 提示条文案：未申报 / 已申报「自由球：指定 粉球」 */
export function freeBallNotice(frame: Frame): string {
  const nominee = currentFreeBallNominee(frame);
  if (nominee) return `自由球：指定 ${labelOf(nominee)}`;
  return '自由球：可指定一颗彩球（不指定则先碰哪颗算哪颗）';
}

/** 点选申报：合法候选 → 写入 freeBallNominee；null → 取消申报（维持默认）。
    不合法输入原样返回（nominateFreeBall 自己不写）；不修改入参。 */
export function applyFreeBallNomination(frame: Frame, ballId: string | null | undefined): Frame {
  if (ballId == null) return nominateFreeBall(frame, null);
  if (!isFreeBallCandidate(frame, ballId)) return nominateFreeBall(frame, null);
  return nominateFreeBall(frame, ballId);
}
