/* 09 · 会话层的纯决策部分（零 DOM / 零 WebGL / 零 localStorage）—— 从 legacy/snooker.html 09 段抽出。
   裁判逻辑一律复用 core/rules.ts（applyShotResult / respotPendingColours / updateMissCounts /
   replayFrameAfterMiss / concede），这里只负责「一杆之后会话怎么走」：
   练习的撤销/保留台面/固定球型、热座的罚分换手与 Miss 询问、三连 Miss 判负、认输。
   session.ts 负责把这里算出的计划落到界面与场景上；本文件可直接在 node 下测试。 */

import {
  BAULK_X,
  BALL_R,
  HALF_W,
  T,
  initialLayout,
} from '../core/table';
import type { BallLayout } from '../core/table';
import type { ShotResult } from '../core/physics';
import {
  COLOUR_ORDER,
  applyShotResult,
  clampToD,
  cloneFrame,
  concede as concedeFrame,
  newFrame,
  replayFrameAfterMiss,
  respotPendingColours,
  spotFree,
  updateMissCounts,
} from '../core/rules';
import type { BallPosition, Frame, PlayerIndex, RuleEvent } from '../core/rules';

export type Mode = 'practice' | 'match';

export interface Snapshot {
  balls: BallPosition[];
  frame: Frame;
}

export interface FoulRecord {
  by: PlayerIndex;
  points: number;
  reason: string;
}

export interface GameState {
  mode: Mode;
  frame: Frame;
  best: number;
  snapshot: Snapshot | null;
  shots: number;
  placedInHand: boolean;         // 手中球的母球是否已经放好
  keepTable: boolean;            // 练习：失误后保留台面（K）
  drill: number;                 // 当前球型（N 循环）
  missCount: [number, number];   // 连续 Miss 次数（三连判负）
  fouls: FoulRecord[];           // 犯规记录（记分卡用）
}

export function newGameState(opts?: { mode?: Mode; best?: number; keepTable?: boolean }): GameState {
  return {
    mode: opts?.mode ?? 'practice',
    frame: newFrame(),
    best: opts?.best ?? 0,
    snapshot: null,
    shots: 0,
    placedInHand: false,
    keepTable: opts?.keepTable ?? false,
    drill: 0,
    missCount: [0, 0],
    fouls: [],
  };
}

export const isPractice = (g: GameState): boolean => g.mode === 'practice';

/* ── 球位工具 ── */

/** 把台面球位恢复到标准 22 颗摆位 */
export function resetBalls(balls: BallLayout[]): void {
  const src = initialLayout();
  balls.length = 0;
  for (const b of src) balls.push({ ...b });
}

export function cloneBalls(balls: readonly BallLayout[]): BallLayout[] {
  return balls.map(b => ({ ...b }));
}

export function snapshotOf(balls: readonly BallLayout[], frame: Frame): Snapshot {
  return {
    balls: balls.map(b => ({ id: b.id, x: b.x, z: b.z, onTable: b.onTable !== false })),
    frame: cloneFrame(frame),
  };
}

/** 把 respotPendingColours 返回的新球位写回活球位数组（保持 kind/value/hex 等字段） */
function applyRespotted(balls: BallLayout[], next: readonly BallPosition[]): void {
  for (const b of balls) {
    const o = next.find(x => x.id === b.id);
    if (!o) continue;
    b.x = o.x;
    b.z = o.z;
    b.onTable = o.onTable !== false;
  }
}

export function restoreBalls(balls: BallLayout[], saved: readonly BallPosition[]): void {
  for (const b of balls) {
    const o = saved.find(x => x.id === b.id);
    if (!o) continue;
    b.x = o.x;
    b.z = o.z;
    b.onTable = o.onTable !== false;
  }
}

/** 这一杆的母球是否必须先放到 D 区（手中球或母球已离台） */
export function needsCuePlacement(g: GameState, balls: readonly BallLayout[]): boolean {
  const cue = balls.find(b => b.id === 'cue');
  return (g.frame.handInHand && !g.placedInHand) || !cue || cue.onTable === false;
}

/* ── 手中球：把母球放到 D 区内。越界夹回、重叠拒绝。 ── */
export function placeCueInD(balls: BallLayout[], x: number, z: number): boolean {
  const cue = balls.find(b => b.id === 'cue');
  if (!cue) return false;
  const p = clampToD(x, z);
  if (!spotFree(p.x, p.z, balls, 'cue')) return false;
  cue.x = p.x;
  cue.z = p.z;
  cue.onTable = true;
  return true;
}

/* ── 练习：保留台面 —— 母球放回出杆前的位置（原位被占就退到 D 区找空位）。
      对象球保持这一杆打完后的样子，可以反复练同一类球。 ── */
export function restoreCueAfterMissPure(balls: BallLayout[], snap: Snapshot | null): boolean {
  const cue = balls.find(b => b.id === 'cue');
  if (!snap || !cue) return false;
  const saved = snap.balls.find(b => b.id === 'cue');
  if (!saved) return false;

  let p = { x: saved.x, z: saved.z };
  if (!spotFree(p.x, p.z, balls, 'cue')) {
    p = clampToD(p.x, p.z);
    if (!spotFree(p.x, p.z, balls, 'cue')) {
      let found: { x: number; z: number } | null = null;
      for (let r = 0; r <= T.dRadius - BALL_R && !found; r += 6) {
        for (let a = 0; a < 6.283 && !found; a += 0.25) {
          const q = clampToD(BAULK_X - r * Math.cos(a), r * Math.sin(a));
          if (spotFree(q.x, q.z, balls, 'cue')) found = q;
        }
      }
      p = found || p;
    }
  }
  cue.x = p.x;
  cue.z = p.z;
  cue.onTable = true;
  return true;
}

/* ── 撤销（Backspace）：只在练习模式生效，回到上一杆前的球位与分数 ── */
export function undoPracticePure(g: GameState, balls: BallLayout[], playActive: boolean): boolean {
  if (!isPractice(g) || playActive || !g.snapshot) return false;
  restoreBalls(balls, g.snapshot.balls);
  g.frame = cloneFrame(g.snapshot.frame);
  g.snapshot = null;
  return true;
}

/* ── 认输：当前球员认输，对手赢下本局。不修改入参。 ── */
export function concededState(g: GameState): GameState | null {
  const f = concedeFrame(g.frame);
  if (!f) return null;
  return { ...g, frame: f };
}

/* ── 对手选“让他重打”：台面恢复到出杆前，罚分保留，由犯规的人重打。 ── */
export function replayAfterMissPure(g: GameState, balls: BallLayout[], offender: PlayerIndex): boolean {
  const snap = g.snapshot;
  if (!snap) return false;
  restoreBalls(balls, snap.balls);
  g.frame = replayFrameAfterMiss(snap.frame, g.frame, offender);
  return true;
}

/* ── 固定球型（练习用）。每个都从标准摆位改出来，改完重置分数。 ── */

export interface Drill {
  id: string;
  label: string;
  /** 把 balls 原地摆成该球型，返回对应的 frame */
  apply(balls: BallLayout[]): Frame;
}

const hideAllReds = (balls: BallLayout[]): void => {
  for (const b of balls) if (b.kind === 'red') b.onTable = false;
};

const placeBall = (balls: BallLayout[], id: string, x: number, z: number): void => {
  const b = balls.find(t => t.id === id);
  if (!b) return;
  b.x = x;
  b.z = z;
  b.onTable = true;
};

export const DRILLS: readonly Drill[] = Object.freeze([
  {
    id: 'break', label: '开球',
    apply(balls) { resetBalls(balls); return newFrame(); },
  },
  {
    id: 'long', label: '长台进攻',
    apply(balls) {
      resetBalls(balls);
      hideAllReds(balls);
      placeBall(balls, 'red-0', 1620, 740);
      placeBall(balls, 'red-1', 1620, -740);
      placeBall(balls, 'red-2', 1250, 520);
      placeBall(balls, 'cue', -1247.5, 0);
      return { ...newFrame(), redsLeft: 3 };
    },
  },
  {
    id: 'frozen', label: '贴库球',
    apply(balls) {
      resetBalls(balls);
      hideAllReds(balls);
      placeBall(balls, 'red-0', 800, HALF_W - BALL_R);       // 贴顶库
      placeBall(balls, 'red-1', -300, -(HALF_W - BALL_R));   // 贴底库
      placeBall(balls, 'cue', -400, 300);
      return { ...newFrame(), redsLeft: 2 };
    },
  },
  {
    id: 'snooker', label: '解斯诺克',
    apply(balls) {
      resetBalls(balls);
      hideAllReds(balls);
      for (let i = 0; i < 6; i++) placeBall(balls, 'red-' + i, 700 + (i % 3) * 55, (i - 2.5) * 55);
      placeBall(balls, 'cue', 1700, 0);                      // 躲在黑球后面
      return { ...newFrame(), redsLeft: 6 };
    },
  },
  {
    id: 'clear', label: '清彩',
    apply(balls) {
      resetBalls(balls);
      hideAllReds(balls);
      placeBall(balls, 'cue', -1247.5, 0);
      return {
        ...newFrame(), redsLeft: 0, phase: 'colours', ballOn: 'yellow',
        coloursOn: COLOUR_ORDER.slice(),
      };
    },
  },
]);

/** 切到第 index 个球型（练习专用；调用方负责把 state 落到会话）。 */
export function applyDrill(balls: BallLayout[], index: number): Frame {
  const d = DRILLS[index % DRILLS.length];
  return d.apply(balls);
}

/* ── 一杆之后的会话计划 ── */

export interface MissPrompt {
  title: string;
  sub: string;
  offender: PlayerIndex;
}

export interface SettlePlan {
  game: GameState;                 // 结算后的新状态（不修改传入对象）
  balls: BallLayout[];             // 结算后的球位（回点 / 放回母球之后）
  events: RuleEvent[];             // 裁判事件（供调试/测试）
  toast: string | null;
  scorecard: { sub: string } | null;
  prompt: MissPrompt | null;
  restart: boolean;                // 练习失误且未保留台面：调用方重开一局
  beginPlaceCue: boolean;          // 热座：下一杆手中球，调用方进入摆母球态
  miss: boolean;
  foul: FoulRecord | null;
  bestChanged: boolean;            // best 变大，调用方落盘
  keepTableUsed: boolean;          // 练习保留台面：母球已放回，对象球留在原地
  targetCleared: boolean;          // 选中的目标球随这一杆作废
}

/**
 * 回放结束、球位落回台面之后的统一结算（物理 → 裁判 → 会话）。
 * 纯函数：入参 game/balls 不被修改（frame 会被替换为 clone 后的新对象）。
 */
export function settleShot(
  g: GameState,
  ballsIn: readonly BallLayout[],
  res: ShotResult,
): SettlePlan {
  const frameBefore = g.frame;
  const offender = frameBefore.turn;
  const snap = g.snapshot;
  const layout = snap ? snap.balls : null;
  const breakBefore = frameBefore.players[offender].break;

  const { frame: judged, events } = applyShotResult(frameBefore, res, layout);
  const respotted = respotPendingColours(judged, ballsIn);
  let frame = respotted.frame;
  const balls = cloneBalls(ballsIn);
  applyRespotted(balls, respotted.balls);

  const plan: SettlePlan = {
    game: g,
    balls,
    events,
    toast: null,
    scorecard: null,
    prompt: null,
    restart: false,
    beginPlaceCue: false,
    miss: false,
    foul: null,
    bestChanged: false,
    keepTableUsed: false,
    targetCleared: true,
  };

  let next: GameState = {
    ...g,
    frame,
    shots: g.shots + 1,
    placedInHand: false,           // 这一杆的母球位置已经用掉了
  };

  const foulEv = events.find(e => e.type === 'foul');
  const foul: FoulRecord | null = foulEv && foulEv.type === 'foul'
    ? { by: foulEv.by, points: foulEv.points, reason: foulEv.reason }
    : null;
  const foulTo: PlayerIndex = foulEv && foulEv.type === 'foul' ? foulEv.player : (1 - offender as PlayerIndex);
  const fouls = foul ? [...g.fouls, foul] : g.fouls;
  plan.foul = foul;

  /* ── Miss 判定：空杆 + 出杆前本来有直线通路；三连 Miss 判负 ── */
  const missOut = updateMissCounts(frameBefore, frame, res, layout, g.missCount);
  frame = missOut.frame;
  next = { ...next, frame, missCount: missOut.missCounts, fouls };
  plan.miss = missOut.miss;

  if (missOut.frameOver) {
    const f = frame;
    plan.game = next;
    plan.scorecard = { sub: `${f.players[offender].name} 连续三次 Miss，判负` };
    return plan;
  }

  if (missOut.miss && g.mode === 'match') {
    const n = missOut.missCounts[offender];
    const name = frame.players[offender].name;
    plan.game = next;
    plan.prompt = {
      title: `${name} 空杆（Miss）`,
      sub: `连续第 ${n} 次。你可以让他从原位重打，也可以就在这儿接手。`,
      offender,
    };
    plan.toast = `Miss · 罚 ${foul ? foul.points : 4}`;
    return plan;
  }

  // 单杆结束（换手或局终）就把最佳值落盘
  if (frame.turn !== offender || frame.over) {
    const done = Math.max(breakBefore, frame.players[offender].break);
    if (done > next.best) {
      next = { ...next, best: done };
      plan.bestChanged = true;
    }
  }

  if (frame.over) {
    const w = frame.winner == null ? 0 : frame.winner;
    plan.game = next;
    plan.scorecard = { sub: `清彩完成 · 本局单杆 ${frame.players[w].break}` };
    return plan;
  }

  if (g.mode === 'match') {
    if (frame.handInHand) {
      plan.beginPlaceCue = true;
      plan.toast = '手中球：点击 D 区放下母球';
    } else if (foul) {
      plan.toast = `犯规：${foul.reason} · ${frame.players[foulTo].name} 得 ${foul.points} 分`;
    } else if (frame.freeBall) {
      plan.toast = `自由球：${frame.players[frame.turn].name} 可以打任意球`;
    } else if (frame.turn !== offender) {
      plan.toast = `轮到 ${frame.players[frame.turn].name}`;
    }
    plan.game = next;
    return plan;
  }

  /* ── 练习模式：失误或犯规就结杆（保留台面则只放回母球） ── */
  if (frame.turn !== 0) {
    if (g.keepTable) {
      restoreCueAfterMissPure(balls, snap);
      const f2 = cloneFrame(frame);
      f2.turn = 0;
      f2.players[0].break = 0;
      f2.handInHand = false;       // 母球已经放回台面了，不需要再摆
      next = { ...next, frame: f2 };
      plan.keepTableUsed = true;
      plan.toast = foul ? `犯规：${foul.reason} · 母球已放回` : '这一杆没进 · 母球已放回';
      plan.game = next;
      return plan;
    }
    plan.toast = foul
      ? `犯规：${foul.reason} · 罚 ${foul.points}`
      : breakBefore > 0 ? `单杆 ${breakBefore} 分 · 重开` : '这一杆没进 · 重开';
    plan.restart = true;
    plan.game = next;             // 调用方以 restartGame() 的结果为准
    return plan;
  }

  plan.game = next;
  return plan;
}
