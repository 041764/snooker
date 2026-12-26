/* ════════════════ 03 · 斯诺克裁判 ════════════════
   纯逻辑：不碰 DOM、不碰 WebGL、不读物理内部状态、不读全局状态。
   唯一入口 applyShotResult(frame, shotResult) —— 输入是“这一杆发生了什么”，
   输出新 frame 与规则事件列表。物理层不知道球是怎么滚的，裁判也不知道球是怎么飞的。

   迁移自 legacy/snooker.html 的 03 段与 09 段中属于裁判的纯函数：
   · 03 段：分值/标签、target 判定、犯规与罚分、自由球、贴球、手中球 D 区规则
   · 09 段：回点让位（respotPosition / spotFree / respotPendingColours）、Miss 判定、
     三连 Miss 判负、认输
   所有几何与回点函数都接收显式球位数组，不读全局 tableBalls；
   D 区判定复用 table.ts 的 inD（同一份尺寸常量）。 */

import { BAULK_X, BALL_R, HALF_L, SPOTS, T, inD } from './table';
import type { ColourName, Vec2 } from './table';
import type { FoulHint, ShotResult } from './physics';

export { inD };
export type { ColourName, FoulHint, Vec2, ShotResult };

/* ── 常量表 ─────────────────────────────────────────────── */

export type BallKind = 'cue' | 'red' | ColourName;

export const BALL_VALUE: Readonly<Record<BallKind, number>> = Object.freeze({
  cue: 0, red: 1, yellow: 2, green: 3, brown: 4, blue: 5, pink: 6, black: 7,
});

/** 清彩阶段的顺序 */
export const COLOUR_ORDER: readonly ColourName[] = Object.freeze([
  'yellow', 'green', 'brown', 'blue', 'pink', 'black',
] as const);

/** 让位时“找最高分空点位”的顺序（分从高到低） */
export const SPOT_PRIORITY: readonly ColourName[] = Object.freeze([
  'black', 'pink', 'blue', 'brown', 'green', 'yellow',
] as const);

/** 罚分下限：再轻的犯规也是 4 分 */
export const MIN_FOUL = 4;

export const KIND_LABEL: Readonly<Record<BallKind, string>> = Object.freeze({
  cue: '母球', red: '红球', yellow: '黄球', green: '绿球', brown: '棕球',
  blue: '蓝球', pink: '粉球', black: '黑球',
});

/* ── 类型 ───────────────────────────────────────────────── */

/** 0 = 甲（开局出杆方），1 = 乙 */
export type PlayerIndex = 0 | 1;
export type Phase = 'reds' | 'colours' | 'over';
/** 目标球三态：'red' / 'colour'（红后任意彩）/ 具体彩球（清彩阶段）；局终后为 null */
export type BallOn = 'red' | 'colour' | ColourName;

export interface Player {
  name: string;
  score: number;
  break: number;
}

export interface Frame {
  players: [Player, Player];
  turn: PlayerIndex;
  phase: Phase;
  ballOn: BallOn | null;
  redsLeft: number;
  coloursOn: ColourName[];
  /** 需要摆回点位的彩球（只记种类，如 'black'） */
  pendingRespot: string[];
  /** 下一杆从 D 区手中球开始 */
  handInHand: boolean;
  freeBall: boolean;
  /** 自由球申报（T7）：被指定当作 ball on 打的彩球 id（如 'black'）；null = 未申报（沿用旧行为） */
  freeBallNominee: string | null;
  /** 黑球决胜（T7）：平分后重摆黑球，下一杆得分或犯规即结束本局 */
  respottedBlack: boolean;
  over: boolean;
  winner: PlayerIndex | null;
}

export interface NewFrameOptions {
  a?: string;
  b?: string;
  redsLeft?: number;
}

/** 显式球位：几何判定与回点都只读这个结构，不依赖全局台面对象 */
export interface BallPosition {
  id: string;
  x: number;
  z: number;
  onTable?: boolean;
}

/* ── 规则事件 ───────────────────────────────────────────── */

export interface FoulEvent {
  type: 'foul';
  by: PlayerIndex;
  player: PlayerIndex;
  points: number;
  reason: string;
}
export interface RespotEvent {
  type: 'respot';
  ballId: string;
}
export interface TurnEvent {
  type: 'turn';
  player: PlayerIndex;
}
export interface HandInHandEvent {
  type: 'handInHand';
  player: PlayerIndex;
}
export interface FreeBallEvent {
  type: 'freeBall';
  player: PlayerIndex;
}
export interface PotEvent {
  type: 'pot';
  player: PlayerIndex;
  potted: string[];
  points: number;
  freeBall: boolean;
}
export interface FrameOverEvent {
  type: 'frameOver';
  winner: PlayerIndex;
}
/** 手动 Miss（T7）：对手/裁判判 Miss 并记一次连 Miss */
export interface MissEvent {
  type: 'miss';
  by: PlayerIndex;          // 被判 Miss 的出杆方
  player: PlayerIndex;      // 受益方（对手）
  count: number;            // 连续 Miss 次数
  manual: boolean;
}
/** 黑球决胜（T7）：平分后重摆黑球 */
export interface RespottedBlackEvent {
  type: 'respottedBlack';
  player: PlayerIndex;      // 下一杆（手中球）出杆方
}

export type RuleEvent =
  | FoulEvent
  | RespotEvent
  | TurnEvent
  | HandInHandEvent
  | FreeBallEvent
  | PotEvent
  | FrameOverEvent
  | MissEvent
  | RespottedBlackEvent;

export interface RuleOutcome {
  frame: Frame;
  events: RuleEvent[];
}

/** 球 id → 种类：'cue' | 'red' | 'yellow'…'black'。认不出返回 null。 */
export function ballKind(id: string | null | undefined): BallKind | null {
  if (!id) return null;
  if (id === 'cue') return 'cue';
  if (id === 'red' || String(id).startsWith('red-')) return 'red';
  return Object.prototype.hasOwnProperty.call(KIND_LABEL, id) ? (id as BallKind) : null;
}

export function labelOf(id: string | null | undefined): string {
  const k = ballKind(id);
  return (k ? KIND_LABEL[k] : '') || String(id);
}

export function valueOf(id: string | null | undefined): number {
  const k = ballKind(id);
  return k ? BALL_VALUE[k] || 0 : 0;
}

/** 新的一局 */
export function newFrame(opts?: NewFrameOptions): Frame {
  const o = opts || {};
  return {
    players: [
      { name: o.a || '甲', score: 0, break: 0 },
      { name: o.b || '乙', score: 0, break: 0 },
    ],
    turn: 0,
    phase: 'reds',                                  // 'reds' | 'colours' | 'over'
    ballOn: 'red',                                  // 'red' | 'colour' | 'yellow'…'black'
    redsLeft: o.redsLeft == null ? 15 : o.redsLeft,
    coloursOn: COLOUR_ORDER.slice(),
    pendingRespot: [],                              // 需要摆回点位的彩球
    handInHand: false,                              // 下一杆从 D 区手中球开始
    freeBall: false,
    freeBallNominee: null,                          // 自由球申报的彩球 id（未申报 = null）
    respottedBlack: false,                          // 平分后重摆黑球决胜
    over: false,
    winner: null,
  };
}

export function cloneFrame(f: Frame): Frame {
  return {
    ...f,
    players: [{ ...f.players[0] }, { ...f.players[1] }],
    coloursOn: f.coloursOn.slice(),
    pendingRespot: f.pendingRespot.slice(),
    // 兼容没有这些字段的旧 frame（T7 之前构造的测试对象）
    freeBallNominee: f.freeBallNominee ?? null,
    respottedBlack: f.respottedBlack ?? false,
  };
}

const otherPlayer = (p: PlayerIndex): PlayerIndex => (p === 0 ? 1 : 0);

/** 已申报的自由球（彩球 id）。不合法或未申报返回 null。
    依据 WPBSA Section 3 Rule 12（Snookered After a Foul）：被指定为 ball on 的必须是一颗彩球，
    且不能是当前真正的 ball on 本身（清彩阶段）。 */
function nomineeOf(f: Frame): string | null {
  if (!f.freeBall) return null;
  const n = f.freeBallNominee;
  if (!n) return null;
  const k = ballKind(n);
  if (!k || k === 'cue' || k === 'red') return null;
  if (f.ballOn === k) return null;
  return k;
}

/** 不考虑自由球时，某球种是不是真正的 ball on */
function realKindOn(f: Frame, k: BallKind): boolean {
  if (f.ballOn === 'red') return k === 'red';
  if (f.ballOn === 'colour') return k !== 'red';    // 红球阶段打完红后的任意彩球
  return k === f.ballOn;
}

/** 该球当前是否“目标球” */
export function isOn(f: Frame, id: string | null | undefined): boolean {
  const k = ballKind(id);
  if (!k || k === 'cue') return false;
  if (f.freeBall) {
    // 自由球（T7）：已申报时，被指定的彩球与真正的 ball on 都算目标球，其余一律不算；
    // 未申报（freeBallNominee 为空）维持旧行为 —— 这一杆任何球都算目标球（默认按先碰到的球申报）。
    const nominee = nomineeOf(f);
    if (nominee) return k === nominee || realKindOn(f, k);
    return true;
  }
  return realKindOn(f, k);
}

/* ── 自由球申报（T7） ──
   依据 WPBSA Section 3 Rule 12：
   · 犯规判 Free ball 后，下一杆球员可以指定任意一颗**彩球**作为 ball on；
   · 红球阶段：指定彩球当红球打，进袋按红球计 1 分并摆回；若同时打进红球与指定球，各计 1 分；
   · 清彩阶段：指定除当前 ball on 外的任意彩球，进袋按**真正的 ball on** 计分并摆回；
     若同时打进指定球与真正的 ball on，只计真正 ball on 的分值，指定球摆回；
   · 必须先碰指定球或真正的 ball on；打进真正的 ball on 同样有效。 */

/** 申报自由球：把 ballId 指定为这一杆的 ball on。不合法（非彩球、或清彩阶段指定 ball on 本身、
    当前不是自由球）时原样返回新 frame、不写申报。纯函数，不修改入参。 */
export function nominateFreeBall(frame: Frame, ballId: string | null | undefined): Frame {
  const f = cloneFrame(frame);
  if (!f.freeBall) return f;
  if (ballId == null) { f.freeBallNominee = null; return f; }
  const k = ballKind(ballId);
  if (!k || k === 'cue' || k === 'red') return f;
  if (f.ballOn === k) return f;
  f.freeBallNominee = k;
  return f;
}

/** 清除自由球状态（含申报）。下一杆结束后由 applyShotResult 自动调用；也可显式放弃申报。 */
export function clearFreeBall(frame: Frame): Frame {
  const f = cloneFrame(frame);
  f.freeBall = false;
  f.freeBallNominee = null;
  return f;
}

export function onLabel(f: Frame): string {
  let base: string;
  if (f.ballOn === 'red') base = '红球';
  else if (f.ballOn === 'colour') base = '任意彩球';
  else base = (f.ballOn ? KIND_LABEL[f.ballOn] : '') || String(f.ballOn);
  const nominee = nomineeOf(f);
  return nominee ? `${base}（自由球：${KIND_LABEL[nominee as BallKind]}）` : base;
}

export const lowestColourOn = (f: Frame): ColourName | null =>
  COLOUR_ORDER.find(c => f.coloursOn.includes(c)) || null;

/** 换手后重设目标球。红球阶段打完（redsLeft 归零）时进入清彩。 */
export function resetBallOn(f: Frame): void {
  if (f.redsLeft > 0) {
    f.phase = 'reds';
    f.ballOn = 'red';
    return;
  }
  if (f.phase !== 'colours') {
    f.phase = 'colours';
    f.coloursOn = COLOUR_ORDER.slice();             // 红球阶段打进的彩球都摆回了
  }
  f.ballOn = lowestColourOn(f);
}

/** 罚分基数：目标的球的分值（不包含 4 分下限，由调用方取 max）。
    自由球已申报时，红后彩球（ballOn==='colour'）按申报的彩球分值算。 */
export function onValueForFoul(f: Frame, first?: string | null): number {
  if (f.ballOn === 'red') return BALL_VALUE.red;
  if (f.ballOn === 'colour') {
    const k = ballKind(nomineeOf(f) || first);
    return k && k !== 'red' && k !== 'cue' ? BALL_VALUE[k] : 0;
  }
  return (f.ballOn && BALL_VALUE[f.ballOn]) || 0;
}

/* ── D 区与几何判定 ────────────────────────────────────── */

/** 把任意点夹到 D 区内（球心最多到 D 半径减一个球径） */
export function clampToD(x: number, z: number): Vec2 {
  let dx = Math.min(0, x - BAULK_X);              // 必须在 baulk 线后侧
  let dz = z;
  const lim = T.dRadius - BALL_R;
  const d = Math.hypot(dx, dz);
  if (d > lim && d > 1e-9) {
    dx = (dx / d) * lim;
    dz = (dz / d) * lim;
  }
  return { x: BAULK_X + dx, z: dz };
}

/** 线段 a→b 是否被某颗球挡住（球心到线段距离 < 球径就算挡住） */
export function pathBlocked(
  a: Vec2,
  b: Vec2,
  balls: readonly BallPosition[],
  ignoreIds: readonly string[],
): boolean {
  const dx = b.x - a.x, dz = b.z - a.z;
  const len2 = dx * dx + dz * dz;
  if (len2 < 1e-9) return false;
  for (const ball of balls) {
    if (ball.onTable === false) continue;
    if (ignoreIds.includes(ball.id)) continue;
    const t = ((ball.x - a.x) * dx + (ball.z - a.z) * dz) / len2;
    if (t <= 0 || t >= 1) continue;
    const px = a.x + dx * t, pz = a.z + dz * t;
    if (Math.hypot(ball.x - px, ball.z - pz) < T.ballDiameter - 1e-9) return true;
  }
  return false;
}

/** 从 cue 能不能直接打到任意一颗目标球（取中心 + 两侧擦边三条线） */
export function hasDirectPath(
  cue: Vec2 & { id?: string },
  balls: readonly BallPosition[],
  isTarget: (id: string) => boolean,
): boolean {
  const side = BALL_R * 0.92;
  for (const b of balls) {
    if (b.onTable === false || !isTarget(b.id)) continue;
    const dx = b.x - cue.x, dz = b.z - cue.z;
    const len = Math.hypot(dx, dz) || 1;
    const px = (-dz / len) * side, pz = (dx / len) * side;
    const aims = [
      { x: b.x, z: b.z },
      { x: b.x + px, z: b.z + pz },
      { x: b.x - px, z: b.z - pz },
    ];
    if (aims.some(a => !pathBlocked(cue, a, balls, [cue.id || 'cue', b.id]))) return true;
  }
  return false;
}

/** 母球是否被完全遮挡（自由球的判定） */
export function isSnookered(
  f: Frame,
  cue: BallPosition | null | undefined,
  balls: readonly BallPosition[],
): boolean {
  if (!cue) return false;
  // 台上如果没有目标球（理论上不该发生），不能判成“被遮挡”，否则每次犯规都白送自由球
  const anyTarget = balls.some(b => b.onTable !== false && isOn(f, b.id));
  if (!anyTarget) return false;
  return !hasDirectPath(cue, balls, id => isOn(f, id));
}

/** 母球与台面上哪些球相贴（球心距 = 球径，容差 ±0.6mm）。
    依据 WPBSA Section 3 Rule 8（Touching Ball）：要区分贴的是不是目标球 ——
    · on：贴着的是目标球 → 把母球打走（不推动它）即视为已先碰到该目标球，无须再碰别的球；
    · off：贴着的不是目标球 → 不算碰到目标球，必须把母球打走（不推动它）并先碰到目标球；
      该球若被推动即构成推杆犯规（按涉及球最高分罚）。 */
export function touchingBalls(
  layout: readonly BallPosition[] | null | undefined,
  f: Frame,
): { on: string[]; off: string[] } {
  const on: string[] = [];
  const off: string[] = [];
  if (!layout) return { on, off };
  const cue = layout.find(b => b.id === 'cue');
  if (!cue) return { on, off };
  for (const b of layout) {
    if (b.id === 'cue' || b.onTable === false) continue;
    if (Math.abs(Math.hypot(b.x - cue.x, b.z - cue.z) - T.ballDiameter) > 0.6) continue;
    if (isOn(f, b.id)) on.push(b.id);
    else off.push(b.id);
  }
  return { on, off };
}

/** 母球是否与某颗目标球相贴（球心距 = 球径）。返回那颗球的 id。 */
export function touchingBallOn(
  layout: readonly BallPosition[] | null | undefined,
  f: Frame,
): string | null {
  return touchingBalls(layout, f).on[0] || null;
}

/* ── 回点让位（纯数据，不读全局台面） ── */

/** 这颗位置能不能放（不与其他在台球重叠） */
export function spotFree(
  x: number,
  z: number,
  occupied: readonly BallPosition[],
  ignoreId?: string,
): boolean {
  const D = T.ballDiameter;
  return occupied.every(b => (
    b.id === ignoreId || b.onTable === false
      ? true
      : Math.hypot(b.x - x, b.z - z) >= D - 1e-9
  ));
}

/** 彩球该摆回哪 —— 官方三段式：
    ① 自己的点位（空的话）
    ② 分值最高的空点位（黑 → 粉 → 蓝 → 棕 → 绿 → 黄）
    ③ 自己点位与**顶库**（+x，黑球那一端）连线上的最近空位，一路贴库也要放
    occupied 是场上占位的显式球位数组；ignoreId 可排除正在摆回的那颗球自己。 */
export function respotPosition(
  kind: string,
  occupied: readonly BallPosition[],
  ignoreId?: string,
): Vec2 | null {
  const own = (SPOTS as Readonly<Record<string, Vec2>>)[kind];
  if (!own) return null;

  // ① 自己的点位
  if (spotFree(own.x, own.z, occupied, ignoreId)) return { x: own.x, z: own.z };

  // ② 最高分空点位（自己那个已经被占，跳过）
  for (const other of SPOT_PRIORITY) {
    if (other === kind) continue;
    const s = SPOTS[other];
    if (spotFree(s.x, s.z, occupied, ignoreId)) return { x: s.x, z: s.z };
  }

  // ③ 从自己的点向顶库方向逐毫米找最近空位
  const maxX = HALF_L - BALL_R;
  for (let d = 1; own.x + d <= maxX; d += 1) {
    if (spotFree(own.x + d, own.z, occupied, ignoreId)) return { x: own.x + d, z: own.z };
  }
  return { x: maxX, z: own.z };             // 全都占着就贴库
}

/** 把裁判标为“待重摆”的彩球摆回台面（纯数据版：返回新 frame 与新球位，不修改入参） */
export function respotPendingColours(
  frame: Frame,
  balls: readonly BallPosition[],
): { frame: Frame; balls: BallPosition[] } {
  const f = cloneFrame(frame);
  const next = balls.map(b => ({ ...b }));
  const pending = f.pendingRespot.slice();
  if (!pending.length) return { frame: f, balls: next };
  for (const kind of pending) {
    const ball = next.find(b => b.id === kind);
    if (!ball) continue;
    const p = respotPosition(kind, next, ball.id);
    if (!p) continue;
    ball.x = p.x;
    ball.z = p.z;
    ball.onTable = true;
  }
  f.pendingRespot = [];
  return { frame: f, balls: next };
}

/* ── Miss 与认输（纯 frame 版本） ── */

/** Miss 的唯一判据：空杆 **且** 出杆前本来就有无遮挡的直线通路。
    如果本来就被完全遮挡，那是“做成了斯诺克”，不算 Miss。纯函数。 */
export function isMissShot(
  frameBefore: Frame,
  res: ShotResult | null | undefined,
  layout?: readonly BallPosition[] | null,
): boolean {
  if (!res || res.firstContact) return false;
  if (!layout) return false;
  const cue = layout.find(b => b.id === 'cue');
  if (!cue) return false;
  // 贴球时把母球打走 = 已经碰到那颗球，不算空杆 / Miss
  if (touchingBallOn(layout, frameBefore)) return false;
  return hasDirectPath(cue, layout, id => isOn(frameBefore, id));
}

export interface MissOutcome {
  frame: Frame;
  missCounts: [number, number];
  miss: boolean;
  frameOver: boolean;
}

/** 三连 Miss：把 frame 置为对手胜（供 updateMissCounts 与手动 Miss 复用） */
function forfeitOnThirdMiss(frameAfter: Frame, offender: PlayerIndex): Frame {
  const f = cloneFrame(frameAfter);
  f.over = true;
  f.phase = 'over';
  f.winner = otherPlayer(offender);
  return f;
}

/**
 * 连续 Miss 计数与三连判负（对应 legacy onShotSettled 中的 Miss 段）：
 * · 空杆 + 出杆前有直线通路 → offender 计数 +1；
 * · 第三次 Miss → 本局结束，对手（1 - offender）胜；
 * · 碰到球（firstContact 非空）→ offender 的连续计数清零。
 * T7：第 6 个参数 manual 为 true 时按“手动判 Miss”计数（判据 isManualMissEligible：未先碰到 ball on，
 * 不受直线通路限制）；省略时仍是原来的机械判定 isMissShot，向后兼容。
 * 不修改传入的 frame 与 missCounts；未判负时原样返回 frameAfter。
 */
export function updateMissCounts(
  frameBefore: Frame,
  frameAfter: Frame,
  res: ShotResult | null | undefined,
  layout: readonly BallPosition[] | null | undefined,
  missCounts: readonly [number, number],
  manual = false,
): MissOutcome {
  const offender = frameBefore.turn;
  const counts: [number, number] = [missCounts[0] || 0, missCounts[1] || 0];
  const miss = manual ? isManualMissEligible(frameBefore, res, layout) : isMissShot(frameBefore, res, layout);
  if (miss) {
    counts[offender] = (counts[offender] || 0) + 1;
    if (counts[offender] >= 3) {
      return { frame: forfeitOnThirdMiss(frameAfter, offender), missCounts: counts, miss, frameOver: true };
    }
  } else if (res && res.firstContact) {
    counts[offender] = 0;                    // 碰到了球，连击计数归零
  }
  return { frame: frameAfter, missCounts: counts, miss, frameOver: false };
}

/**
 * 手动判 Miss 的适用条件（T7）。依据 WPBSA Section 3 Rule 14（Foul and a Miss）：
 * 裁判认为出杆方没有尽最大努力先碰到 ball on 时，可判 Foul and a Miss。
 * 机械 Miss（isMissShot）只覆盖「空杆 + 本来有直线通路」；实际比赛里即使本来就被做成了斯诺克
 * （没有直线通路），出杆方没碰到 ball on（空杆或先碰错球）时，对手/裁判仍可手动判 Miss。
 * 这里给出的纯数据条件：
 *   · 本局未结束，且这一杆是合法输入；
 *   · 出杆方没有先碰到任何 ball on（firstContact 为空或不是 isOn 的球）；
 *   · 若母球贴着目标球（touching ball），把母球打走视为已碰到目标球 → 不可判 Miss。
 * 不算“未触碰 ball on”的情形：已按机械规则判 Miss 的也算（调用方可以照常判）。
 */
export function isManualMissEligible(
  frameBefore: Frame,
  res: ShotResult | null | undefined,
  layout?: readonly BallPosition[] | null,
): boolean {
  if (!res || frameBefore.over || frameBefore.phase === 'over') return false;
  const first = res.firstContact || null;
  if (first && isOn(frameBefore, first)) return false;
  if (!first && touchingBallOn(layout, frameBefore)) return false;
  return true;
}

export interface MissChoices {
  /** 「自己打」：合法进球后由对手接手，frame 已是犯规结算后的结果（换手、罚分、手中球/目标球） */
  playOn: Frame;
  /** 「让他从原位重打」：只还原 frame（罚分保留，由 offender 重打）；台面球位由调用方用出杆前快照还原 */
  replay: Frame;
}

export interface ManualMissOutcome extends RuleOutcome {
  /** 这一杆是否符合手动判 Miss 的条件 */
  eligible: boolean;
  /** 是否实际判了 Miss（符合条件且这一杆不合法/未碰到目标球 → 判 Miss） */
  miss: boolean;
  /** 被判 Miss 的出杆方（出杆前的 turn） */
  offender: PlayerIndex;
  /** 调用方传入 missCounts 时返回更新后的连 Miss 计数；否则为 null */
  missCounts: [number, number] | null;
  /** 是否因三连 Miss 判负（或本局原本已结束） */
  frameOver: boolean;
  /** Miss 判定后的选择数据（仅 when miss && !frameOver 提供） */
  choice: MissChoices | null;
}

/**
 * 手动判 Miss（T7）：把这一杆按「Foul and a Miss」结算。
 *   1. 用 applyShotResult 得到犯规结算（罚分、换手、重摆等）；
 *   2. 若 isManualMissEligible 为真，则这一杆判 Miss，追加一条 { type:'miss' } 事件；
 *   3. 若传入 opts.missCounts，则沿用 updateMissCounts(..., manual=true) 累加连 Miss，
 *      第三次 Miss → 本局结束、对手胜；
 *   4. 返回「从原位重打」/「自己打」两种选择的 frame（choice），
 *      「从原位重打」复用 replayFrameAfterMiss。
 * 不符合条件时原样按普通犯规（或普通击球）返回，eligible=false、miss=false。
 * 不修改入参 frame。
 */
export function applyManualMiss(
  frame: Frame,
  res: ShotResult | null | undefined,
  layout?: readonly BallPosition[] | null,
  opts?: { missCounts?: readonly [number, number] },
): ManualMissOutcome {
  const before = cloneFrame(frame);
  const offender = before.turn;
  const base = applyShotResult(before, res, layout);
  const eligible = isManualMissEligible(before, res, layout);
  const events = base.events.slice();
  let outFrame = base.frame;
  let missCounts: [number, number] | null = null;
  let frameOver = outFrame.over;

  // 本局已结束（含这一杆把黑球打完）时不能判 Miss
  if (!eligible) {
    return { frame: outFrame, events, eligible: false, miss: false, offender, missCounts, frameOver, choice: null };
  }

  // 判 Miss：追加 miss 事件（放在犯规事件之后、frameOver 之前 —— 顺序对调用方只是可读性）
  const missEvIndex = events.findIndex(e => e.type === 'frameOver');
  let count = 0;
  if (opts && opts.missCounts) {
    const m = updateMissCounts(before, outFrame, res, layout, opts.missCounts, true);
    outFrame = m.frame;
    missCounts = m.missCounts;
    frameOver = m.frameOver;
    count = m.missCounts[offender] || 0;
  }
  const missEvent: MissEvent = {
    type: 'miss', by: offender, player: otherPlayer(offender), count, manual: true,
  };
  // 有 frameOver 事件时插在它前面，保持「局终事件在最后」的既有顺序
  if (missEvIndex >= 0) events.splice(missEvIndex, 0, missEvent);
  else events.push(missEvent);

  if (frameOver && !events.some(e => e.type === 'frameOver')) {
    events.push({ type: 'frameOver', winner: otherPlayer(offender) });
  }

  const choice: MissChoices | null = frameOver ? null : {
    playOn: cloneFrame(outFrame),
    replay: replayFrameAfterMiss(before, outFrame, offender),
  };
  return { frame: outFrame, events, eligible: true, miss: true, offender, missCounts, frameOver, choice };
}

/**
 * 对手选择“让他重打”：frame 回到出杆前，但本杆罚分保留、由 offender 重打。
 * （台面球位还原属于会话层；这里只还原 frame。）
 * T7：按 WPBSA Section 3 Rule 12（Snookered After a Foul），被要求重打的球员「不再获得自由球」，
 * 所以自由球状态与申报一并清除，即使快照上原本带着 freeBall。
 */
export function replayFrameAfterMiss(
  snapshotFrame: Frame,
  currentFrame: Frame,
  offender: PlayerIndex,
): Frame {
  const f = cloneFrame(snapshotFrame);
  const scores = currentFrame.players.map(p => p.score);
  f.turn = offender;
  f.handInHand = false;
  f.freeBall = false;
  f.freeBallNominee = null;
  f.players.forEach((p, i) => { p.score = scores[i]; p.break = 0; });
  return f;
}

/** 认输：当前球员认输，对手赢下本局；本局已结束返回 null。不修改传入对象。 */
export function concede(frame: Frame): Frame | null {
  if (frame.over) return null;
  const f = cloneFrame(frame);
  f.over = true;
  f.phase = 'over';
  f.winner = otherPlayer(frame.turn);
  return f;
}

/* ── 裁判唯一入口 ──
   frame: 旧状态（不会被修改）
   res:   物理层产出的 ShotResult（见 SPEC 的“核心接缝”）
   layout: 可选，出杆前的球位 [{ id, x, z, onTable }]。没有它就不判贴球与手中球方向。 */

/** 把 ShotResult 归一化成裁判事实，把物理层的字段都读进来。
    · firstContact / potted / offTable / finalPositions 直接参与判罚；
    · cushionContacts 是 ShotResult 契约的一部分，一并读入；斯诺克没有“碰球后必须吃库”
      的条款（那是美式规则），所以它不参与判罚；
    · foulHints（T7，可选）与 events 里的 doubleHit / pushStroke 事件用于推杆/连击判罚；
      旧 ShotResult 没有这些字段时按“没有推杆/连击”处理（向后兼容）。 */
interface ShotFacts {
  first: string | null;
  cuePotted: boolean;
  balls: string[];
  offTable: string[];
  finalPositions: Record<string, Vec2> | null;
  cushionContacts: string[];
  foulHints: FoulHint[];
}

/** 从 res.foulHints 与 res.events 中收集推杆 / 连击提示（去重、保持 doubleHit → pushStroke 的稳定顺序） */
function foulHintsOf(res: ShotResult | null | undefined): FoulHint[] {
  const out: FoulHint[] = [];
  const add = (h: unknown): void => {
    if ((h === 'doubleHit' || h === 'pushStroke') && !out.includes(h)) out.push(h);
  };
  for (const h of res?.foulHints || []) add(h);
  for (const ev of res?.events || []) if (ev && typeof ev.kind === 'string') add(ev.kind);
  return out;
}

const FOUL_HINT_LABEL: Readonly<Record<FoulHint, string>> = Object.freeze({
  doubleHit: '连击（杆头二次碰母球）',
  pushStroke: '推杆（杆头推着母球走）',
});

function shotFacts(res: ShotResult | null | undefined): ShotFacts {
  const pottedIn: string[] = (res?.potted || []).slice();
  return {
    first: res?.firstContact || null,
    cuePotted: pottedIn.includes('cue'),
    balls: pottedIn.filter(id => id !== 'cue'),
    offTable: (res?.offTable || []).slice(),
    finalPositions: res?.finalPositions || null,
    cushionContacts: (res?.cushionContacts || []).slice(),
    foulHints: foulHintsOf(res),
  };
}

function foulPenalty(
  f: Frame,
  effectiveFirst: string | null,
  balls: readonly string[],
  offTable: readonly string[],
): number {
  let penalty = Math.max(MIN_FOUL, onValueForFoul(f, effectiveFirst));
  if (effectiveFirst && !isOn(f, effectiveFirst)) penalty = Math.max(penalty, valueOf(effectiveFirst));
  for (const id of balls) if (!isOn(f, id)) penalty = Math.max(penalty, valueOf(id));
  for (const id of offTable) penalty = Math.max(penalty, valueOf(id));
  return penalty;
}

/** 记一颗彩球待重摆（去重 + 事件） */
function markRespot(f: Frame, events: RuleEvent[], kind: string): void {
  if (!kind) return;
  if (f.pendingRespot.includes(kind)) return;
  f.pendingRespot.push(kind);
  events.push({ type: 'respot', ballId: kind });
}

/**
 * 清彩阶段一颗彩球合法进袋后的推进：从 coloursOn 移除，决定下一颗或局终。
 * 黑球决胜（WPBSA Section 3 Rule 4）：最后一颗黑球落袋后若双方比分相等，
 * 重摆黑球、对手手中球、下一杆得分或犯规即结束本局（respottedBlack = true）。
 */
function advanceColoursAfterPot(
  f: Frame,
  from: PlayerIndex,
  pottedKind: ColourName,
  events: RuleEvent[],
): void {
  f.coloursOn = f.coloursOn.filter(c => c !== pottedKind);
  f.ballOn = lowestColourOn(f);
  if (f.ballOn) return;
  if (!f.respottedBlack && f.players[0].score === f.players[1].score) {
    f.phase = 'colours';
    f.coloursOn = ['black'];
    f.ballOn = 'black';
    f.respottedBlack = true;
    f.handInHand = true;
    f.turn = otherPlayer(from);
    markRespot(f, events, 'black');
    events.push({ type: 'turn', player: f.turn });
    events.push({ type: 'handInHand', player: f.turn });
    events.push({ type: 'respottedBlack', player: f.turn });
    return;
  }
  f.phase = 'over';
  f.over = true;
  f.winner = from;
  events.push({ type: 'frameOver', winner: from });
}

export function applyShotResult(
  frame: Frame,
  res: ShotResult | null | undefined,
  layout?: readonly BallPosition[] | null,
): RuleOutcome {
  const f = cloneFrame(frame);
  const events: RuleEvent[] = [];
  const from = f.turn;
  const me = f.players[f.turn];
  const you = f.players[otherPlayer(f.turn)];

  const { first, cuePotted, balls, offTable, finalPositions, foulHints } = shotFacts(res);

  const wasHandInHand = f.handInHand;
  // 贴球（T7，WPBSA Section 3 Rule 8）：区分贴的是目标球（on）还是非目标球（off）
  const touch = touchingBalls(layout, f);
  const touchingOn = touch.on[0] || null;
  const movedTouchingOn = !!touchingOn && first === touchingOn;
  const movedTouchingOff = touch.off.find(id => first === id) || null;

  /* 贴目标球：把母球打走（不推动它）即视为已先碰到那颗目标球 —— 即使此后什么都没碰到也不算空杆；
     推动它就是推杆犯规（WPBSA Section 3 Rule 8 / Rule 14）。
     贴非目标球：不算已碰到目标球；把母球打走并先碰到目标球才合法，推动相贴的非目标球即推杆犯规。 */
  const effectiveFirst = first || touchingOn;
  f.handInHand = false;                                 // 手中球只管一杆
  // 注意：f.freeBall 不能在这里清 —— 它管的就是**这一杆**，清得太早就白给了。
  const wasFreeBall = f.freeBall;
  const nominee = nomineeOf(f);                         // 已申报的自由球（彩球 id）或 null

  /* ── 1. 判犯规 ── */
  let reason: string | null = null;

  if (cuePotted) reason = '母球落袋';
  else if (offTable.length) reason = `${labelOf(offTable[0])}掉出台面`;
  else if (movedTouchingOn) reason = `贴球时推动了${labelOf(touchingOn)}`;
  else if (movedTouchingOff) reason = `贴球时推动了${labelOf(movedTouchingOff)}（贴的不是目标球）`;
  else if (foulHints.length) reason = FOUL_HINT_LABEL[foulHints[0]];
  else if (!effectiveFirst) reason = '空杆：没碰到任何球';
  else if (wasHandInHand && layout && first) {
    const fb = layout.find(b => b.id === first);
    if (fb && inD(fb.x, fb.z)) reason = `手中球时不能直接打 D 区内的${labelOf(first)}`;
  }

  // 下面两条必须**独立**检查，不能挂在 else 链上：
  // 手里有球时的那条分支一旦被走进，就可能把“打进非目标球”整个跳过。
  if (!reason && effectiveFirst && !isOn(f, effectiveFirst)) {
    reason = `先碰到${labelOf(effectiveFirst)}（目标是${onLabel(f)}）`;
  }
  if (!reason) {
    const bad = balls.find(id => !isOn(f, id));
    if (bad) reason = `打进${labelOf(bad)}（目标是${onLabel(f)}）`;
  }

  if (reason) {
    let penalty = foulPenalty(f, effectiveFirst, balls, offTable);
    // 自由球申报的彩球若参与犯规（先碰错的不是指定球/真 ball on，或进袋），按它的分值罚
    // （WPBSA Section 3 Rule 12：罚分取 ball on、涉及球或 4 分中最高者）
    if (wasFreeBall && nominee) {
      const involved = [effectiveFirst, ...balls, ...offTable]
        .filter(id => !!id && ballKind(id) === nominee)
        .map(id => valueOf(id));
      if (involved.length) penalty = Math.max(penalty, ...involved);
    }

    you.score += penalty;
    me.break = 0;
    f.turn = otherPlayer(f.turn);
    f.handInHand = cuePotted || offTable.includes('cue');
    f.freeBall = false;                                 // 本杆自由球结束，申报一并作废
    f.freeBallNominee = null;

    // 犯规那杆打进的球不得分：红球留在袋里，彩球摆回
    for (const id of balls) {
      const k = ballKind(id);
      if (k === 'red') f.redsLeft = Math.max(0, f.redsLeft - 1);
      else if (k) markRespot(f, events, k);
    }

    // 击飞出台的球（WPBSA 规则 7 / 3(i)）：
    //   彩球必须在下一杆前摆回；红球不摆回，但计数要跟着减，否则台面与计数会漂移。
    //   以前这里只算了罚分，导致彩球永远消失、目标球不在台上 —— 于是每杆都判“被遮挡”，
    //   清彩阶段无限送自由球（用户实测报的就是这个）。
    for (const id of offTable) {
      const k = ballKind(id);
      if (!k) continue;
      if (k === 'cue') { f.handInHand = true; continue; }
      if (k === 'red') f.redsLeft = Math.max(0, f.redsLeft - 1);
      else markRespot(f, events, k);
    }

    events.unshift({ type: 'foul', by: from, player: f.turn, points: penalty, reason });
    resetBallOn(f);

    // 黑球决胜（T7）：重摆黑球阶段一旦犯规，对手得分并直接赢下本局（WPBSA Section 3 Rule 4）
    if (f.respottedBlack) {
      f.over = true;
      f.phase = 'over';
      f.winner = f.turn;
      events.push({ type: 'turn', player: f.turn });
      events.push({ type: 'frameOver', winner: f.turn });
      return { frame: f, events };
    }

    // 自由球：犯规后母球被完全遮挡、且手里也没有球
    const cueFinal = !cuePotted && finalPositions ? finalPositions.cue : null;
    if (cueFinal && finalPositions) {
      const fp = finalPositions;
      const at: BallPosition[] = Object.keys(fp).map(id => ({
        id, x: fp[id].x, z: fp[id].z, onTable: true,
      }));
      if (isSnookered(f, { id: 'cue', x: cueFinal.x, z: cueFinal.z }, at)) {
        f.freeBall = true;
        events.push({ type: 'freeBall', player: f.turn });
      }
    }

    // 黑球决胜（T7）：最后一颗黑球犯规后比分相等 → 重摆黑球，由对手手中球开始（WPBSA Section 3 Rule 4）
    if (!f.freeBall && f.phase === 'colours' && f.ballOn === 'black'
      && f.coloursOn.length === 1 && f.players[0].score === f.players[1].score) {
      f.respottedBlack = true;
      f.handInHand = true;
      markRespot(f, events, 'black');
      events.push({ type: 'turn', player: f.turn });
      events.push({ type: 'handInHand', player: f.turn });
      events.push({ type: 'respottedBlack', player: f.turn });
      return { frame: f, events };
    }

    events.push({ type: 'turn', player: f.turn });
    if (f.handInHand) events.push({ type: 'handInHand', player: f.turn });
    return { frame: f, events };
  }

  /* ── 2. 不犯规，但没打进任何球 ── */
  if (balls.length === 0) {
    me.break = 0;
    f.turn = otherPlayer(f.turn);
    f.freeBall = false;
    f.freeBallNominee = null;
    events.push({ type: 'turn', player: f.turn });
    resetBallOn(f);
    return { frame: f, events };
  }

  /* ── 3. 合法进球（含自由球申报）──
     依据 WPBSA Section 3 Rule 12（Snookered After a Foul）： */
  if (wasFreeBall && nominee) {
    const nk = nominee as ColourName;
    const redsPottedN = balls.filter(id => ballKind(id) === 'red').length;
    let scored = 0;

    if (f.ballOn === 'red') {
      // 红球阶段：指定彩球当红球打，进袋按红球计 1 分并摆回；红球与指定球同时进袋各计 1 分
      scored = balls.length;
      me.score += scored;
      me.break += scored;
      events.push({ type: 'pot', player: from, potted: balls.slice(), points: scored, freeBall: true });
      if (balls.some(id => ballKind(id) === nk)) markRespot(f, events, nk);
      f.redsLeft = Math.max(0, f.redsLeft - redsPottedN);   // 红球离台，计数跟着减
      f.ballOn = 'colour';
    } else if (f.ballOn === 'colour') {
      // 红后任意彩（理论上只由手工 frame 进入）：各彩球按自身分值计，进袋彩球全部摆回
      scored = balls.reduce((sum, id) => sum + valueOf(id), 0);
      me.score += scored;
      me.break += scored;
      events.push({ type: 'pot', player: from, potted: balls.slice(), points: scored, freeBall: true });
      for (const id of balls) {
        const k = ballKind(id);
        if (k && k !== 'red') markRespot(f, events, k);
      }
      if (f.redsLeft > 0) f.ballOn = 'red';
      else resetBallOn(f);
    } else {
      // 清彩阶段：指定球进袋按真正的 ball on 分值计分并摆回；真 ball on 进袋有效并从序列移除；
      // 两者同时进袋只计真 ball on 一次的分值，指定球摆回。
      const realOn = f.ballOn as ColourName;
      const realPotted = balls.some(id => ballKind(id) === realOn);
      const nomineePotted = balls.some(id => ballKind(id) === nk);
      scored = BALL_VALUE[realOn];
      me.score += scored;
      me.break += scored;
      events.push({ type: 'pot', player: from, potted: balls.slice(), points: scored, freeBall: true });
      if (nomineePotted) markRespot(f, events, nk);
      if (realPotted) advanceColoursAfterPot(f, from, realOn, events);
    }
    f.freeBall = false;
    f.freeBallNominee = null;
    return { frame: f, events };
  }

  const scored = balls.reduce((sum, id) => sum + (wasFreeBall ? onValueForFoul(f, id) : valueOf(id)), 0);
  me.score += scored;
  me.break += scored;
  events.push({ type: 'pot', player: from, potted: balls.slice(), points: scored, freeBall: wasFreeBall });

  if (wasFreeBall) {
    // 未申报的自由球：维持旧行为（任何球都算目标球、按 ball on 计分）
    const realOn = f.ballOn === 'colour' ? null : f.ballOn;
    for (const id of balls) {
      const k = ballKind(id);
      if (k !== 'red' && k !== realOn) {
        if (k) markRespot(f, events, k);
      }
    }
    // 打进的红球照样离台，计数必须跟着走，否则台面红球数与 redsLeft 会漂移
    const redsPotted2 = balls.filter(id => ballKind(id) === 'red').length;
    f.redsLeft = Math.max(0, f.redsLeft - redsPotted2);

    if (f.ballOn === 'red') f.ballOn = 'colour';
    else if (f.ballOn === 'colour') {
      if (f.redsLeft > 0) f.ballOn = 'red';
      else resetBallOn(f);
    } else {
      // 清彩阶段：只有**真正的目标球**被进袋才从序列里移除；
      // 自由球打进的别颗球已经摆回，球 on 保持不变。
      const realPotted = balls.some(id => ballKind(id) === f.ballOn);
      if (realPotted) advanceColoursAfterPot(f, from, f.ballOn as ColourName, events);
    }
    f.freeBall = false;
    f.freeBallNominee = null;
    return { frame: f, events };
  }

  const redsPotted = balls.filter(id => ballKind(id) === 'red').length;
  const coloursPotted = balls.filter(id => ballKind(id) !== 'red');

  if (f.ballOn === 'red') {
    f.redsLeft = Math.max(0, f.redsLeft - redsPotted);
    f.ballOn = 'colour';                           // 下一杆打任意彩球
  } else if (f.ballOn === 'colour') {
    for (const id of coloursPotted) {               // 彩球摆回
      const k = ballKind(id);
      if (!k) continue;
      markRespot(f, events, k);
    }
    if (f.redsLeft > 0) f.ballOn = 'red';
    else resetBallOn(f);                           // 最后一颗红后面那颗彩球 → 进清彩
  } else {
    // 清彩阶段：合法进袋的只能是 ball on；打进后继续打下一颗，不换手（由上面 branch 外的 turn 不变保证）
    const onKind = f.ballOn as ColourName;
    if (coloursPotted.some(id => ballKind(id) === onKind)) {
      advanceColoursAfterPot(f, from, onKind, events);
    }
  }

  f.freeBall = false;
  f.freeBallNominee = null;
  return { frame: f, events };
}
