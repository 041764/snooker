/* 出杆评分 —— 纯函数：显式输入「出杆前摆位 + 出杆参数 + 物理结果（可选）+ 裁判 frame（可选）」，
   不读任何全局状态，同一输入必得同一分数与指标。不碰 DOM / WebGL / localStorage。

   ── 定义（与回执、界面文案一致）────────────────────────────────────────────
   目标球 T：调用方指定的 targetId；未指定时取母球第一碰到的球（result.firstContact）。

   理想线路：给定母球 C 与目标球 T，对六个袋口 P 逐一检查：
     (a) u = unit(P − T)，幽灵球 G = T − D·u 完整落在台面内（D = 球径）；
     (b) 母球到 G 的直线不被其它球挡住，且 G 不与其它球重叠；
     (c) G 不贴母球（|G − C| ≥ D），且切角 < 75°（MAX_CUT_DEG：太薄的切球不算理想线路）；
     (d) T 到 P 的直线不被其它球挡住。
     理想袋口的选定：目标球实际进袋了 → 就取它进的那个袋口（玩家显然瞄的是这个袋）；
     没进 → 取「实际出球方向（含 squirt：physics.shotDirection）与 C→G 方向夹角最小」的可行袋口
     （把玩家当作在瞄那颗最近的可行袋口；并列取 T 到袋口更近的）。
     理想线路方向 = unit(G − C)，理想切角 θ* = angle(C→G 方向, u)。
     没有任何可行袋口时记为「无理想线路」（瞄准/落点项给中性分）。

   ── 指标 ──
     aimErrorDeg        实际出球方向相对理想线路方向的带符号偏角（°，(−180, 180]）。
                        正 = 偏向理想方向的 rightOf(yaw) 一侧（与 view/rig 的「右手」同向）。
     cutErrorDeg        实际切角 θ_actual − θ*（°）。θ_actual 是出球方向与接触瞬间两球心连线
                        （幽灵球 → T）的夹角 0..180°，仅当不带库边直接先碰到 T 时计算。
                        负 = 打厚（切角比理想小，接触更厚）；正 = 打薄（切角比理想大）。
                        注意：理想是直球（θ*=0）时，往哪边偏切角都会变大 → 两侧都判「薄」，
                        这与台球术语一致（满球已是最大厚度，再偏只能变薄）。
     thickness          'on'（|cutErrorDeg| ≤ 0.1°）/ 'thick' / 'thin' / null（无法判断）。
     landingDeviationMm 目标球落点偏差（mm）：目标球进袋 → 0；否则 |sin(cutErrorDeg)| × |P − T|，
                        即目标球按实际出射角飞过袋口距离时偏离袋口中线的横向量。
     minPotPower        沿理想线路（无塞、平杆）用同一个 simulateShot 实测：
                        把 T 送进理想袋口所需的最小力度（0..1）；无解为 null。
     powerErrorPct      (power − minPotPower) / minPotPower × 100。负 = 力度不足，正 = 过大。
     potted / foul      是否进球 / 是否犯规：给了 frame 时用 applyShotResult 的完整裁判判定
                        （含贴球、自由球、手中球、D 区等）；未给 frame 时用物理结果的保守近似。

   ── 分数 0–100 = 进袋结果(50) + 瞄准(25) + 力度(15) + 落点(10) ──
     outcome : 犯规 0；目标球进袋 50；其它球进袋 40；合法触球未进 20；空杆 0
     aim     : |aimErrorDeg| ≤ 0.15° 满分 25，到 3° 线性降到 0；无理想线路给中性 12.5
     power   : e = powerErrorPct / 100
               e < 0（力度不足）       15 × clamp(1 + e, 0, 1)
               0 ≤ e ≤ 1（最小力度的 1–2 倍）满分 15
               e > 1（过大）           15 × clamp(1 − (e − 1) / 4, 0, 1)（5 倍 → 0）
               无基准（无理想线路 / 未算最小力度）给中性 7.5
     landing : 10 × clamp(1 − landingDeviationMm / 45, 0, 1)；进袋 10；无法判断给中性 5
     犯规时技术分（aim + power + landing）再 × 0.6（封顶 30）。
     grade   : S ≥ 90，A ≥ 80，B ≥ 65，C ≥ 45，其余 D。 */

import { BALL_R, HALF_L, HALF_W, POCKETS, T } from './table';
import type { BallLayout, Vec2 } from './table';
import { shotDirection, simulateShot } from './physics';
import type { Shot, ShotResult, SimulateOptions } from './physics';
import { applyShotResult, pathBlocked } from './rules';
import type { Frame } from './rules';
import { firstHit } from './preview';

export type ScoreGrade = 'S' | 'A' | 'B' | 'C' | 'D';
export type Thickness = 'on' | 'thick' | 'thin';

export interface ScoreInput {
  /** 出杆前摆位（不会被修改） */
  layout: readonly BallLayout[];
  /** 出杆参数 */
  shot: Shot;
  /** 物理结果；省略时内部用同一个 simulateShot 算（与真实出杆一致） */
  result?: ShotResult;
  /** 出杆前的 frame；给了就用 applyShotResult 的完整裁判判犯规 */
  frame?: Frame;
  /** 选中的目标球；null / 省略 → 取母球第一碰到的球 */
  targetId?: string | null;
  /** 内部 simulateShot 的物理选项（与真实出杆同档） */
  sim?: SimulateOptions;
  /** 是否用真实物理二分「进球所需最小力度」；默认 true，关掉可省 ~15 次模拟 */
  findMinPower?: boolean;
}

export interface IdealLine {
  pocketId: string;
  /** 幽灵球位置（母球撞上目标球那一刻的母球球心） */
  ghost: Vec2;
  /** 理想出球方向（单位向量） */
  dir: Vec2;
  /** 理想切角（度） */
  cutDeg: number;
  /** 目标球到袋口的距离（mm） */
  targetToPocketMm: number;
}

export interface ScoreParts {
  outcome: number;
  aim: number;
  power: number;
  landing: number;
}

export interface ShotScore {
  /** 0–100 */
  score: number;
  grade: ScoreGrade;
  targetId: string | null;
  ideal: IdealLine | null;
  /** 瞄准角度误差（°，带符号，见文件头定义） */
  aimErrorDeg: number | null;
  /** 切角误差（°，负 = 打厚，正 = 打薄） */
  cutErrorDeg: number | null;
  thickness: Thickness | null;
  /** 目标球落点偏差（mm） */
  landingDeviationMm: number | null;
  /** 进球所需最小力度（0..1） */
  minPotPower: number | null;
  /** 力度误差（%），相对 minPotPower */
  powerErrorPct: number | null;
  actualPower: number;
  firstContact: string | null;
  /** 所有进袋的球（含母球） */
  potted: string[];
  /** 目标球是否进袋 */
  targetPotted: boolean;
  pottedAny: boolean;
  foul: boolean;
  foulReason: string | null;
  foulPoints: number;
  parts: ScoreParts;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
/** 弧度归一到 (−π, π] */
const wrapRad = (a: number): number => {
  let r = a % (Math.PI * 2);
  if (r > Math.PI) r -= Math.PI * 2;
  if (r <= -Math.PI) r += Math.PI * 2;
  return r;
};
const rad2deg = (r: number): number => r * 180 / Math.PI;

/** 瞄准误差的评分阈值（度）：≤ FLOOR 满分，≥ FULL 得 0 */
export const AIM_FULL_DEG = 0.15;
export const AIM_ZERO_DEG = 3.0;
/** 落点偏差的评分阈值（mm）：0 满分，≥ 此值得 0 */
export const LANDING_ZERO_MM = 45;
/** 判定「打厚 / 打薄」的容差（度） */
export const THICKNESS_TOL_DEG = 0.1;
/** 可行袋口的最大切角（度）：比这更薄的切球不算「理想线路」 */
export const MAX_CUT_DEG = 75;
const MAX_CUT_COS = Math.cos(MAX_CUT_DEG * Math.PI / 180);

/** 打分门槛 */
export const GRADE_MIN: Readonly<Record<ScoreGrade, number>> = Object.freeze({
  S: 90, A: 80, B: 65, C: 45, D: 0,
});

export function gradeOf(score: number): ScoreGrade {
  if (score >= GRADE_MIN.S) return 'S';
  if (score >= GRADE_MIN.A) return 'A';
  if (score >= GRADE_MIN.B) return 'B';
  if (score >= GRADE_MIN.C) return 'C';
  return 'D';
}

/** 理想线路候选：G = T − D·u 的幽灵球位置把目标球送向袋口 P */
function chooseIdealLine(
  balls: readonly BallLayout[],
  cue: { x: number; z: number },
  target: BallLayout,
  actualDir: Vec2,
  pottedPocketId: string | null,
): IdealLine | null {
  const D = T.ballDiameter;
  const actualYaw = Math.atan2(actualDir.z, actualDir.x);
  const feasible: Array<IdealLine & { angDiff: number }> = [];

  for (const P of POCKETS) {
    const px = P.x - target.x, pz = P.z - target.z;
    const L = Math.hypot(px, pz);
    if (L < D) continue;
    const u = { x: px / L, z: pz / L };
    const ghost = { x: target.x - D * u.x, z: target.z - D * u.z };
    if (Math.abs(ghost.x) > HALF_L - BALL_R || Math.abs(ghost.z) > HALF_W - BALL_R) continue;   // (a)

    const gx = ghost.x - cue.x, gz = ghost.z - cue.z;
    const gd = Math.hypot(gx, gz);
    if (gd < D) continue;                                                                      // (c)
    const dir = { x: gx / gd, z: gz / gd };
    const cosCut = dir.x * u.x + dir.z * u.z;
    if (cosCut < MAX_CUT_COS) continue;                                                        // (c) 切角 < 75°

    if (pathBlocked(cue, ghost, balls, ['cue', target.id])) continue;                          // (b)
    if (pathBlocked(target, P, balls, ['cue', target.id])) continue;                           // (d)
    let overlapped = false;                                                                    // (b)
    for (const b of balls) {
      if (b.onTable === false || b.id === 'cue' || b.id === target.id) continue;
      if (Math.hypot(b.x - ghost.x, b.z - ghost.z) < D - 1e-6) { overlapped = true; break; }
    }
    if (overlapped) continue;

    const angDiff = Math.abs(wrapRad(Math.atan2(dir.z, dir.x) - actualYaw));
    const cutDeg = rad2deg(Math.acos(clamp(cosCut, -1, 1)));
    feasible.push({ pocketId: P.id, ghost, dir, cutDeg, targetToPocketMm: L, angDiff });
  }
  if (!feasible.length) return null;

  // 进袋了：用实际进的那个袋口作为理想袋口（它必然可行，否则进不了）；没进：取方向最近的那个
  const entered = pottedPocketId ? feasible.find(f => f.pocketId === pottedPocketId) : undefined;
  let best = entered ?? feasible[0];
  if (!entered) {
    for (const f of feasible) {
      if (f.angDiff < best.angDiff - 1e-9
        || (Math.abs(f.angDiff - best.angDiff) <= 1e-9 && f.targetToPocketMm < best.targetToPocketMm)) {
        best = f;
      }
    }
  }
  const { angDiff: _angDiff, ...line } = best;
  return line;
}

/** 用真实物理找「沿理想线路把目标球送进理想袋口」所需的最小力度。找不到返回 null。 */
export function findMinPotPower(
  layout: readonly BallLayout[],
  ideal: Pick<IdealLine, 'dir' | 'pocketId'>,
  targetId: string,
  sim?: SimulateOptions,
): number | null {
  const yaw = Math.atan2(ideal.dir.z, ideal.dir.x);
  const potted = (power: number): boolean => {
    const r = simulateShot(layout as BallLayout[], { yaw, power, elevation: 0, spin: { x: 0, y: 0 } }, sim);
    return r.pocketOf[targetId] === ideal.pocketId;
  };

  let lo = 0;
  let hi = -1;
  for (const p of [0.25, 0.5, 0.75, 1]) {
    if (potted(p)) { hi = p; break; }
    lo = p;
  }
  if (hi < 0) return null;

  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) / 2;
    if (potted(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** 未给 frame 时的保守犯规近似（只凭物理结果） */
function approximateFoul(result: ShotResult, targetId: string | null): boolean {
  if (result.potted.includes('cue')) return true;
  if (result.offTable.length > 0) return true;
  if (!result.firstContact) return true;
  if (targetId && result.firstContact !== targetId) return true;
  return false;
}

/** 出杆评分。见文件头对「理想线路」「指标」「分数」的完整定义。 */
export function scoreShot(input: ScoreInput): ShotScore {
  const { layout, shot } = input;
  const sim = input.sim;
  const result: ShotResult = input.result
    ?? simulateShot(layout as BallLayout[], shot, sim);
  const actualPower = clamp(shot.power ?? 0, 0, 1);
  const actualDir = shotDirection(shot);

  const onBalls = layout.filter(b => b.onTable !== false);
  const cue = onBalls.find(b => b.id === 'cue') ?? null;
  const requested = typeof input.targetId === 'string' && input.targetId ? input.targetId : null;
  const targetId = requested ?? result.firstContact ?? null;
  const target = targetId ? onBalls.find(b => b.id === targetId) ?? null : null;

  /* ── 裁判：有 frame 走完整规则，没有则近似 ── */
  let foul: boolean;
  let foulReason: string | null = null;
  let foulPoints = 0;
  if (input.frame) {
    const out = applyShotResult(input.frame, result, layout);
    const ev = out.events.find(e => e.type === 'foul');
    foul = !!ev;
    if (ev && ev.type === 'foul') { foulReason = ev.reason; foulPoints = ev.points; }
  } else {
    foul = approximateFoul(result, requested);
    if (foul) foulReason = result.potted.includes('cue') ? '母球落袋'
      : result.offTable.length ? '球掉出台面'
        : !result.firstContact ? '空杆：没碰到任何球'
          : '先碰到了非目标球';
  }

  /* ── 理想线路 ── */
  const enteredPocket = targetId && result.pocketOf[targetId] ? result.pocketOf[targetId] : null;
  const ideal = cue && target ? chooseIdealLine(onBalls, cue, target, actualDir, enteredPocket) : null;

  /* ── 瞄准误差 / 切角误差 / 厚薄 ── */
  let aimErrorDeg: number | null = null;
  let cutErrorDeg: number | null = null;
  let thickness: Thickness | null = null;
  if (ideal) {
    aimErrorDeg = rad2deg(wrapRad(Math.atan2(actualDir.z, actualDir.x) - Math.atan2(ideal.dir.z, ideal.dir.x)));
    if (cue && target) {
      const hit = firstHit(cue, actualDir, onBalls);
      if (hit.kind === 'ball' && hit.ballId === target.id) {
        const gA = { x: cue.x + actualDir.x * hit.dist, z: cue.z + actualDir.z * hit.dist };
        const nx = target.x - gA.x, nz = target.z - gA.z;
        const nl = Math.hypot(nx, nz) || 1;
        const cosActual = (actualDir.x * nx + actualDir.z * nz) / nl;
        const thetaActual = rad2deg(Math.acos(clamp(cosActual, -1, 1)));
        cutErrorDeg = thetaActual - ideal.cutDeg;
        thickness = cutErrorDeg < -THICKNESS_TOL_DEG ? 'thick'
          : cutErrorDeg > THICKNESS_TOL_DEG ? 'thin' : 'on';
      }
    }
  }

  /* ── 落点偏差 ── */
  const targetPotted = !!targetId && result.potted.includes(targetId);
  let landingDeviationMm: number | null = null;
  if (targetPotted) landingDeviationMm = 0;
  else if (cutErrorDeg != null && ideal) {
    landingDeviationMm = Math.abs(Math.sin(cutErrorDeg * Math.PI / 180)) * ideal.targetToPocketMm;
  }

  /* ── 最小力度 / 力度误差 ── */
  let minPotPower: number | null = null;
  if (ideal && targetId && input.findMinPower !== false) {
    minPotPower = findMinPotPower(layout, ideal, targetId, sim);
  }
  let powerErrorPct: number | null = null;
  if (minPotPower != null && minPotPower > 0) {
    powerErrorPct = ((actualPower - minPotPower) / minPotPower) * 100;
  }

  /* ── 计分 ── */
  const pottedAny = result.potted.some(id => id !== 'cue');
  let outcome: number;
  if (foul) outcome = 0;
  else if (targetPotted) outcome = 50;
  else if (pottedAny) outcome = 40;
  else if (result.firstContact) outcome = 20;
  else outcome = 0;

  let aim: number;
  if (aimErrorDeg == null) aim = 12.5;
  else aim = 25 * clamp(1 - (Math.abs(aimErrorDeg) - AIM_FULL_DEG) / (AIM_ZERO_DEG - AIM_FULL_DEG), 0, 1);

  let power: number;
  if (powerErrorPct == null) power = 7.5;
  else {
    const e = powerErrorPct / 100;
    if (e < 0) power = 15 * clamp(1 + e, 0, 1);
    else if (e <= 1) power = 15;
    else power = 15 * clamp(1 - (e - 1) / 4, 0, 1);
  }

  let landing: number;
  if (landingDeviationMm == null) landing = 5;
  else landing = 10 * clamp(1 - landingDeviationMm / LANDING_ZERO_MM, 0, 1);

  let total = outcome + aim + power + landing;
  if (foul) total = outcome + (aim + power + landing) * 0.6;     // 犯规：技术分打折，封顶 30
  total = clamp(total, 0, 100);
  const score = Math.round(total * 10) / 10;

  return {
    score,
    grade: gradeOf(score),
    targetId,
    ideal,
    aimErrorDeg,
    cutErrorDeg,
    thickness,
    landingDeviationMm,
    minPotPower,
    powerErrorPct,
    actualPower,
    firstContact: result.firstContact,
    potted: result.potted.slice(),
    targetPotted,
    pottedAny,
    foul,
    foulReason,
    foulPoints,
    parts: { outcome, aim, power, landing },
  };
}

export interface ScoreSummary {
  count: number;
  /** 均值（0 条时为 0） */
  mean: number;
  /** 最高分（0 条时为 0） */
  best: number;
}

/** 练习模式评分列表的汇总（纯函数） */
export function summarizeScores(scores: readonly { score: number }[]): ScoreSummary {
  if (!scores.length) return { count: 0, mean: 0, best: 0 };
  let sum = 0, best = 0;
  for (const s of scores) { sum += s.score; if (s.score > best) best = s.score; }
  return {
    count: scores.length,
    mean: Math.round((sum / scores.length) * 10) / 10,
    best: Math.round(best * 10) / 10,
  };
}
