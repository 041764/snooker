/* ════════════════ 04 · AI 四档对手 ════════════════
   纯决策：输入台面球位 + 规则 frame + 档位，输出出杆参数 Shot（yaw / power / elevation / spin）。
   零 DOM、零渲染、零 Node API，浏览器与 Node 离线模拟共用同一份实现（D2 / D5）。

   决策流程（四档共用骨架，靠「候选数 / 修正精度 / 走位评估 / 误差」区分档位）：
   1. 候选枚举：对每颗球 on（isOn，含自由球申报）与每个袋口算理论进球线（ghost ball、
      切角、距离、遮挡）。
   2. 瞄准求解：用精简的「母球单球积分」预测首碰与目标球出射方向（比整杆 simulateShot 快 ~30 倍），
      割线法把出射方向校正到袋口中心；再据此估算所需力度。
   3. 真实物理试算：对少量 top-K 候选调 simulateShot，并用 applyShotResult 做 dry run 判犯规 / 进球；
      进阶与职业档再加走位评分（下一杆是否有好球、母球是否靠近高分点位）。
   4. 无合理进球时打安全球：试算若干薄贴 / 低力接触球 on 的线路，选不犯规且不给对手留机会的。
   5. 误差：入门 / 业余 / 进阶按可注入的带种子 PRNG 加瞄准与力度误差；缺省种子由输入状态散列而来，
      保证「同一输入必出同一结果」。职业档不引入随机误差。

   返回值可以带 nomination（自由球申报球 id）与 aimNote（说明），调用方若看到 nomination，
   应先对 frame 调 nominateFreeBall(frame, nomination) 再交给 applyShotResult。 */

import {
  BALL_R,
  BAULK_X,
  HALF_L,
  HALF_W,
  POCKETS,
  SPOTS,
  T,
} from './table';
import type { BallLayout, Vec2 } from './table';
import {
  PHYS,
  initBody,
  integrateBall,
  resolveBallPair,
  resolveCushions,
  simulateShot,
  squirtAngle,
  strikeCue,
} from './physics';
import type { Shot, ShotResult } from './physics';
import {
  applyShotResult,
  clampToD,
  hasDirectPath,
  isOn,
  nominateFreeBall,
  respotPendingColours,
  spotFree,
  touchingBallOn,
  valueOf,
} from './rules';
import type { Frame } from './rules';

/* ── 档位 ───────────────────────────────────────────────── */

export type AiLevel = 'beginner' | 'amateur' | 'advanced' | 'pro';

export interface AiLevelInfo {
  readonly id: AiLevel;
  readonly label: string;
  /** 档位强度（0 最弱，3 最强） */
  readonly rank: number;
}

export const AI_LEVELS: readonly AiLevelInfo[] = Object.freeze([
  Object.freeze({ id: 'beginner', label: '入门', rank: 0 }),
  Object.freeze({ id: 'amateur', label: '业余', rank: 1 }),
  Object.freeze({ id: 'advanced', label: '进阶', rank: 2 }),
  Object.freeze({ id: 'pro', label: '职业', rank: 3 }),
] as const);

export function aiLevelInfo(level: AiLevel): AiLevelInfo {
  return AI_LEVELS.find(l => l.id === level) || AI_LEVELS[0];
}

export interface AiState {
  /** 当前台面球位（不会被修改） */
  balls: readonly BallLayout[];
  /** 当前规则状态（不会被修改；自由球/手中球都按 frame 字段处理） */
  frame: Frame;
  /** 可选的随机种子或 PRNG；省略时由输入状态散列出确定性的种子 */
  rng?: number | (() => number);
}

/** AI 的输出：Shot 加上两个可选说明字段（不影响纯函数契约） */
export interface AiShot extends Shot {
  /** 自由球申报：本杆指定的彩球 id（调用方应对 frame 做 nominateFreeBall） */
  nomination?: string | null;
  /** 决策说明（给 UI 展示用） */
  aimNote?: string;
  /** 开球/手中球时 AI 期望母球所在的位置（调用方若接受此位置，应先落位再出杆） */
  placement?: { x: number; z: number };
}

/* ── 可注入的带种子 PRNG（mulberry32） ─────────────────── */

export type Prng = () => number;

export function makeRng(seed: number): Prng {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 由状态与档位散列出确定性种子（FNV-1a 风格） */
function hashState(state: AiState, level: AiLevel): number {
  let h = 0x811c9dc5;
  const mix = (n: number): void => {
    h ^= Math.round(n * 1000) | 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  };
  for (const b of state.balls) {
    for (let i = 0; i < b.id.length; i++) {
      h ^= b.id.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    mix(b.x); mix(b.z); mix(b.onTable === false ? 1 : 0);
  }
  const f = state.frame;
  mix(f.turn); mix(f.redsLeft); mix(f.handInHand ? 1 : 0); mix(f.freeBall ? 1 : 0);
  mix(f.phase === 'reds' ? 1 : f.phase === 'colours' ? 2 : 3);
  if (f.ballOn) for (let i = 0; i < f.ballOn.length; i++) h = Math.imul(h ^ f.ballOn.charCodeAt(i), 0x01000193) >>> 0;
  for (let i = 0; i < AI_LEVELS.length; i++) if (AI_LEVELS[i].id === level) mix(i + 1);
  return h >>> 0;
}

/* ── 档位参数 ───────────────────────────────────────────── */

interface LevelTuning {
  /** 候选进球线最多看几条 */
  maxCandidates: number;
  /** 几何筛选的最小 cos(切角) */
  minCos: number;
  /** 最多尝试几条候选做真实物理试算 */
  maxRealSims: number;
  /** 瞄准误差（弧度，均匀分布 ±err） */
  aimErr: number;
  /** 力度误差（相对，±err） */
  powerErr: number;
  /** 走位评分权重（0 = 不看走位） */
  positionWeight: number;
  /** 打安全球的真实试算上限 */
  maxSafetySims: number;
  /** 进球判定后是否接受「目标球没直接进但合法」——始终以合法进球为准 */
  preferHighValue: number;
}

/* 误差的量级说明：实测普通进球线的 yaw 容差约 ±0.0005~0.002 rad、力度容差约 ±3%~15%。
   所以「打丢」的难度按容差设计：入门瞄准误差是容差的 20 倍以上，业余约 3~5 倍，进阶在容差边缘，
   职业零误差；力度误差同理。 */
const TUNING: Readonly<Record<AiLevel, LevelTuning>> = Object.freeze({
  beginner: Object.freeze({ maxCandidates: 3, minCos: 0.5, maxRealSims: 2, aimErr: 0.012, powerErr: 0.3, positionWeight: 0, maxSafetySims: 1, preferHighValue: 0 }),
  amateur: Object.freeze({ maxCandidates: 5, minCos: 0.62, maxRealSims: 4, aimErr: 0.0026, powerErr: 0.13, positionWeight: 0.1, maxSafetySims: 2, preferHighValue: 0.2 }),
  advanced: Object.freeze({ maxCandidates: 8, minCos: 0.32, maxRealSims: 8, aimErr: 0.001, powerErr: 0.045, positionWeight: 0.7, maxSafetySims: 5, preferHighValue: 0.7 }),
  pro: Object.freeze({ maxCandidates: 16, minCos: 0.2, maxRealSims: 36, aimErr: 0, powerErr: 0, positionWeight: 1, maxSafetySims: 10, preferHighValue: 1 }),
});

/* ── 几何小工具 ─────────────────────────────────────────── */

/** 点 p 到线段 a→b 的最近距离与参数 t */
function segClosest(p: Vec2, a: Vec2, b: Vec2): { d: number; t: number } {
  const dx = b.x - a.x, dz = b.z - a.z;
  const l2 = dx * dx + dz * dz;
  const t = l2 < 1e-9 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / l2));
  return { d: Math.hypot(p.x - (a.x + dx * t), p.z - (a.z + dz * t)), t };
}

/** 线段 a→b 是否被某颗球挡住（球心距线段 < 阈值；端点上的球忽略） */
function pathClear(
  a: Vec2,
  b: Vec2,
  balls: readonly BallLayout[],
  ignoreIds: readonly string[],
  thresh: number,
): boolean {
  for (const ball of balls) {
    if (ball.onTable === false || ignoreIds.includes(ball.id)) continue;
    const r = segClosest(ball, a, b);
    if (r.t > 0.02 && r.t < 0.98 && r.d < thresh) return false;
  }
  return true;
}

/** 球心是否在台面有效范围内 */
function insideTable(p: Vec2, margin = 0): boolean {
  return Math.abs(p.x) <= HALF_L - BALL_R + margin && Math.abs(p.z) <= HALF_W - BALL_R + margin;
}

/* ── 快速母球预测：只积分母球，到首次碰球为止 ──
   比整杆 simulateShot 快约 30 倍，用来做瞄准迭代与力度估计；
   最终每一杆入选的候选仍由 simulateShot 真实试算确认。 */

interface TraceHit {
  first: string | null;
  /** 首碰是 wantId 时，目标球的出射单位方向与速度（mm/s） */
  dir: Vec2 | null;
  speed: number;
  cushions: number;
  /** 首碰后母球速度 */
  cueV: Vec2;
}

function cueTrace(
  cuePos: Vec2,
  balls: readonly BallLayout[],
  shot: Shot,
  wantId: string,
): TraceHit | null {
  const cue = initBody({ id: 'cue', kind: 'cue', value: 0, x: cuePos.x, z: cuePos.z });
  const bodies = balls.filter(b => b.onTable !== false && b.id !== 'cue').map(initBody);
  strikeCue(cue, shot);
  if (cue.vx === 0 && cue.vz === 0) return null;
  const D = T.ballDiameter;
  const h0 = PHYS.dt;
  const info = {
    firstContact: null as string | null,
    cushionContacts: new Set<string>(),
    potted: [] as string[],
    offTable: [] as string[],
    events: [],
    t: 0,
  };
  let t = 0;
  while (t < PHYS.maxTime) {
    const maxV = Math.hypot(cue.vx, cue.vz);
    const sub = Math.max(1, Math.ceil((maxV * h0) / (BALL_R * 0.5)));
    const h = h0 / sub;
    for (let k = 0; k < sub; k++) {
      integrateBall(cue, h);
      for (const b of bodies) {
        if (Math.hypot(b.x - cue.x, b.z - cue.z) < D) resolveBallPair(cue, b, info);
      }
      if (info.firstContact) {
        let dir: Vec2 | null = null;
        let speed = 0;
        if (info.firstContact === wantId) {
          const w = bodies.find(b => b.id === wantId);
          if (w) {
            speed = Math.hypot(w.vx, w.vz);
            if (speed > 1e-9) dir = { x: w.vx / speed, z: w.vz / speed };
          }
        }
        return { first: info.firstContact, dir, speed, cushions: info.cushionContacts.size, cueV: { x: cue.vx, z: cue.vz } };
      }
      resolveCushions(cue, info);
      if (Math.abs(cue.x) > HALF_L + BALL_R * 2 || Math.abs(cue.z) > HALF_W + BALL_R * 2) {
        return { first: null, dir: null, speed: 0, cushions: 0, cueV: { x: 0, z: 0 } };
      }
      t += h;
    }
    if (cue.vx * cue.vx + cue.vz * cue.vz < PHYS.restSpeed * PHYS.restSpeed) break;
  }
  return { first: null, dir: null, speed: 0, cushions: 0, cueV: { x: 0, z: 0 } };
}

/** 球从初速 v（mm/s）滚到停止的滑行距离（先滑动后滚动，与 integrateBall 一致） */
function travelDist(v: number): number {
  const vr = (v * 5) / 7;
  return (v * v - vr * vr) / (2 * PHYS.muSlide * PHYS.g) + (vr * vr) / (2 * PHYS.muRoll * PHYS.g);
}

/* ── 候选进球线 ─────────────────────────────────────────── */

interface PotCandidate {
  targetId: string;
  pocketId: string;
  /** 目标球进袋方向单位向量 */
  want: Vec2;
  /** ghost ball 位置 */
  g: Vec2;
  /** 几何瞄准 yaw */
  yaw0: number;
  cosCut: number;
  cut: number;
  /** 母球到 ghost 的距离 */
  al: number;
  /** 目标球到袋口的距离 */
  d: number;
  /** 启发式排序分（越大越有希望） */
  heuristic: number;
  /** 目标球是否自由球申报球（红球阶段当作红球打） */
  isNominee: boolean;
}

/** 几何候选：目标球 × 袋口。角度过薄 / 被挡 / ghost 出台的剔除。 */
function geometricCandidates(
  layout: readonly BallLayout[],
  frame: Frame,
  minCos: number,
  nominee: string | null,
): PotCandidate[] {
  const cue = layout.find(b => b.id === 'cue');
  if (!cue) return [];
  const out: PotCandidate[] = [];
  for (const tgt of layout) {
    if (tgt.id === 'cue' || tgt.onTable === false) continue;
    if (!isOn(frame, tgt.id)) continue;
    for (const p of POCKETS) {
      const mo = p.mouth;
      // 稍微瞄准袋口线内侧：目标球心穿过袋口线偏里一点更稳
      const aim = { x: mo.x + mo.out.x * 4, z: mo.z + mo.out.z * 4 };
      const dx = aim.x - tgt.x, dz = aim.z - tgt.z;
      const d = Math.hypot(dx, dz);
      if (d < 80) continue;
      const want = { x: dx / d, z: dz / d };
      const g = { x: tgt.x - want.x * T.ballDiameter, z: tgt.z - want.z * T.ballDiameter };
      if (!insideTable(g, 2)) continue;
      const ax = g.x - cue.x, az = g.z - cue.z;
      const al = Math.hypot(ax, az);
      if (al < 1) continue;
      const cosCut = (ax * want.x + az * want.z) / al;
      if (cosCut < minCos) continue;
      // 目标球→袋口这段不能有其他球（母球除外）；用袋口中心而非落袋圆做端点
      if (!pathClear(tgt, { x: p.mouth.x, z: p.mouth.z }, layout, [tgt.id, 'cue'], T.ballDiameter - 1)) continue;
      // 母球→ghost 这段不能有其他球
      if (!pathClear(cue, g, layout, [tgt.id, 'cue'], T.ballDiameter - 1)) continue;
      const cut = Math.acos(Math.max(-1, Math.min(1, cosCut)));
      const val = valueOf(tgt.id);
      const isNominee = !!nominee && tgt.id === nominee;
      // 启发式：切角越小、距离越短、分值越高越好；红球阶段优先红球
      const heuristic = (1.2 - cut) / (1 + (al + d) / 2200) * (0.8 + 0.1 * val) + (tgt.kind === 'red' ? 0.12 : 0) + (isNominee ? 0.2 : 0);
      out.push({ targetId: tgt.id, pocketId: p.id, want, g, yaw0: Math.atan2(az, ax), cosCut, cut, al, d, heuristic, isNominee });
    }
  }
  out.sort((a, b) => b.heuristic - a.heuristic);
  return out;
}

/** 给定目标球预测结果，算它到袋口线的切向偏差（mm）、剩余路程比 reach */
function predictPass(
  tgt: Vec2,
  pocketId: string,
  dir: Vec2,
  speed: number,
): { tang: number; tHit: number; reach: number } | null {
  const p = POCKETS.find(q => q.id === pocketId);
  if (!p) return null;
  const mo = p.mouth;
  const den = dir.x * mo.out.x + dir.z * mo.out.z;
  if (den <= 1e-6) return null;
  const s0 = (tgt.x - mo.x) * mo.out.x + (tgt.z - mo.z) * mo.out.z;
  const tHit = -s0 / den;
  if (tHit <= 0) return null;
  const hx = tgt.x + dir.x * tHit, hz = tgt.z + dir.z * tHit;
  const tang = (hx - mo.x) * mo.tangent.x + (hz - mo.z) * mo.tangent.z;
  const maxDist = travelDist(speed);
  return { tang, tHit, reach: maxDist / Math.max(1, tHit) };
}

interface AimedPot {
  yaw: number;
  /** 预测的袋口切向偏差（mm） */
  tang: number;
  reach: number;
  /** 预测的目标球出射速度 */
  speed: number;
}

/** 用快速母球预测迭代瞄准 yaw，使目标球出射方向穿过袋口中心。
    以「预测的袋口切向偏差 tang」为目标量：理论斜率 d(tang)/d(yaw) ≈ tHit·gain，
    实测两点后改用割线；每轮都保留最优，迭代结束后若仍不够准，再用上下半步验证一次。 */
function solveAim(
  layout: readonly BallLayout[],
  cand: PotCandidate,
  power: number,
  spinX: number,
  spinY: number,
  maxIter: number,
): AimedPot | null {
  const cue = layout.find(b => b.id === 'cue');
  const tgt = layout.find(b => b.id === cand.targetId);
  if (!cue || !tgt) return null;
  const p = POCKETS.find(q => q.id === cand.pocketId);
  if (!p) return null;
  const halfW = p.mouth.halfWidth;
  const balls = layout.filter(b => b.id !== 'cue' && b.onTable !== false);
  const shotYaw = (y: number): number => (spinX === 0 ? y : y - squirtAngle(spinX, 0));
  const gain = cand.al / (T.ballDiameter * Math.max(0.2, cand.cosCut));
  const evalAt = (y: number): { tang: number; reach: number; speed: number; tHit: number } | null => {
    const tr = cueTrace({ x: cue.x, z: cue.z }, balls, { yaw: shotYaw(y), power, elevation: 0, spin: { x: spinX, y: spinY } }, cand.targetId);
    if (!tr || tr.first !== cand.targetId || !tr.dir) return null;
    const pr = predictPass({ x: tgt.x, z: tgt.z }, cand.pocketId, tr.dir, tr.speed);
    if (!pr) return null;
    return { tang: pr.tang, reach: pr.reach, speed: tr.speed, tHit: pr.tHit };
  };
  let best: AimedPot | null = null;
  const consider = (y: number, r: { tang: number; reach: number; speed: number } | null): boolean => {
    if (!r) return false;
    const cur = best;
    const better = !cur || Math.abs(r.tang) < Math.abs(cur.tang) - 1e-9
      || (Math.abs(Math.abs(r.tang) - Math.abs(cur.tang)) <= 1e-9 && r.reach > cur.reach);
    if (better) best = { yaw: y, tang: r.tang, reach: r.reach, speed: r.speed };
    return Math.abs(r.tang) < halfW * 0.15 && r.reach > 1.12;
  };
  let yaw = cand.yaw0;
  let prev: { yaw: number; tang: number } | null = null;
  for (let it = 0; it < maxIter; it++) {
    const r = evalAt(yaw);
    if (!r) {
      if (it === 0) {
        // 很薄的切角可能一次没碰到目标球：向球心方向收一点再试
        yaw = cand.yaw0 + Math.sign(cand.cosCut) * 0.012;
        prev = null;
        continue;
      }
      break;
    }
    if (consider(yaw, r)) break;
    let next: number;
    if (prev && Math.abs(r.tang - prev.tang) > 0.5) {
      let d = (-r.tang * (yaw - prev.yaw)) / (r.tang - prev.tang);
      const cap = 0.03;
      if (!isFinite(d)) d = 0;
      d = Math.max(-cap, Math.min(cap, d));
      next = yaw + d;
    } else {
      // 理论斜率：tang ≈ tHit · gain · δyaw（tang 对 yaw 的导数），带 0.9 的保守系数
      const slope = Math.max(200, r.tHit) * gain * 0.9;
      next = yaw - r.tang / slope;
    }
    if (Math.abs(next - yaw) < 1e-6) break;
    prev = { yaw, tang: r.tang };
    yaw = next;
    if (Math.abs(yaw - cand.yaw0) > 0.35) break;
  }
  // 若最优仍偏差超过半个袋口，在最优附近 ±半步做一次局部验证（薄切/台阶处的非线性）
  const refine = (): AimedPot | null => {
    const cur = best as AimedPot | null;
    if (!cur || Math.abs(cur.tang) <= halfW * 0.5) return cur;
    const step = Math.max(0.0006, Math.min(0.004, Math.abs(cur.tang) / Math.max(200, 900 * gain) * 0.5));
    for (const dy of [-step, step]) consider(cur.yaw + dy, evalAt(cur.yaw + dy));
    const b2 = best as AimedPot | null;
    if (b2 && Math.abs(b2.tang) > halfW * 0.5) {
      const r0 = evalAt(b2.yaw);
      const r1 = evalAt(b2.yaw + step);
      if (r0 && r1 && Math.abs(r1.tang - r0.tang) > 0.5) {
        let d = (-r0.tang * step) / (r1.tang - r0.tang);
        d = Math.max(-0.02, Math.min(0.02, d));
        consider(b2.yaw + d, evalAt(b2.yaw + d));
      }
    }
    return best as AimedPot | null;
  };
  return refine();
}

/** 给定瞄准结果，找能打进且留一点余力的最小力度（返回 null 表示力度上限也打不到） */
function choosePower(
  layout: readonly BallLayout[],
  cand: PotCandidate,
  spinX: number,
  spinY: number,
  maxPower: number,
): { yaw: number; power: number; reach: number } | null {
  const K = 1.163e-3;                                // 滚动距离常数：dist ≈ K·v²
  const cosEff = Math.max(0.25, cand.cosCut) * 0.95;
  // 目标球需要走的距离（给 1.4 倍余量）→ 需要的目标球出射速度 → 需要的母球触球速度 → 需要的母球初速
  const needV = Math.sqrt(Math.max(1, cand.d * 1.4) / K);
  const vc = needV / cosEff;
  const v0 = Math.sqrt(vc * vc + cand.al / K);
  let power = Math.min(maxPower, Math.max(0.14, v0 / PHYS.maxSpeed));
  let aim = solveAim(layout, cand, power, spinX, spinY, 5);
  // 够不到（预测没碰到目标球）/ reach 不够就升力度；余量过大就降一点（走位更可控）
  for (let tries = 0; tries < 5; tries++) {
    if (!aim || aim.reach < 1.12) {
      if (power >= maxPower - 1e-6) break;
      power = Math.min(maxPower, power * 1.24 + 0.015);
      aim = solveAim(layout, cand, power, spinX, spinY, 4);
    } else if (aim.reach > 2.6 && power > 0.14) {
      const p2 = Math.max(0.14, power * 0.8);
      const a2 = solveAim(layout, cand, p2, spinX, spinY, 4);
      if (!a2 || a2.reach < 1.12) break;
      power = p2;
      aim = a2;
    } else break;
  }
  if (!aim || aim.reach < 1.05) return null;
  return { yaw: aim.yaw, power, reach: aim.reach };
}

/* ── 真实试算与评分 ─────────────────────────────────────── */

interface Trial {
  ok: boolean;
  /** 合法（不犯规） */
  legal: boolean;
  foul: string | null;
  potted: string[];
  res: ShotResult;
  shot: Shot;
  score: number;
}

/** 把一杆结果落到台面（含彩球回点），返回下一杆的 layout 与 frame */
function settle(
  layout: readonly BallLayout[],
  frame: Frame,
  res: ShotResult,
): { layout: BallLayout[]; frame: Frame } {
  const next: BallLayout[] = layout.map(b => ({ ...b }));
  for (const b of next) {
    const fp = res.finalPositions[b.id];
    if (fp) { b.x = fp.x; b.z = fp.z; b.onTable = true; }
    else if (res.track.ids.includes(b.id)) b.onTable = false;
  }
  const { frame: f2 } = applyShotResult(frame, res, layout);
  const resp = respotPendingColours(f2, next);
  for (const o of resp.balls) {
    const b = next.find(x => x.id === o.id);
    if (b) { b.x = o.x; b.z = o.z; b.onTable = o.onTable !== false; }
  }
  return { layout: next, frame: resp.frame };
}

/** 下一杆局面的潜力分：下一杆是否有好打的球（几何，不做物理试算） */
function nextPotential(layout: readonly BallLayout[], frame: Frame): number {
  if (frame.over || frame.phase === 'over') return 12;
  const cands = geometricCandidates(layout, frame, 0.2, frame.freeBallNominee);
  let best = 0;
  for (const c of cands.slice(0, 12)) {
    const val = c.isNominee ? valueOf(frame.ballOn === 'red' ? 'red' : frame.ballOn) : valueOf(c.targetId);
    const q = (0.35 + c.cosCut) * (1 / (1 + (c.al + c.d) / 2600)) * (0.5 + Math.min(7, val) / 7);
    if (q > best) best = q;
  }
  return best;
}

/** 走位评分的核心：母球停在好位置（靠近红球堆 / 高分点位）加一点分 */
function cuePositionScore(cueAfter: Vec2 | undefined, potted: readonly string[]): number {
  if (!cueAfter) return -4;                       // 母球落袋 = 犯规
  let s = 0;
  // 离黑球点 / 粉球点 / 蓝球点 越近越好（母球走位到得分区）
  for (const spot of [SPOTS.black, SPOTS.pink, SPOTS.blue]) {
    const d = Math.hypot(cueAfter.x - spot.x, cueAfter.z - spot.z);
    s += 0.6 * Math.exp(-d / 450);
  }
  if (potted.length === 0) s -= 0.5;
  return s;
}

/** 跑一次真实试算（simulateShot + applyShotResult dry run） */
function runTrial(
  layout: readonly BallLayout[],
  frame: Frame,
  shot: Shot,
  targetId: string | null,
  level: AiLevel,
): Trial {
  const res = simulateShot(layout as BallLayout[], shot);
  const out = applyShotResult(frame, res, layout);
  const foulEv = out.events.find(e => e.type === 'foul');
  const potEv = out.events.find(e => e.type === 'pot');
  const cut = out.events.some(e => e.type === 'turn');
  const foul = foulEv ? `${foulEv.reason}（${foulEv.points} 分）` : null;
  const potted = res.potted.filter(id => id !== 'cue');
  const targetPotted = !!targetId && res.potted.includes(targetId);
  // 合法进球且没换手（或局终）
  const ok = !!potEv && !foul && targetPotted && !cut;
  const tun = TUNING[level];
  let score = 0;
  if (ok) {
    const pts = potEv && potEv.type === 'pot' ? potEv.points : 0;
    score = 10 + pts * 1.5;
    if (tun.positionWeight > 0) {
      const { layout: l2, frame: f2 } = settle(layout, frame, res);
      score += tun.positionWeight * (1.4 * nextPotential(l2, f2) + cuePositionScore(res.finalPositions.cue, potted));
    }
  } else if (foul) {
    score = -20 - (foulEv && foulEv.type === 'foul' ? foulEv.points : 4);
  } else {
    // 不犯规但没进：等于把台面交出去
    score = -2 + (tun.positionWeight > 0 ? 0.5 * safeScore(res, layout, frame) : 0);
  }
  return { ok, legal: !foul, foul, potted, res, shot, score };
}

/** 安全球评分：母球停得越安全越好（远离对手好打的球、靠近 baulk 端、最好做成斯诺克） */
function safeScore(res: ShotResult, layout: readonly BallLayout[], frame: Frame): number {
  const cue = res.finalPositions.cue;
  if (!cue) return -10;
  let s = 0;
  // 对手下一杆：先看有没有直线通路（斯诺克加分）
  const nextFrame = applyShotResult(frame, res, layout).frame;
  const after = layout.map(b => {
    const fp = res.finalPositions[b.id];
    return fp ? { ...b, x: fp.x, z: fp.z, onTable: true } : { ...b, onTable: false };
  });
  const tgt = after.find(b => b.id === 'cue');
  if (tgt) {
    const cuePos = { id: 'cue', x: cue.x, z: cue.z };
    if (!hasDirectPath(cuePos, after.filter(b => b.onTable !== false), id => isOn(nextFrame, id))) s += 1.6;
  }
  // 母球靠近 baulk 端（-x）更安全
  s += 0.6 * (1 - Math.min(1, Math.abs(cue.x - BAULK_X) / (HALF_L * 2)));
  // 母球贴库加分
  const dCush = Math.min(HALF_W - Math.abs(cue.z), HALF_L - Math.abs(cue.x));
  s += 0.5 * Math.exp(-Math.max(0, dCush) / 120);
  // 母球离最近的目标球远一点更安全
  let nearest = 1e9;
  for (const b of after) {
    if (b.id === 'cue' || b.onTable === false) continue;
    if (!isOn(nextFrame, b.id)) continue;
    nearest = Math.min(nearest, Math.hypot(b.x - cue.x, b.z - cue.z));
  }
  s += 0.4 * Math.min(1, nearest / 1500);
  return s;
}

/* ── 自由球 / 手中球 ────────────────────────────────────── */

/** 手中球：把母球放进 D 区一个空位（优先棕色点附近，再在 D 内扫描） */
function placeCueInD(layout: readonly BallLayout[]): Vec2 {
  const tries: Vec2[] = [
    { x: BAULK_X, z: 0 },
    { x: BAULK_X - 80, z: 160 },
    { x: BAULK_X - 80, z: -160 },
    { x: BAULK_X - 160, z: 0 },
  ];
  for (const p of tries) {
    if (spotFree(p.x, p.z, layout, 'cue')) return p;
  }
  for (let r = 30; r <= T.dRadius - BALL_R; r += 14) {
    for (let a = 0; a < Math.PI * 2; a += 0.3) {
      const q = clampToD(BAULK_X - r * Math.cos(a), r * Math.sin(a));
      if (spotFree(q.x, q.z, layout, 'cue')) return q;
    }
  }
  return clampToD(BAULK_X, 0);
}

/** 选自由球申报：挑场上分值最高且有小角度进球线的彩球；都不行就挑最高的彩球 */
function pickNomination(layout: readonly BallLayout[], frame: Frame): string | null {
  const colours = layout.filter(b => b.onTable !== false && b.kind === 'colour');
  if (!colours.length) return null;
  // 清彩阶段不能申报当前真正的 ball on
  const allowed = colours.filter(c => frame.ballOn !== c.id);
  if (!allowed.length) return null;
  let bestId: string | null = null;
  let bestScore = -1;
  const cue = layout.find(b => b.id === 'cue');
  for (const c of allowed) {
    let score = c.value;
    if (cue) {
      for (const p of POCKETS) {
        const dx = p.x - c.x, dz = p.z - c.z, d = Math.hypot(dx, dz);
        const g = { x: c.x - (dx / d) * T.ballDiameter, z: c.z - (dz / d) * T.ballDiameter };
        const ax = g.x - cue.x, az = g.z - cue.z, al = Math.hypot(ax, az);
        const cosCut = (ax * dx + az * dz) / (al * d);
        if (cosCut > 0.5 && pathClear(c, p, layout, [c.id, 'cue'], T.ballDiameter - 1) && pathClear(cue, g, layout, [c.id, 'cue'], T.ballDiameter - 1)) {
          score += 10 * cosCut;
        }
      }
    }
    if (score > bestScore) { bestScore = score; bestId = c.id; }
  }
  return bestId;
}

/* ── 开球特殊处理：标准 15 红摆位 ──
   完整台面摆位下，任何「直接进球线」都不可用（红球堆没开口），职业选手开球通常薄切红球堆外沿。
   这里预置几条经验证的开球线路（标准摆位、真实物理、合法进红球），开球时先试算确认再采用。 */

function looksLikeStandardRack(balls: readonly BallLayout[], frame: Frame): boolean {
  if (frame.redsLeft !== 15 || frame.phase !== 'reds') return false;
  const reds = balls.filter(b => b.kind === 'red' && b.onTable !== false);
  if (reds.length !== 15) return false;
  const cue = balls.find(b => b.id === 'cue');
  if (!cue || !insideTable(cue)) return false;
  // 红球重心在粉球与黑球之间（标准三角摆位）
  let cx = 0, cz = 0;
  for (const r of reds) { cx += r.x; cz += r.z; }
  cx /= reds.length; cz /= reds.length;
  return cx > SPOTS.pink.x + 100 && cx < SPOTS.black.x && Math.abs(cz) < 80;
}

interface BreakOff { cx: number; cz: number; yaw: number; power: number }

/** 标准 15 红摆位下的开球线路表（由离线扫描得到：母球在 D 区内的落点 + yaw + 力度，真实物理试算合法进红球）。
    前两条经整杆续打验证效果最好（散球后职业档可续 100+）；两套对称线路给左右两侧都留了退路。 */
const BREAK_OFF_SHOTS: readonly BreakOff[] = Object.freeze([
  { cx: -1047.5, cz: 60, yaw: 0.0139, power: 0.92 },
  { cx: -1147.5, cz: 100, yaw: -0.00775, power: 0.92 },
  { cx: -1107.5, cz: 230, yaw: -0.07559, power: 0.92 },
  { cx: -1047.5, cz: 60, yaw: 0.0219, power: 0.92 },
  { cx: -1047.5, cz: 120, yaw: -0.03215, power: 0.8 },
  { cx: -1047.5, cz: 120, yaw: -0.02415, power: 0.8 },
  { cx: -1047.5, cz: 150, yaw: -0.03514, power: 0.92 },
  { cx: -1147.5, cz: 200, yaw: -0.05129, power: 0.8 },
  { cx: -1147.5, cz: 200, yaw: -0.05129, power: 0.92 },
  { cx: -1227.5, cz: 120, yaw: -0.01918, power: 0.92 },
  { cx: -1047.5, cz: -180, yaw: 0.03009, power: 0.8 },
  { cx: -1047.5, cz: -180, yaw: 0.04209, power: 0.92 },
  { cx: -1047.5, cz: 90, yaw: 0.00686, power: 0.8 },
  { cx: -1047.5, cz: 210, yaw: -0.04501, power: 0.8 },
  { cx: -1227.5, cz: -120, yaw: 0.00718, power: 0.92 },
  { cx: -1047.5, cz: 90, yaw: 0.00686, power: 0.92 },
  { cx: -1047.5, cz: 120, yaw: -0.03215, power: 0.92 },
  { cx: -1147.5, cz: 100, yaw: -0.00375, power: 0.8 },
  { cx: -1147.5, cz: 100, yaw: -0.00375, power: 0.92 },
  { cx: -1227.5, cz: 120, yaw: -0.03118, power: 0.92 },
  { cx: -1227.5, cz: 120, yaw: -0.00718, power: 0.92 },
  { cx: -1107.5, cz: 230, yaw: -0.05559, power: 0.92 },
  { cx: -1047.5, cz: -90, yaw: -0.00686, power: 0.92 },
  { cx: -1047.5, cz: -180, yaw: 0.02209, power: 0.92 },
]);

/** 在 D 区里找一个不与其他球重叠、且接近 (x, z) 的空位（开球线路表用的落点都合法，这里只做校验） */
function cueSpotFree(layout: readonly BallLayout[], x: number, z: number): boolean {
  if (x > BAULK_X + 1e-9 || Math.hypot(x - BAULK_X, z) > T.dRadius - BALL_R + 1e-9) return false;
  return spotFree(x, z, layout, 'cue');
}

/** 随机挑一条「母球放过去 + 出杆」都合法的开球线路（结果对输入 rng 确定）。
    档位越低，尝试的线路越少、越容易被力度误差带偏；职业档必能命中。 */
function tryBreakOff(
  layout: BallLayout[],
  cue: BallLayout,
  frame: Frame,
  level: AiLevel,
  rng: Prng,
): { yaw: number; power: number; placed: boolean } | null {
  const maxTry = level === 'pro' ? 6 : level === 'advanced' ? 4 : level === 'amateur' ? 2 : 1;
  const saved = { x: cue.x, z: cue.z };
  const n = BREAK_OFF_SHOTS.length;
  const tried = new Set<number>();
  for (let k = 0; k < maxTry; k++) {
    let idx = Math.floor(rng() * n) % n;
    while (tried.has(idx)) idx = (idx + 1) % n;
    tried.add(idx);
    const b = BREAK_OFF_SHOTS[idx];
    if (!cueSpotFree(layout, b.cx, b.cz)) continue;
    cue.x = b.cx; cue.z = b.cz;
    const shot: Shot = { yaw: b.yaw, power: b.power, elevation: 0, spin: { x: 0, y: 0 } };
    const res = simulateShot(layout, shot);
    const out = applyShotResult(frame, res, layout);
    const foul = out.events.find(e => e.type === 'foul');
    const potEv = out.events.find(e => e.type === 'pot');
    if (!foul && potEv && res.potted.some(id => id !== 'cue' && valueOf(id) > 0)) {
      const placed = Math.hypot(saved.x - b.cx, saved.z - b.cz) > 1;
      return { yaw: b.yaw, power: b.power, placed };
    }
    cue.x = saved.x; cue.z = saved.z;
  }
  cue.x = saved.x; cue.z = saved.z;
  return null;
}

/* ── 安全球线路 ─────────────────────────────────────────── */

interface SafetyOption { ballId: string; yaw: number; power: number }

function safetyOptions(layout: readonly BallLayout[], frame: Frame): SafetyOption[] {
  const cue = layout.find(b => b.id === 'cue');
  if (!cue) return [];
  const on = layout.filter(b => b.id !== 'cue' && b.onTable !== false && isOn(frame, b.id));
  // 优先打台面上的红球 / 低分彩球，少挑高分球（避免送高分罚分）
  on.sort((a, b) => valueOf(a.id) - valueOf(b.id) || Math.hypot(a.x - cue.x, a.z - cue.z) - Math.hypot(b.x - cue.x, b.z - cue.z));
  const out: SafetyOption[] = [];
  for (const b of on.slice(0, 5)) {
    const ang = Math.atan2(b.z - cue.z, b.x - cue.x);
    const dist = Math.hypot(b.x - cue.x, b.z - cue.z);
    const pBase = Math.min(0.55, Math.max(0.2, 0.12 + dist / 7000));
    // 瞄准球心偏一点 → 薄贴后母球跑向库边；母球被挡时也试一下反打
    for (const off of [0, 0.001, -0.001, 0.03, -0.03]) {
      for (const pMul of [1, 1.45]) {
        const power = Math.min(0.85, pBase * pMul);
        out.push({ ballId: b.id, yaw: ang + off, power });
      }
    }
    // 目标球在母球与库之间被挡住时，试反方向轻碰
    const back = Math.atan2(cue.z - b.z, cue.x - b.x);
    out.push({ ballId: b.id, yaw: back, power: Math.min(0.4, pBase) });
  }
  return out;
}

/* ── 主入口 ─────────────────────────────────────────────── */

/**
 * 选择一杆。纯函数：不修改入参，不读全局状态；同输入同输出。
 * state.balls 中应含母球 'cue'。手中球（handInHand 或母球不在台面）时，会先在 D 区放好母球
 * （返回的 shot 对应放好之后的杆法；调用方需要先同样落位）。
 */
export function chooseShot(state: AiState, level: AiLevel): AiShot {
  const tun = TUNING[level] || TUNING.amateur;
  const seed = makeRng(typeof state.rng === 'number' ? state.rng : hashState(state, level));
  const rng: Prng = typeof state.rng === 'function' ? state.rng : seed;

  // 1. 复制球位，处理母球不在台面 / 手中球
  const layout: BallLayout[] = state.balls.map(b => ({ ...b }));
  const frameIn: Frame = state.frame;
  let cue = layout.find(b => b.id === 'cue');
  if (!cue) {
    cue = { id: 'cue', kind: 'cue', value: 0, hex: 0xf6f3e7, x: BAULK_X, z: 0, onTable: true };
    layout.push(cue);
  }
  let handPlaced = false;
  if (cue.onTable === false || frameIn.over) {
    const p = placeCueInD(layout);
    cue.x = p.x; cue.z = p.z; cue.onTable = true;
    handPlaced = true;
  } else if (frameIn.handInHand) {
    // 已经在 D 区内就照用；否则算一下手中球放球位（与 placeCueInD 同规则）
    const p = clampToD(cue.x, cue.z);
    if (!spotFree(p.x, p.z, layout, 'cue')) {
      const q = placeCueInD(layout);
      cue.x = q.x; cue.z = q.z;
      handPlaced = true;
    } else if (p.x !== cue.x || p.z !== cue.z) {
      cue.x = p.x; cue.z = p.z;
    }
  }

  // 2. 自由球申报：决定 effective frame（isOn 依据）
  let nomination: string | null = null;
  let frameForOn: Frame = frameIn;
  if (frameIn.freeBall) {
    nomination = frameIn.freeBallNominee || pickNomination(layout, frameIn);
    if (nomination) frameForOn = nominateFreeBall(frameIn, nomination);
  }

  const fallback = (note: string): AiShot => ({
    yaw: 0.6,
    power: 0.32,
    elevation: 0,
    spin: { x: 0, y: 0 },
    ...(nomination ? { nomination } : {}),
    aimNote: note,
  });

  if (frameIn.over) return fallback('本局已结束');
  if (!insideTable({ x: cue.x, z: cue.z }, 2)) return fallback('母球不在台面内');

  // 3. 开球线路（标准 15 红摆位）
  if (!handPlaced && looksLikeStandardRack(layout, frameIn)) {
    const brk = tryBreakOff(layout, cue, frameForOn, level, rng);
    if (brk) {
      // 力度误差：职业 0、进阶很小、业余/入门更容易把开球打散或打歪
      const noise = tun.aimErr * (rng() * 2 - 1) * 0.35;
      const pMul = 1 + tun.powerErr * (rng() * 2 - 1) * 0.6;
      return {
        yaw: brk.yaw + noise,
        power: clamp01(brk.power * pMul),
        elevation: 0,
        spin: { x: 0, y: 0 },
        ...(nomination ? { nomination } : {}),
        aimNote: `开球：薄切红球堆外沿（力度 ${(brk.power * 100).toFixed(0)}%）`,
        ...(brk.placed ? { placement: { x: cue.x, z: cue.z } } : {}),
      };
    }
  }

  // 4. 进球候选枚举
  const allCands = geometricCandidates(layout, frameForOn, tun.minCos, nomination);
  // 入门档只看得懂最近的球；高手才考虑高分彩球
  const cands = allCands.slice(0, tun.maxCandidates);

  // 5. 对每条候选：快速校准 → 真实试算；保留最好的一杆
  let bestPot: Trial | null = null;
  let bestCand: PotCandidate | null = null;
  let realSims = 0;
  const potCandOrder: PotCandidate[] = [];
  for (const c of cands) {
    if (realSims >= tun.maxRealSims) break;
    potCandOrder.push(c);
    const aim = level === 'beginner' ? { yaw: c.yaw0, power: Math.min(0.95, Math.max(0.3, 0.25 + (c.al + c.d) / 5000)) }
      : choosePower(layout, c, 0, 0, 0.95);
    if (!aim) continue;
    // 档位误差：瞄准误差按弧度加到 yaw 上；力度加相对误差
    const yawNoise = tun.aimErr * (rng() * 2 - 1);
    const pNoise = 1 + tun.powerErr * (rng() * 2 - 1);
    const shot: Shot = {
      yaw: aim.yaw + yawNoise,
      power: clamp01(aim.power * pNoise),
      elevation: 0,
      spin: { x: 0, y: 0 },
    };
    realSims++;
    const trial = runTrial(layout, frameForOn, shot, c.targetId, level);
    if (trial.ok) {
      trial.score += (level === 'beginner' ? 0 : 0.4 * c.heuristic + tun.preferHighValue * 0.3 * valueOf(c.targetId));
      if (!bestPot || trial.score > bestPot.score) {
        bestPot = { ...trial, shot: { ...shot, aimNote: `${c.targetId}→${c.pocketId}（${(c.cut * 180 / Math.PI).toFixed(0)}°）` } as AiShot };
        bestCand = c;
      }
    } else if (level === 'pro' && trial.legal && trial.potted.length === 0 && realSims < tun.maxRealSims) {
      // 职业档：基础瞄准没进但不是犯规（多半是牙口弹回 / 力度略大略小 / 袋口瞄准点偏移）
      // 换几档力度与极小的瞄准偏角再试 —— 目标是把这个局面救回来
      // 实测：基础瞄准偏 0.0015 rad 就常常偏出袋口；先试完整重解（目标球出射方向重新对准袋口中心），
      // 再试力度与微偏角（大角度切球对瞄准点很敏感：袋口中心与「略靠外沿」的瞄准点会差 0.002~0.006 rad）。
      const solved = solveAim(layout, c, aim.power, 0, 0, 7);
      const baseYaw = solved ? solved.yaw : shot.yaw!;
      const retries: Array<{ pMul: number; yaw: number }> = [
        { pMul: 1.0, yaw: baseYaw },
        { pMul: 1.3, yaw: baseYaw },
        { pMul: 0.82, yaw: baseYaw },
        { pMul: 1.0, yaw: baseYaw + 0.0022 },
        { pMul: 1.0, yaw: baseYaw - 0.0022 },
        { pMul: 1.0, yaw: baseYaw + 0.0045 },
        { pMul: 1.0, yaw: baseYaw - 0.0045 },
      ];
      for (const rt of retries) {
        if (realSims >= tun.maxRealSims) break;
        const shot2: Shot = { ...shot, yaw: rt.yaw, power: clamp01(aim.power * rt.pMul) };
        realSims++;
        const tr2 = runTrial(layout, frameForOn, shot2, c.targetId, level);
        if (tr2.ok) {
          tr2.score += 0.4 * c.heuristic + tun.preferHighValue * 0.3 * valueOf(c.targetId);
          if (!bestPot || tr2.score > bestPot.score) {
            bestPot = { ...tr2, shot: { ...shot2, aimNote: `${c.targetId}→${c.pocketId}（${(c.cut * 180 / Math.PI).toFixed(0)}°）` } as AiShot };
            bestCand = c;
          }
          break;
        }
      }
    }
  }

  // 6. 职业 / 进阶档：对最佳候选再试走位杆法（跟进 / 缩杆）
  if (bestPot && bestCand && (level === 'pro' || level === 'advanced')) {
    const c = bestCand;
    const topOptions: number[] = level === 'pro' ? [0.7, 0.4, -0.4, -0.7] : [-0.45];
    for (const spinY of topOptions) {
      if (realSims >= tun.maxRealSims) break;
      const aim = choosePower(layout, c, 0, spinY, 0.95);
      if (!aim) continue;
      const shot: Shot = { yaw: aim.yaw, power: aim.power, elevation: 0, spin: { x: 0, y: spinY } };
      realSims++;
      const trial = runTrial(layout, frameForOn, shot, c.targetId, level);
      if (trial.ok && trial.score > bestPot.score) {
        bestPot = { ...trial, shot: { ...shot, aimNote: `${c.targetId}→${c.pocketId}（${spinY > 0 ? '高杆' : '低杆'}）` } as AiShot };
      }
    }
  }

  // 7. 有合法进球就出杆
  if (bestPot && bestPot.ok) {
    const s = bestPot.shot as AiShot;
    return {
      yaw: s.yaw || 0,
      power: clamp01(s.power == null ? 0.3 : s.power),
      elevation: 0,
      spin: { x: 0, y: clampSpin(s.spin ? s.spin.y : 0) },
      ...(nomination ? { nomination } : {}),
      aimNote: s.aimNote || '进攻',
    };
  }

  // 8. 没有合理进球：安全球（真实试算挑最安全且不犯规的一杆）
  let bestSafe: Trial | null = null;
  let safeSims = 0;
  if (level !== 'beginner') {
    const opts = safetyOptions(layout, frameForOn);
    for (const o of opts) {
      if (safeSims >= tun.maxSafetySims) break;
      // 粗筛：预测首碰必须是对手目标球（或贴球合法）
      const touchOn = touchingBallOn(layout, frameForOn);
      const tr = cueTrace({ x: cue.x, z: cue.z }, layout.filter(b => b.id !== 'cue' && b.onTable !== false), { yaw: o.yaw, power: o.power, elevation: 0, spin: { x: 0, y: 0 } }, o.ballId);
      if (!touchOn && (!tr || !tr.first || !isOn(frameForOn, tr.first))) continue;
      safeSims++;
      const shot: Shot = { yaw: o.yaw, power: o.power, elevation: 0, spin: { x: 0, y: 0 } };
      const trial = runTrial(layout, frameForOn, shot, null, level);
      if (!trial.legal) continue;
      trial.score = safeScore(trial.res, layout, frameForOn) + 0.25 * o.power;
      if (!bestSafe || trial.score > bestSafe.score) bestSafe = { ...trial, shot: { ...shot, aimNote: `安全球：${o.ballId}` } as AiShot };
    }
  }
  if (bestSafe) {
    const s = bestSafe.shot as AiShot;
    return {
      yaw: s.yaw || 0,
      power: clamp01(s.power == null ? 0.25 : s.power),
      elevation: 0,
      spin: { x: 0, y: 0 },
      ...(nomination ? { nomination } : {}),
      aimNote: s.aimNote || '安全球',
    };
  }

  // 9. 兜底：找一条至少「合法（不犯规）」的轻碰线路。先几何瞄准目标球，不合法就扫一圈角度与力度。
  const on = layout.filter(b => b.id !== 'cue' && b.onTable !== false && isOn(frameForOn, b.id));
  if (on.length) {
    const touchOn = touchingBallOn(layout, frameForOn);
    on.sort((a, b) => Math.hypot(a.x - cue.x, a.z - cue.z) - Math.hypot(b.x - cue.x, b.z - cue.z));
    const tryLegal = (yaw: number, power: number): boolean => {
      const res = simulateShot(layout, { yaw, power, elevation: 0, spin: { x: 0, y: 0 } });
      const out = applyShotResult(frameForOn, res, layout);
      const foul = out.events.some(e => e.type === 'foul');
      if (!foul && (res.firstContact || touchOn)) return true;
      return false;
    };
    let chosen: { yaw: number; power: number } | null = null;
    // 先试朝目标球中心（最近 4 颗）
    for (const b of on.slice(0, 4)) {
      const ang = Math.atan2(b.z - cue.z, b.x - cue.x);
      for (const p of [0.34, 0.45, 0.58]) {
        if (tryLegal(ang, p)) { chosen = { yaw: ang, power: p }; break; }
      }
      if (chosen) break;
    }
    // 再找「首碰是目标球」的角度：对每颗候选目标球，用 cueTrace 在它中心 ±0.35 rad 内细扫（步长 0.012），
    // 命中后回过头用真实物理确认；力度按距离取三档。
    // 高速预测（cueTrace）只用在 2、3 颗候选球上；更多则直接用真实试算的粗扫，避免单杆耗时失控。
    if (!chosen) {
      const fastScan = (level === 'beginner' ? 1 : 3);
      const others = layout.filter(x => x.id !== 'cue' && x.onTable !== false);
      for (const b of on.slice(0, fastScan)) {
        const dist = Math.hypot(b.x - cue.x, b.z - cue.z);
        const powers = [Math.min(0.7, Math.max(0.3, 0.22 + dist / 4600)), 0.5, 0.72, 0.9];
        const baseAng = Math.atan2(b.z - cue.z, b.x - cue.x);
        for (let k = 0; k <= 40 && !chosen; k++) {
          for (const sign of k === 0 ? [1] : [1, -1]) {
            const ang = baseAng + sign * k * 0.012;
            const tr = cueTrace({ x: cue.x, z: cue.z }, others, { yaw: ang, power: powers[0], elevation: 0, spin: { x: 0, y: 0 } }, b.id);
            if (!tr || tr.first !== b.id) continue;
            for (const p of powers) {
              if (tryLegal(ang, p)) { chosen = { yaw: ang, power: p }; break; }
            }
            if (chosen) break;
          }
        }
        if (chosen) break;
      }
    }
    // 还不行就全圆周扫描（约 0.3 rad 步长，先只试 1 档力度），寻找任意一条合法解球线路
    if (!chosen) {
      const steps = level === 'beginner' ? 12 : 20;
      for (let k = 0; k < steps && !chosen; k++) {
        const ang = -Math.PI + k * (Math.PI * 2 / steps);
        if (tryLegal(ang, 0.55)) { chosen = { yaw: ang, power: 0.55 }; break; }
      }
    }
    if (chosen) {
      const noise = tun.aimErr * (rng() * 2 - 1) * 0.6;
      return {
        yaw: chosen.yaw + noise,
        power: clamp01(chosen.power * (1 + tun.powerErr * (rng() * 2 - 1) * 0.5)),
        elevation: 0,
        spin: { x: 0, y: 0 },
        ...(nomination ? { nomination } : {}),
        aimNote: '轻推目标球',
      };
    }
    // 真的没有合法线路（被挡死且不是贴球）：朝最近的目标球打最薄的一侧
    const b = on[0];
    return {
      yaw: Math.atan2(b.z - cue.z, b.x - cue.x),
      power: 0.38,
      elevation: 0,
      spin: { x: 0, y: 0 },
      ...(nomination ? { nomination } : {}),
      aimNote: '被迫解球',
    };
  }
  return fallback('台面无目标球');
}

function clamp01(v: number): number {
  return !isFinite(v) ? 0.3 : Math.min(1, Math.max(0.02, v));
}
function clampSpin(v: number | undefined): number {
  return v == null || !isFinite(v) ? 0 : Math.min(1, Math.max(-1, v));
}
