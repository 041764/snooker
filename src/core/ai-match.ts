/* T13 · 人机对战的纯逻辑（零 DOM / 零 WebGL / 零 Node API）。
   把 T9 的 chooseShot 输出（AiShot）整理成「可回放的一回合」：
   · 谁该行动（isAiTurn）；
   · 手中球 / 开球摆位：先把母球放到 D 区空位（与 core/ai.ts 同规则），再把 chooseShot
     返回的 placement 落到球位上；返回的 balls 已含放好的母球；
   · 自由球申报：把 AiShot.nomination 转成 nominateFreeBall 后的 frame（plan.frame）；
   · 出杆参数：aiShotFromPlan 去掉 AI 专用字段，得到纯粹的 Shot；
   · 犯规 / Miss 自主决策：AI 作为对手时自动选择「判 Miss / 重打 / 自己打」的确定性规则。
   会话层（src/ui/session.ts）只负责按 plan 落位、走 startShot → simulateShot → 回放 → settleShot。 */

import { chooseShot } from './ai';
import type { AiLevel, AiShot } from './ai';
import { BAULK_X, BALL_R, T } from './table';
import type { BallLayout, Vec2 } from './table';
import type { Shot } from './physics';
import { clampToD, nominateFreeBall, spotFree } from './rules';
import type { Frame, PlayerIndex } from './rules';
import { isFreeBallCandidate } from './nomination';

/** 座位约定：0 = 玩家（先开球），1 = AI */
export const PLAYER_SEAT: PlayerIndex = 0;
export const AI_SEAT: PlayerIndex = 1;

export interface Point { x: number; z: number }

/** AI 一回合的完整计划（纯数据）：
    balls 已按 placement 摆好母球；frame 已按 nomination 申报自由球（如有）。 */
export interface AiPlan {
  level: AiLevel;
  /** 这一杆的纯出杆参数（yaw / power / elevation / spin） */
  shot: Shot;
  /** chooseShot 给的说明（安全球 / 开球 / 进攻…） */
  aimNote: string;
  /** 自由球申报的彩球 id；没有申报为 null */
  nomination: string | null;
  /** 母球期望落点（手中球 / 开球）；没有移动母球为 null */
  placement: Point | null;
  /** 已申报（如有）后的 frame */
  frame: Frame;
  /** 已摆好母球位置（如有）的球位（新数组，不共享入参） */
  balls: BallLayout[];
  /** 这一回合是否需要先把母球放到 D 区（手中球 / 母球不在台面） */
  cuePlaced: boolean;
}

/** 现在是不是 AI 的回合：仅 AI 模式、未局终、轮到 AI 座位 */
export function isAiTurn(mode: string, frame: Frame, aiSeat: PlayerIndex = AI_SEAT): boolean {
  return mode === 'ai' && !!frame && !frame.over && frame.phase !== 'over' && frame.turn === aiSeat;
}

/** 在 D 区找一个不与其他球重叠的空位（与 core/ai.ts 的 placeCueInD 同规则）。 */
export function freeSpotInD(balls: readonly BallLayout[]): Vec2 {
  const tries: Vec2[] = [
    { x: BAULK_X, z: 0 },
    { x: BAULK_X - 80, z: 160 },
    { x: BAULK_X - 80, z: -160 },
    { x: BAULK_X - 160, z: 0 },
  ];
  for (const p of tries) {
    if (spotFree(p.x, p.z, balls, 'cue')) return p;
  }
  for (let r = 30; r <= T.dRadius - BALL_R; r += 14) {
    for (let a = 0; a < Math.PI * 2; a += 0.3) {
      const q = clampToD(BAULK_X - r * Math.cos(a), r * Math.sin(a));
      if (spotFree(q.x, q.z, balls, 'cue')) return q;
    }
  }
  return clampToD(BAULK_X, 0);
}

/** 把母球放到 placement（纯函数，返回新球位数组；召唤方负责校验 D 区规则）。
    母球不在数组里时补一颗。 */
export function applyAiPlacement(balls: readonly BallLayout[], placement: Point | null | undefined): BallLayout[] {
  const next = balls.map(b => ({ ...b }));
  if (!placement || !Number.isFinite(placement.x) || !Number.isFinite(placement.z)) return next;
  let cue = next.find(b => b.id === 'cue');
  if (!cue) {
    cue = { id: 'cue', kind: 'cue', value: 0, hex: 0xf6f3e7, x: placement.x, z: placement.z, onTable: true };
    next.push(cue);
  } else {
    cue.x = placement.x;
    cue.z = placement.z;
    cue.onTable = true;
  }
  return next;
}

/** 把母球放到 D 区的空位（纯函数，返回新球位数组）。 */
export function placeAiCueInD(balls: readonly BallLayout[]): { balls: BallLayout[]; placement: Point } {
  const p = freeSpotInD(balls);
  return { balls: applyAiPlacement(balls, p), placement: { x: p.x, z: p.z } };
}

/** 从 plan 抽出纯 Shot（去掉 nomination / aimNote / placement）。 */
export function aiShotFromPlan(plan: Pick<AiPlan, 'shot'>): Shot {
  return toShot(plan.shot);
}

function toShot(s: Shot): Shot {
  return {
    yaw: s.yaw,
    power: s.power,
    elevation: s.elevation ?? 0,
    spin: s.spin ? { x: s.spin.x, y: s.spin.y } : { x: 0, y: 0 },
  };
}

/**
 * 由当前台面状态算出 AI 这一回合的完整计划。
 * 纯函数：不修改入参；同输入同输出（rng 省略时由 chooseShot 内部按状态散列种子）。
 * 本局已结束 / phase === 'over' → 返回 null（调用方不应再出杆）。
 * 手中球（frame.handInHand 或母球不在台面）：先把母球放到 D 区空位；
 * 开球线路 / AI 给出的 placement 再覆盖之——返回的 balls 与 placement 保持一致。
 */
export function aiPlanFromState(
  ballsIn: readonly BallLayout[],
  frameIn: Frame,
  level: AiLevel,
  rng?: number | (() => number),
): AiPlan | null {
  if (!frameIn || frameIn.over || frameIn.phase === 'over') return null;

  let balls: BallLayout[] = ballsIn.map(b => ({ ...b }));
  let cue = balls.find(b => b.id === 'cue');
  let cuePlaced = false;
  let placement: Point | null = null;

  if (!cue) {
    const placed = placeAiCueInD(balls);
    balls = placed.balls; placement = placed.placement; cuePlaced = true;
  } else if (frameIn.handInHand || cue.onTable === false) {
    // 已在 D 区内且不重叠就沿用；否则按 D 区空位规则落位（与 chooseShot 行为一致）
    const p = clampToD(cue.x, cue.z);
    if (!frameIn.handInHand && cue.onTable === false) {
      const placed = placeAiCueInD(balls);
      balls = placed.balls; placement = placed.placement; cuePlaced = true;
    } else if (!spotFree(p.x, p.z, balls, 'cue') || p.x !== cue.x || p.z !== cue.z || cue.onTable === false) {
      const placed = placeAiCueInD(balls);
      balls = placed.balls; placement = placed.placement; cuePlaced = true;
    }
  }

  const aiShot: AiShot = chooseShot({ balls, frame: frameIn, ...(rng !== undefined ? { rng } : {}) }, level);

  // 1) 自由球申报（先定 frame，后续 placement 与出杆都按它算）
  let frame: Frame = frameIn;
  let nomination: string | null = null;
  if (frameIn.freeBall && aiShot.nomination && isFreeBallCandidate(frameIn, aiShot.nomination, balls)) {
    nomination = aiShot.nomination;
    frame = nominateFreeBall(frameIn, nomination);
  } else if (frameIn.freeBall && frameIn.freeBallNominee && isFreeBallCandidate(frameIn, frameIn.freeBallNominee, balls)) {
    nomination = frameIn.freeBallNominee;
  }

  // 2) AI 指定的母球落点（开球线路等）：落位（不合法则忽略，保留 D 区空位）
  if (aiShot.placement) {
    const q = clampToD(aiShot.placement.x, aiShot.placement.z);
    if (spotFree(q.x, q.z, balls, 'cue')) {
      balls = applyAiPlacement(balls, q);
      placement = { x: q.x, z: q.z };
    }
  }

  return {
    level,
    shot: toShot(aiShot),
    aimNote: aiShot.aimNote || '',
    nomination,
    placement,
    frame,
    balls,
    cuePlaced,
  };
}

/** AI 作为对手时是否要求犯规方「从原位重打」：落后或平分时要求重打，领先时自己接手。纯函数、确定。 */
export function aiReplayPreference(frameAfter: Frame, aiSeat: PlayerIndex = AI_SEAT): boolean {
  const other: PlayerIndex = aiSeat === 0 ? 1 : 0;
  return frameAfter.players[aiSeat].score <= frameAfter.players[other].score;
}

export interface AiFoulContext {
  /** 犯规结算后的 frame（turn 已到受益方） */
  frameAfter: Frame;
  /** 出杆方（犯规方） */
  offender: PlayerIndex;
  /** AI 的座位 */
  aiSeat?: PlayerIndex;
  /** isManualMissEligible 的结果：可以手动判 Miss */
  manualEligible: boolean;
  /** updateMissCounts 已按机械规则判了 Miss（连 Miss 计数已由它累加） */
  mechanicalMiss: boolean;
}

export interface AiFoulDecision {
  /** AI 是否要手动判 Miss（仅 manualEligible 且尚未机械判 Miss 时为 true；true 时调用方应走 applyManualMiss） */
  callMiss: boolean;
  /** 判 / 不判 Miss 之后 AI 的选择：自己接手（playOn）还是让对手从原位重打（replay） */
  choice: 'playOn' | 'replay';
}

/**
 * AI 作为对手时的犯规 / Miss 自主决策（确定性）：
 * · 不是 AI 的回合 / 本局已结束 → 不出手（playOn, 不判 Miss）；
 * · 出杆方没先碰到 ball on 且可手动判 Miss（非机械 Miss）→ 判 Miss；
 * · 随后按 aiReplayPreference 选「重打 / 自己打」（机械 Miss 同样按它选）。
 */
export function aiFoulDecision(ctx: AiFoulContext): AiFoulDecision {
  const aiSeat: PlayerIndex = ctx.aiSeat ?? AI_SEAT;
  const f = ctx.frameAfter;
  if (!f || f.over || f.turn !== aiSeat) return { callMiss: false, choice: 'playOn' };
  if (ctx.manualEligible && !ctx.mechanicalMiss) {
    return { callMiss: true, choice: aiReplayPreference(f, aiSeat) ? 'replay' : 'playOn' };
  }
  if (ctx.mechanicalMiss) {
    return { callMiss: false, choice: aiReplayPreference(f, aiSeat) ? 'replay' : 'playOn' };
  }
  return { callMiss: false, choice: 'playOn' };
}
