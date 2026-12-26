/* ════════════════ 02 · 物理内核 ════════════════
   纯数据进、纯数据出：不碰 DOM、不碰 WebGL、不读全局状态。
   单位一律毫米 / 秒；渲染层负责乘 U 换成米。

   一杆一次性算到全台静止（simulateShot），而不是让渲染帧去喂物理。
   于是「同一摆位 + 同一出杆描述必得同一结果」由构造保证，与显示器帧率无关；
   渲染层只负责把算好的轨迹按时间播出来。
   迁移自 legacy/snooker.html 的 02 段；原先读全局设置的库边弹性与袋口宽容度
   改为由 simulateShot 的显式选项（或 DIFFICULTY 表）传入，默认取 real 档。 */

import {
  BALL_R,
  CUSHION_SEGMENTS,
  HALF_L,
  HALF_W,
  POCKETS,
  T,
} from './table';
import type { BallLayout, Vec2 } from './table';

export type { BallLayout } from './table';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export const PHYS = Object.freeze({
  dt: 1 / 240,          // 固定积分步长（秒）
  maxTime: 20,          // 一杆最长模拟时长（秒），防死循环
  sampleEvery: 2,       // 每 N 步采一帧轨迹 → 120Hz 回放
  m: 0.142,             // 球质量（kg）
  g: 9810,              // 重力加速度（mm/s²）
  muSlide: 0.20,        // 滑动摩擦系数
  muRoll: 0.025,        // 滚动摩擦系数
  muSpin: 0.35,         // 竖向自旋（塞）的自衰减（1/s）
  eBall: 0.95,          // 球–球恢复系数
  muBall: 0.06,         // 球–球切向摩擦（产生 throw）
  eCushion: 0.80,       // 球–库恢复系数
  muCushion: 0.35,      // 球–库切向摩擦。库皮是橡胶，比台呢腕得多；
                        // 0.20 时加塞几乎改不了反弹角（实测只差 0.5°）
  maxSpeed: 8000,       // 满力出球速度（mm/s）
  tipLimit: 0.72,       // 击球点最大偏移（× 球半径，再大就滑杆了）
  squirt: 0.042,        // 满偏移加塞导致的出球方向偏转（弧度）
  restSpeed: 3,         // 低于此速度判定静止（mm/s）
  slipEps: 0.5,         // 低于此滑移判定已转为纯滚动（mm/s）
});

/* ── 袋口宽容度三档 —— 只影响两件事：袋口有效开口（mouthBonus，mm）与库边弹性 ──
   旧版放在全局设置里；迁移后显式传参，默认 real。 */
export type DifficultyName = 'real' | 'normal' | 'casual';

export interface Difficulty {
  readonly label: string;
  readonly mouthBonus: number;
  readonly cushion: number;
}

export const DIFFICULTY: Readonly<Record<DifficultyName, Difficulty>> = Object.freeze({
  real: Object.freeze({ label: '真实', mouthBonus: 0, cushion: 0.80 }),
  normal: Object.freeze({ label: '标准', mouthBonus: 4, cushion: 0.78 }),
  casual: Object.freeze({ label: '休闲', mouthBonus: 8, cushion: 0.74 }),
});

export const DIFFICULTY_ORDER: readonly DifficultyName[] = Object.freeze(['real', 'normal', 'casual']);

/** simulateShot 的显式物理选项；省略时等价于 real 档 */
export interface SimulateOptions {
  difficulty?: DifficultyName | Difficulty;
  cushion?: number;
  mouthBonus?: number;
}

export interface ShotSpin {
  x: number;
  y?: number;
}

export interface Shot {
  yaw?: number;
  power?: number;
  elevation?: number;
  spin?: ShotSpin;
}

/** 可积分的球状态。角速度三轴全开，拉杆 / 塞都靠它。 */
export interface Body {
  id: string;
  kind: string;
  value: number;
  x: number;
  z: number;
  vx: number;
  vz: number;
  wx: number;
  wy: number;
  wz: number;
  onTable: boolean;
  pocket: string | null;
}

export interface ShotEvent {
  kind: string;
  t: number;
  speed: number;
  a?: string;
  b?: string;
  id?: string;
  pocket?: string;
  power?: number;
  /** 非碰撞类事件（如推杆/连击启发式）的说明文字 */
  note?: string;
}

/** 推杆 / 连击的犯规提示（T7）。物理层给出 hint，裁判层负责判罚。 */
export type FoulHint = 'doubleHit' | 'pushStroke';

/* ── 推杆 / 连击的启发式阈值（T7） ──
   物理层是一次性积分、杆头不是实体，无法模拟“杆头追上母球”或“杆头压着母球走”。
   因此这里用「出杆输入 + 首次碰球的几何」做可解释的启发式，只在 simulateShot 产出
   hint 与 ShotEvent（kind: 'doubleHit' / 'pushStroke'），不改变任何既有物理数值与轨迹：
   · doubleHit（连击）：大力 + 高杆（spin.y 正向，杆头继续前送）+ 母球在很短的行程内
     就撞到第一颗球（≤ doubleHitMaxDist 个球径）→ 母球被近球弹回/停住时，仍在前送的
     杆头会在极短时间内再次碰到母球（WPBSA Section 3 Rule 14 的推杆/连击犯规）。
   · pushStroke（推杆）：满力 + 抬杆 ≥ pushMinElevation 度 + 母球在 ≤ pushMaxDist 个球径
     内就碰上球 → 杆头朝下压着母球送出，母球被推着撞向近球，构成推杆。
   已知局限：这是启发式，不是真实杆头动力学；不区分“恰好贴着”的合法轻推与犯规推杆，
   也不覆盖杆头在袋口/库边附近二次碰球等场景。阈值集中在此，便于人工调参。 */
export const FOUL_HINT = Object.freeze({
  doubleHitMinPower: 0.75,
  doubleHitMinFollow: 0.5,
  doubleHitMaxDist: 1.5,        // × 球径（mm）
  pushMinPower: 0.85,
  pushMinElevation: 35,         // 度
  pushMaxDist: 1.0,             // × 球径（mm）
});

export interface ShotInfo {
  firstContact: string | null;
  cushionContacts: Set<string>;
  potted: string[];
  offTable: string[];
  events: ShotEvent[];
  t: number;
}

export interface ShotTrack {
  frameMs: number;
  ids: string[];
  data: Float32Array;
}

export interface ShotResult {
  shot: Shot;
  firstContact: string | null;
  cushionContacts: string[];
  potted: string[];
  offTable: string[];
  finalPositions: Record<string, Vec2>;
  durationMs: number;
  pottedAt: Record<string, number>;
  pocketOf: Record<string, string>;
  events: ShotEvent[];
  track: ShotTrack;
  /** 推杆 / 连击的犯规提示（T7，可选；旧 ShotResult 可以没有这个字段） */
  foulHints?: FoulHint[];
}

const CLAMP = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/* ── 三维小工具：只用于碰撞与力矩，不在积分热循环里 ── */
const v3 = (x: number, y: number, z: number): Vec3 => ({ x, y, z });
const vCross = (a: Vec3, b: Vec3): Vec3 => v3(
  a.y * b.z - a.z * b.y,
  a.z * b.x - a.x * b.z,
  a.x * b.y - a.y * b.x,
);

/** 绕世界 y 轴旋转 ang（右手正方向），只用于水平面。
    注意它与“yaw 直接相加”**方向相反**：yawRotate((1,0), +0.1) 得 (cos, −sin)，朝 −z 偏。
    squirt 的符号就是按这个约定定的：右侧塞 → ang 为正 → 母球往 −z（观察者左手边）偏。 */
export function yawRotate(vx: number, vz: number, ang: number): Vec2 {
  const c = Math.cos(ang), s = Math.sin(ang);
  return { x: vx * c + vz * s, z: -vx * s + vz * c };
}

/** 记一个碰撞事件（给音效用）。撞得太密就丢掉，避免一杆开几百个对象 */
function pushEvent(info: ShotInfo | null, kind: string, speed: number, extra?: Partial<ShotEvent>): void {
  if (!info || !info.events || info.events.length > 600) return;
  info.events.push({ kind, t: info.t || 0, speed, ...(extra || {}) });
}

/** 摆位 → 可积分的球状态。角速度三轴全开，拉杆 / 塞都靠它。 */
export function initBody(b: BallLayout): Body {
  return {
    id: b.id, kind: b.kind, value: b.value,
    x: b.x, z: b.z,
    vx: 0, vz: 0,
    wx: 0, wy: 0, wz: 0,     // 角速度：wx 绕台长轴，wy 绕竖轴（塞），wz 绕台宽轴
    onTable: true,
    pocket: null,
  };
}

/** 加塞导致的出球方向偏转（弧度）。皮头偏离中心 → 母球朝反侧偏；抬杆会放大。 */
export function squirtAngle(side: number, elevationDeg?: number): number {
  const e = CLAMP(elevationDeg || 0, 0, 60) * Math.PI / 180;
  return PHYS.squirt * CLAMP(side, -1, 1) * (1 + Math.sin(e) * 1.2);
}

/** 母球实际出球方向（水平单位向量）。
   杆指方向与它的夹角就是 squirt —— 可视化与物理必须叫同一个函数，否则线会骗人。 */
export function shotDirection(shot: Shot): Vec2 {
  const yaw = shot.yaw || 0;
  const side = shot.spin ? shot.spin.x : 0;
  return yawRotate(Math.cos(yaw), Math.sin(yaw), squirtAngle(side, shot.elevation));
}

/* ── 出杆：出杆描述 → 线速度 + 三轴角速度 ──
   shot = { yaw, power, elevation, spin:{x,y} } */
export function strikeCue(cue: Body, shot: Shot): number {
  const power = CLAMP(shot.power == null ? 0 : shot.power, 0, 1);
  const elev = CLAMP(shot.elevation || 0, 0, 60) * Math.PI / 180;
  const side = CLAMP(shot.spin ? shot.spin.x : 0, -1, 1);
  const vert = CLAMP(shot.spin && shot.spin.y != null ? shot.spin.y : 0, -1, 1);
  if (power <= 0) return 0;

  const yaw = shot.yaw || 0;
  const v0 = power * PHYS.maxSpeed;
  const R = BALL_R;

  // 杆身指向：抬杆 e 度时朝台面扎下去
  const d = v3(Math.cos(yaw) * Math.cos(elev), -Math.sin(elev), Math.sin(yaw) * Math.cos(elev));
  const s = v3(-Math.sin(yaw), 0, Math.cos(yaw));   // 沿杆看出去的右手方向
  const q = vCross(s, d);                           // 杆平面内的「上」

  // ω = (c × J)/I，c = -R·d + a·s + b·q，J = m·v0·d
  const a = side * PHYS.tipLimit * R;
  const b = vert * PHYS.tipLimit * R;
  const k = 2.5 * v0 / (R * R);                     // m·v0 / I，I = 0.4·m·R²
  const qd = vCross(q, d);
  cue.wx = k * (a * q.x + b * qd.x);
  cue.wy = k * (a * q.y + b * qd.y);
  cue.wz = k * (a * q.z + b * qd.z);

  // squirt：皮头偏离中心时母球朝反侧偏出去，抬杆会放大
  const dir = shotDirection({ yaw, spin: { x: side }, elevation: shot.elevation });
  cue.vx = v0 * dir.x;
  cue.vz = v0 * dir.z;
  return v0;
}

/* ── 单球积分：滑滚转化 + 摩擦 + 自旋衰减 ──
   接触点速度 u = (vx + wz·R, vz - wx·R)。u 不为零就在滑动，摩擦同时改变
   线速度与角速度；u 归零即转入纯滚动，此后按滚动摩擦减速。

   关键：本步的摩擦冲量必须封顶在「刚好消掉滑移」上。否则滑移很小时
   摩擦会每步过冲、符号翻转，形成周期 2 的极限环 —— 线速度净变化为零，
   球就永远停不下来。（u 的衰减率是 3.5·μs·g，所以 dv = u/3.5 刚好归零。） */
export function integrateBall(b: Body, h: number): void {
  const R = BALL_R;
  const g = PHYS.g;
  const ux = b.vx + b.wz * R;
  const uz = b.vz - b.wx * R;
  const slip = Math.hypot(ux, uz);

  if (slip > PHYS.slipEps) {
    const dv = Math.min(PHYS.muSlide * g * h, slip / 3.5);   // 线速度变化量
    const dw = dv / (0.4 * R);                               // 对应的角速度变化量
    b.vx -= dv * (ux / slip);
    b.vz -= dv * (uz / slip);
    b.wx += dw * (uz / slip);
    b.wz -= dw * (ux / slip);
  } else {
    b.wx = b.vz / R;
    b.wz = -b.vx / R;
    const sp = Math.hypot(b.vx, b.vz);
    if (sp > 0) {
      const f = Math.max(0, sp - PHYS.muRoll * g * h) / sp;
      b.vx *= f;
      b.vz *= f;
      b.wx = b.vz / R;
      b.wz = -b.vx / R;
    }
  }

  b.wy *= Math.exp(-PHYS.muSpin * h);
  b.x += b.vx * h;
  b.z += b.vz * h;
}

/* ── 球–球：法向弹性冲量 + 切向摩擦（throw） ── */
export function resolveBallPair(a: Body, b: Body, info: ShotInfo | null): void {
  const D = T.ballDiameter;
  const dx = b.x - a.x, dz = b.z - a.z;
  const d2 = dx * dx + dz * dz;
  if (d2 >= D * D || d2 < 1e-12) return;

  const d = Math.sqrt(d2);
  const nx = dx / d, nz = dz / d;

  // 先把重叠推开，否则下一帧还在重叠里
  const push = (D - d) * 0.5 + 1e-4;
  a.x -= nx * push; a.z -= nz * push;
  b.x += nx * push; b.z += nz * push;

  const vn = (a.vx - b.vx) * nx + (a.vz - b.vz) * nz;
  if (vn <= 0) return;                        // 已经在分开，不重复施加冲量

  if (info && info.firstContact === null && (a.id === 'cue' || b.id === 'cue')) {
    info.firstContact = a.id === 'cue' ? b.id : a.id;
  }

  const m = PHYS.m, R = BALL_R, I = 0.4 * m * R * R;
  const jn = (1 + PHYS.eBall) * vn * m * 0.5;
  a.vx -= (jn * nx) / m; a.vz -= (jn * nz) / m;
  b.vx += (jn * nx) / m; b.vz += (jn * nz) / m;
  pushEvent(info, 'ball', vn, { a: a.id, b: b.id });

  // 接触点表面速度之差 → 切向摩擦，这是 throw 的来源
  const cax = R * nx, caz = R * nz;
  const cbx = -R * nx, cbz = -R * nz;
  const ux = (a.vx + a.wy * caz) - (b.vx + b.wy * cbz);
  const uy = (a.wz * cax - a.wx * caz) - (b.wz * cbx - b.wx * cbz);
  const uz = (a.vz - a.wy * cax) - (b.vz - b.wy * cbx);
  const un = ux * nx + uz * nz;
  const tx = ux - un * nx;
  const tz = uz - un * nz;
  const tl = Math.hypot(tx, uy, tz);
  if (tl < 1e-9) return;

  const jtMag = Math.min(PHYS.muBall * jn, (tl * m) / 7);
  const px = (-tx / tl) * jtMag;
  const py = (-uy / tl) * jtMag;
  const pz = (-tz / tl) * jtMag;

  a.vx += px / m; a.vz += pz / m;
  b.vx -= px / m; b.vz -= pz / m;

  // 两个球的力矩恰好相同：Δω = (R·n × P)/I
  const tq = vCross(v3(R * nx, 0, R * nz), v3(px, py, pz));
  a.wx += tq.x / I; a.wy += tq.y / I; a.wz += tq.z / I;
  b.wx += tq.x / I; b.wy += tq.y / I; b.wz += tq.z / I;
}

/* ── 球–库：库鼻线当胶囊（端点圆角即袋口牙齿），法向弹性 + 切向摩擦 ── */
export function resolveCushions(
  b: Body,
  info: ShotInfo | null,
  cushion: number = DIFFICULTY.real.cushion,
): void {
  const R = BALL_R, m = PHYS.m, I = 0.4 * m * R * R;

  for (const seg of CUSHION_SEGMENTS) {
    const abx = seg.b.x - seg.a.x, abz = seg.b.z - seg.a.z;
    const len2 = abx * abx + abz * abz;
    const tp = CLAMP(((b.x - seg.a.x) * abx + (b.z - seg.a.z) * abz) / len2, 0, 1);
    const qx = seg.a.x + abx * tp, qz = seg.a.z + abz * tp;
    let dx = b.x - qx, dz = b.z - qz;
    let d = Math.hypot(dx, dz);
    if (d >= R) continue;
    if (d < 1e-6) { dx = -seg.n.x; dz = -seg.n.z; d = 1; }

    const nx = dx / d, nz = dz / d;          // 库 → 球心（指向台内）
    b.x += nx * (R - d);
    b.z += nz * (R - d);

    const vn = b.vx * nx + b.vz * nz;
    if (vn >= 0) continue;
    if (info) info.cushionContacts.add(b.id);

    const jn = -(1 + cushion) * vn * m;
    b.vx += (jn * nx) / m;
    b.vz += (jn * nz) / m;
    pushEvent(info, 'cushion', Math.abs(vn), { id: b.id });

    // 切向：库皮抓住球的横向表面速度，侧旋由此改变反弹角
    const tx = -nz, tz = nx;
    const cax = -R * nx, caz = -R * nz;
    const ut = (b.vx + b.wy * caz) * tx + (b.vz - b.wy * cax) * tz;
    if (Math.abs(ut) < 1e-6) continue;

    const jtMag = Math.min(PHYS.muCushion * Math.abs(jn), (Math.abs(ut) * m) / 3.5);
    const jt = -Math.sign(ut) * jtMag;
    b.vx += (jt * tx) / m;
    b.vz += (jt * tz) / m;
    b.wy += (R * jt) / I;                    // c × (jt·t) 只有 y 分量
  }
}

/* ── 落袋：球心穿过袋口线且在两颗牙之间才算进（见 mouthOf 的注释） ── */
export function checkPockets(
  bodies: Body[],
  tSec: number,
  info: ShotInfo,
  pottedAt: Record<string, number>,
  mouthBonus: number = DIFFICULTY.real.mouthBonus,
): void {
  for (const b of bodies) {
    if (!b.onTable) continue;
    for (const p of POCKETS) {
      const mo = p.mouth;
      const dx = b.x - mo.x, dz = b.z - mo.z;
      if (dx * mo.out.x + dz * mo.out.z < 0) continue;                       // 还没穿过袋口线
      if (Math.abs(dx * mo.tangent.x + dz * mo.tangent.z) > mo.halfWidth + mouthBonus) continue;  // 从牙缝外擦过
      b.onTable = false;
      b.vx = b.vz = b.wx = b.wy = b.wz = 0;
      b.pocket = p.id;
      info.potted.push(b.id);
      pottedAt[b.id] = tSec * 1000;
      info.t = tSec;                          // 落袋时刻用子步终点
      pushEvent(info, 'pot', 0, { id: b.id, pocket: p.id });
      break;
    }
  }
}

/* ── 掉出台面的兜底：平面物理不该发生，但被挤穿时要能发现 ── */
export function checkOffTable(bodies: Body[], info: ShotInfo): void {
  for (const b of bodies) {
    if (!b.onTable) continue;
    if (Math.abs(b.x) > HALF_L + BALL_R * 2 || Math.abs(b.z) > HALF_W + BALL_R * 2) {
      b.onTable = false;
      b.vx = b.vz = 0;
      info.offTable.push(b.id);
    }
  }
}

function resolveDifficulty(opts?: SimulateOptions): Difficulty {
  const d = opts && opts.difficulty;
  const base: Difficulty = typeof d === 'string' ? (DIFFICULTY[d] || DIFFICULTY.real) : (d || DIFFICULTY.real);
  return {
    label: base.label,
    cushion: opts && opts.cushion != null ? opts.cushion : base.cushion,
    mouthBonus: opts && opts.mouthBonus != null ? opts.mouthBonus : base.mouthBonus,
  };
}

/* ── 物理层唯一入口 ──
   layout: [{ id, kind, value, x, z, onTable? }]，不会被就地修改
   shot:   { yaw, power, elevation?, spin?{x,y} }
   opts:   可选；库边弹性 / 袋口宽容度。省略 = real 档。 */
export function simulateShot(layout: BallLayout[], shot?: Shot | null, opts?: SimulateOptions): ShotResult {
  const diff = resolveDifficulty(opts);
  const bodies = layout.filter(b => b.onTable !== false).map(initBody);
  const n = bodies.length;
  const info: ShotInfo = { firstContact: null, cushionContacts: new Set<string>(), potted: [], offTable: [], events: [], t: 0 };
  const pottedAt: Record<string, number> = Object.create(null);

  /** 记一个碰撞事件（给音效用）。撞得太密就丢掉，避免一杆开几百个对象 */
  const emit = (kind: string, tSec: number, speed: number, extra?: Partial<ShotEvent>): void => {
    if (info.events.length > 600) return;
    info.events.push({ kind, t: tSec, speed, ...(extra || {}) });
  };

  const shotIn: Shot = shot || {};
  const cue = bodies.find(b => b.id === 'cue');
  const speed0 = cue ? strikeCue(cue, shotIn) : 0;
  if (speed0 > 0) emit('strike', 0, speed0, { power: shotIn.power || 0 });

  // 推杆 / 连击启发式的输入量（只读，不改物理状态）
  const cueStart = cue ? { x: cue.x, z: cue.z } : null;
  const hintPower = CLAMP(shotIn.power == null ? 0 : shotIn.power, 0, 1);
  const hintElev = CLAMP(shotIn.elevation || 0, 0, 60);
  const hintFollow = CLAMP(shotIn.spin && shotIn.spin.y != null ? shotIn.spin.y : 0, -1, 1);
  const foulHints: FoulHint[] = [];
  let firstHitRecorded = false;

  const data: number[] = [];
  const pushFrame = (): void => { for (const b of bodies) data.push(b.x, b.z); };
  pushFrame();

  const h0 = PHYS.dt;
  let t = 0;
  let step = 0;
  let running = speed0 > 0;

  while (running && t < PHYS.maxTime) {
    // 快球按相对位移细分，保证一步走不到半个球
    let maxV = 0;
    for (const b of bodies) if (b.onTable) maxV = Math.max(maxV, Math.hypot(b.vx, b.vz));
    const sub = Math.max(1, Math.ceil((maxV * h0) / (BALL_R * 0.5)));
    const h = h0 / sub;

    for (let k = 0; k < sub; k++) {
      info.t = t;                                    // 碰撞事件的时刻
      for (const b of bodies) if (b.onTable) integrateBall(b, h);

      for (let i = 0; i < n; i++) {
        const a = bodies[i];
        if (!a.onTable) continue;
        for (let j = i + 1; j < n; j++) {
          if (bodies[j].onTable) resolveBallPair(a, bodies[j], info);
        }
      }

      // 首次碰球时记录母球行程，做推杆 / 连击的启发式判定（见 FOUL_HINT 注释）。
      // 在首次碰球的同一子步内发事件，保证事件时间仍然单调不减。
      if (!firstHitRecorded && info.firstContact !== null && cue && cueStart) {
        firstHitRecorded = true;
        const d0 = Math.hypot(cue.x - cueStart.x, cue.z - cueStart.z);
        if (hintPower >= FOUL_HINT.doubleHitMinPower
          && hintFollow >= FOUL_HINT.doubleHitMinFollow
          && d0 <= FOUL_HINT.doubleHitMaxDist * T.ballDiameter) {
          foulHints.push('doubleHit');
          emit('doubleHit', info.t, speed0, { note: '启发式：大力高杆 + 近距首碰，杆头二次触球' });
        }
        if (hintPower >= FOUL_HINT.pushMinPower
          && hintElev >= FOUL_HINT.pushMinElevation
          && d0 <= FOUL_HINT.pushMaxDist * T.ballDiameter) {
          foulHints.push('pushStroke');
          emit('pushStroke', info.t, speed0, { note: '启发式：满力大抬杆 + 近距首碰，杆头推着母球走' });
        }
      }

      for (const b of bodies) if (b.onTable) resolveCushions(b, info, diff.cushion);
      checkPockets(bodies, t + h, info, pottedAt, diff.mouthBonus);   // 位置已推到 t+h，落袋时刻也记 t+h
      checkOffTable(bodies, info);
      t += h;
    }

    // 把真停下来的球钉死，否则会一直爬行到 maxTime。
    // 注意：只看线速度不够 —— 正对着目标球打低杆时，母球速度恰好过零，
    // 如果这时被当成"静止"而清零，回旋也会一起没掉，加塞就永远拉不回来。
    // 滑移不为零就说明它下一步还会被自旋推着走。
    for (const b of bodies) {
      if (!b.onTable) continue;
      if (b.vx * b.vx + b.vz * b.vz >= PHYS.restSpeed * PHYS.restSpeed) continue;
      const slipX = b.vx + b.wz * BALL_R;
      const slipZ = b.vz - b.wx * BALL_R;
      if (slipX * slipX + slipZ * slipZ >= PHYS.slipEps * PHYS.slipEps) continue;
      b.vx = 0; b.vz = 0; b.wx = 0; b.wz = 0;
    }

    step++;
    if (step % PHYS.sampleEvery === 0) pushFrame();
    running = bodies.some(b => b.onTable && (b.vx !== 0 || b.vz !== 0));
  }

  for (const b of bodies) { b.wx = b.wy = b.wz = 0; }
  pushFrame();

  const finalPositions: Record<string, Vec2> = Object.create(null);
  for (const b of bodies) if (b.onTable) finalPositions[b.id] = { x: b.x, z: b.z };

  const frames = data.length / (n * 2) || 1;
  const frameMs = h0 * 1000 * PHYS.sampleEvery;

  return {
    shot: shotIn,
    firstContact: info.firstContact,
    cushionContacts: [...info.cushionContacts],
    potted: info.potted,
    offTable: info.offTable,
    finalPositions,
    durationMs: (frames - 1) * frameMs,
    pottedAt,
    pocketOf: Object.fromEntries(bodies.filter(b => b.pocket).map(b => [b.id, b.pocket as string])),
    events: info.events,
    track: { frameMs, ids: bodies.map(b => b.id), data: Float32Array.from(data) },
    foulHints,
  };
}
