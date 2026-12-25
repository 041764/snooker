/* 相机与出杆几何（纯函数 + 一份可变的相机/瞄准状态）—— 迁移自 legacy/snooker.html 07 段。
   机位位置全部按毫米计算（与物理层同源），不碰 THREE；视图层渲染前统一乘 m()。 */

import { BALL_R, T } from '../core/table';
import type { BallLayout, Vec2 } from '../core/table';

export const CLAMP = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export const CAM = Object.freeze({
  fov: 50,               // 垂直视场；比 T1 的 42° 宽，为的是后拉时杆不出画面
  eyeHeight: 230,        // 默认眼高（高于台呢，mm）
  eyeBack: 580,          // 眼在母球后方的默认距离（mm）
  eyeSide: 0,            // 眼相对杆线的横向偏移（mm）：骑在杆线上，杆与目标球都在画面正中
  lookAhead: 900,        // 注视点沿瞄准线前伸（mm）
  heightFalloff: 0.55,   // 不手动给眼高时，拉远抬高的幂次
  pullMin: 300,          // 镜头最近（mm）
  pullMax: 3600,         // 最远（mm）
  eyeMinHeight: 45,      // 眼高下限：能压到几乎贴着台呢
  eyeMaxHeight: 1100,
  near: 0.02,            // 米；拉近时杆会从身边掠过，近平面要给小
  orbitMax: 5600,        // 环绕最远：留在球房天花板以内（T4）
  pitchMin: 0.04,
  pitchMax: 1.47,
});

export interface AimState {
  yaw: number;                   // 瞄准方向（弧度，0 = +x，朝黑球端）
  targetId: string | null;       // Tab 选中的目标球（null = 未选）
  powerPreset: number;           // 键盘设定的力度（Z/X 调，Enter 出杆）
  elevation: number;             // 抬杆角（度）
  spin: { x: number; y: number }; // 击球点偏移（-1..1）
  power: number;                 // 当前后拉力度（0..1）
}

export const aim: AimState = {
  yaw: 0,
  targetId: null,
  powerPreset: 0.35,
  elevation: 0,
  spin: { x: 0, y: 0 },
  power: 0,
};

export type ViewMode = 'follow' | 'orbit';

export interface OrbitState {
  yaw: number;
  pitch: number;
  dist: number;
  target: { x: number; y: number; z: number };
  focusCue: boolean;             // true = 环绕中心每帧锁到母球
}

/** 视角状态：两种模式 + 5 个固定机位预设。 */
export const view: { mode: ViewMode; preset: string | null; pull: number; height: number } = {
  mode: 'follow',
  preset: '1',
  pull: CAM.eyeBack,
  height: CAM.eyeHeight,
};

export const orbit: OrbitState = {
  yaw: Math.PI / 2,
  pitch: 1.40,
  dist: 4400,
  target: { x: 0, y: 0, z: 0 },
  focusCue: false,
};

export interface PresetDef {
  label: string;
  mode: ViewMode;
  pull?: number;
  height?: number;
  yaw?: number;
  pitch?: number;
  dist?: number;
  target?: { x: number; y: number; z: number };
  focusCue?: boolean;
}

/** 固定机位。1/5 是 follow，2/3/4 是 orbit。
    T4 调过 2/3/4 的高度与距离：俯视把整张台（含木框与袋口）都收入画面，
    baulk 端与长边侧视压低一点，让球房墙面、两盏吊灯与桌腿进画。 */
export const PRESETS: Readonly<Record<string, PresetDef>> = Object.freeze({
  '1': { label: '杆后跟随', mode: 'follow', pull: CAM.eyeBack, height: CAM.eyeHeight },
  // yaw 取 +π/2：俯视时 baulk 端在屏幕左侧，和看真球台一个方向
  '2': { label: '全台俯视', mode: 'orbit', yaw: Math.PI / 2, pitch: 1.50, dist: 3350, target: { x: 0, y: -120, z: 40 }, focusCue: false },
  '3': { label: 'baulk 端', mode: 'orbit', yaw: Math.PI, pitch: 0.20, dist: 4100, target: { x: -160, y: 120, z: 0 }, focusCue: false },
  '4': { label: '长边侧视', mode: 'orbit', yaw: Math.PI / 2, pitch: 0.27, dist: 4500, target: { x: 0, y: 60, z: 0 }, focusCue: false },
  '5': { label: '母球特写', mode: 'follow', pull: 300, height: 80 },
});

export function applyPreset(key: string): boolean {
  const p = PRESETS[key];
  if (!p) return false;
  view.preset = key;
  view.mode = p.mode;
  if (p.mode === 'follow') {
    if (p.pull != null) view.pull = p.pull;
    if (p.height != null) view.height = p.height;
  } else {
    orbit.yaw = p.yaw ?? orbit.yaw;
    orbit.pitch = p.pitch ?? orbit.pitch;
    orbit.dist = p.dist ?? orbit.dist;
    orbit.target = { ...(p.target ?? orbit.target) };
    orbit.focusCue = !!p.focusCue;
  }
  return true;
}

/** 回到杆后跟随，但**保留**你调好的距离与眼高（C 键与“开始出杆自动回位”用它） */
export function returnToFollow(): void {
  view.mode = 'follow';
  view.preset = '1';
}

/** 把环绕中心换成新目标，但保持眼睛位置严格不变（画面零跳动）。 */
export function retargetOrbit(target: { x: number; y: number; z: number }): void {
  const eye = overheadPose({ yaw: orbit.yaw, pitch: orbit.pitch, dist: orbit.dist, target: orbit.target }).eye;
  const dx = eye.x - target.x;
  const dy = eye.y - target.y;
  const dz = eye.z - target.z;
  const dist = Math.hypot(dx, dy, dz) || 1;
  orbit.yaw = Math.atan2(dz, dx);
  orbit.pitch = Math.asin(CLAMP(dy / dist, -1, 1));
  orbit.dist = dist;
  orbit.target = { ...target };
}

/** `F`：环绕中心在母球与台面中心之间切 */
export function toggleOrbitFocus(cue: { x: number; z: number } | null | undefined): boolean {
  if (view.mode !== 'orbit') {
    detachToOrbit(cue);
    return orbit.focusCue;
  }
  view.preset = null;
  if (orbit.focusCue) {
    retargetOrbit({ x: 0, y: 0, z: 0 });
    orbit.focusCue = false;
  } else {
    const c = cue || { x: 0, z: 0 };
    retargetOrbit({ x: c.x, y: BALL_R, z: c.z });
    orbit.focusCue = true;
  }
  return orbit.focusCue;
}

/** 从“杆后跟随”无缝脱开成自由环绕：用当前机位反解球面参数，画面不跳。 */
export function detachToOrbit(cue: { x: number; z: number } | null | undefined): void {
  if (view.mode === 'orbit' || !cue) return;
  const pose = aimPose(aim.yaw, cue as BallLayout, view.pull, view.height);
  const dx = pose.eye.x - cue.x;
  const dy = pose.eye.y - BALL_R;
  const dz = pose.eye.z - cue.z;
  const dist = Math.hypot(dx, dy, dz) || 1;
  orbit.yaw = Math.atan2(dz, dx);
  orbit.pitch = Math.asin(CLAMP(dy / dist, -1, 1));
  orbit.dist = dist;
  orbit.target = { x: cue.x, y: BALL_R, z: cue.z };
  orbit.focusCue = true;
  view.mode = 'orbit';
  view.preset = null;
}

/** 沿瞄准方向的右手向量（f × up）。yaw=0 时为 +z。 */
export const rightOf = (yaw: number): Vec2 => ({ x: -Math.sin(yaw), z: Math.cos(yaw) });

/* ── 出杆行程：后拉越远打得越重 ── */
export const PULL = Object.freeze({
  min: 30,          // 后拉不足 30mm 视为取消，不出杆
  max: 240,         // 240mm 满力
  minPower: 0.02,   // 最小力度 160mm/s
  pxToMm: 1.5,      // 鼠标竖直方向 1px = 1.5mm 后拉
});

/** 后拉量（mm）→ 力度（0..1）。线性、越界夹取。纯函数。 */
export function powerFromPull(mm: number): number {
  const t = CLAMP((mm - PULL.min) / (PULL.max - PULL.min), 0, 1);
  return PULL.minPower + (1 - PULL.minPower) * t;
}

/* ── 瞄准灵敏度 ── */
export const AIM = Object.freeze({
  radPerPx: 0.0026,               // 粗调：≈0.149°/px
  fineScale: 0.1,                 // Shift 慢十倍
  keyRadPerSec: Math.PI / 2,      // A / D 转身：90°/s（Shift 时 ×0.1）
  refMm: 1.2,                     // 目标球处的线分辨率（mm/px）
  rateMin: 0.0003,                // rad/px 下限（远台）
  rateMax: 0.006,                 // rad/px 上限（贴脸）
  blendInner: 0.07,
  blendOuter: 0.16,
  thicknessStepMm: 2,             // Q / E 每按一次，接触点沿目标球表面移动 2mm
});

/** 鼠标水平位移 → 新 yaw。纯函数，Shift 时灵敏度降为 1/10。 */
export function applyAimDelta(yaw: number, dxPx: number, fine: boolean, rate?: number): number {
  const k = rate == null ? AIM.radPerPx : rate;
  return yaw + dxPx * k * (fine ? AIM.fineScale : 1);
}

/** ⌘/Ctrl + 垂直滑动 → 新抬杆角（0–60°）。往上滑 = 抬高后把。纯函数。 */
export const ELEV_PER_PX = 0.12;
export function elevationFromDrag(elev: number, dyPx: number): number {
  return CLAMP(elev - dyPx * ELEV_PER_PX, 0, 60);
}

/** ⌘/Ctrl + 滚轮 → 新抬杆角。一格（deltaY 100）= 1°。 */
export function elevationFromWheel(elev: number, deltaY: number): number {
  return CLAMP(elev - deltaY * 0.01, 0, 60);
}

/** 把任意二维偏移夹进单位圆（方向不变） */
export function clampSpin(x: number, y: number): { x: number; y: number } {
  const mag = Math.hypot(x, y);
  if (mag <= 1) return { x, y };
  return { x: x / mag, y: y / mag };
}

/** 盘上拖出的二维偏移（单位：盘半径）→ 击球点偏移（-1..1）。 */
export function spinFromDisc(dxPx: number, dyPx: number, radiusPx: number): { x: number; y: number } {
  return clampSpin(dxPx / radiusPx, -dyPx / radiusPx);
}

/** 塞盘偏移 → 物理击球点偏移（mm）。上界就是 PHYS.tipLimit·R。 */
export function tipOffsetMm(spin: { x: number; y: number }, tipLimit: number): { side: number; vertical: number } {
  const max = tipLimit * BALL_R;
  return { side: spin.x * max, vertical: spin.y * max };
}

export interface CameraPose {
  eye: { x: number; y: number; z: number };
  target: { x: number; y: number; z: number };
}

/** 趴姿机位：眼在母球后上方，注视点沿瞄准线前伸到球心高度。返回毫米坐标，不碰 THREE。 */
export function aimPose(yaw: number, cue: { x: number; z: number }, pull: number, height?: number): CameraPose {
  const p = CLAMP(pull, CAM.pullMin, CAM.pullMax);
  const h = CLAMP(
    height == null ? CAM.eyeHeight * Math.pow(p / CAM.eyeBack, CAM.heightFalloff) : height,
    CAM.eyeMinHeight,
    CAM.eyeMaxHeight,
  );
  const look = CAM.lookAhead * Math.max(1, p / CAM.eyeBack, h / CAM.eyeHeight);
  const fx = Math.cos(yaw), fz = Math.sin(yaw);
  const r = rightOf(yaw);
  const eye = {
    x: cue.x - fx * p + r.x * CAM.eyeSide,
    y: h,
    z: cue.z - fz * p + r.z * CAM.eyeSide,
  };
  return {
    eye,
    target: { x: eye.x + fx * look, y: BALL_R, z: eye.z + fz * look },
  };
}

/** 俯视/环绕机位：球面坐标转毫米。 */
export function overheadPose(o: { yaw: number; pitch: number; dist: number; target: { x: number; y: number; z: number } }): CameraPose {
  const cp = Math.cos(o.pitch), sp = Math.sin(o.pitch);
  return {
    eye: {
      x: o.target.x + o.dist * cp * Math.cos(o.yaw),
      y: o.target.y + o.dist * sp,
      z: o.target.z + o.dist * cp * Math.sin(o.yaw),
    },
    target: { x: o.target.x, y: o.target.y, z: o.target.z },
  };
}

/* 球房内壁（毫米）：环绕怎么拖、滚轮怎么放大，眼睛都不许穿出墙/天花板（T4 的球房是封闭的）。 */
export const ROOM_BOUNDS = Object.freeze({
  maxY: 3340,            // 天花 3.45m，留 10cm 余量
  maxX: 7200,
  maxZ: 6200,
  minY: 60,
});

/** 把机位夹回球房内（只动眼睛，注视点不变）。纯函数。 */
export function clampToRoom(pose: CameraPose): CameraPose {
  const e = pose.eye;
  const x = CLAMP(e.x, -ROOM_BOUNDS.maxX, ROOM_BOUNDS.maxX);
  const y = CLAMP(e.y, ROOM_BOUNDS.minY, ROOM_BOUNDS.maxY);
  const z = CLAMP(e.z, -ROOM_BOUNDS.maxZ, ROOM_BOUNDS.maxZ);
  if (x === e.x && y === e.y && z === e.z) return pose;
  return { eye: { x, y, z }, target: pose.target };
}

/** 当前机位（毫米）。 */
export function currentPose(cue: { x: number; z: number } | null | undefined): CameraPose {
  const c = cue || { x: 0, z: 0 };
  if (view.mode === 'follow') return aimPose(aim.yaw, c, view.pull, view.height);
  const target = orbit.focusCue ? { x: c.x, y: BALL_R, z: c.z } : orbit.target;
  return clampToRoom(overheadPose({ yaw: orbit.yaw, pitch: orbit.pitch, dist: orbit.dist, target }));
}

/* ── 沿瞄准方向的第一碰：返回 { dist, ballId }（ballId=null 表示先碰库边）。纯函数。 ── */
export function firstHit(
  cue: { x: number; z: number },
  dir: { x: number; z: number },
  balls: readonly BallLayout[],
): { dist: number; ballId: string | null } {
  let best = Infinity;
  let ballId: string | null = null;
  const reach = T.ballDiameter;
  for (const b of balls) {
    if (b.id === 'cue' || b.onTable === false) continue;
    const ox = b.x - cue.x;
    const oz = b.z - cue.z;
    const along = ox * dir.x + oz * dir.z;
    if (along <= 0) continue;
    const perp2 = ox * ox + oz * oz - along * along;
    if (perp2 > reach * reach) continue;
    const t = along - Math.sqrt(reach * reach - perp2);
    if (t > 0 && t < best) { best = t; ballId = b.id; }
  }
  const maxX = T.playLength / 2 - BALL_R;
  const maxZ = T.playWidth / 2 - BALL_R;
  let wall = Infinity;
  if (Math.abs(dir.x) > 1e-9) {
    const tx = ((dir.x > 0 ? maxX : -maxX) - cue.x) / dir.x;
    if (tx > 0) wall = Math.min(wall, tx);
  }
  if (Math.abs(dir.z) > 1e-9) {
    const tz = ((dir.z > 0 ? maxZ : -maxZ) - cue.z) / dir.z;
    if (tz > 0) wall = Math.min(wall, tz);
  }
  if (wall < best) return { dist: Math.max(1, wall), ballId: null };
  return { dist: Math.max(1, best), ballId };
}

export function firstHitDistance(cue: { x: number; z: number }, dir: { x: number; z: number }, balls: readonly BallLayout[]): number {
  return firstHit(cue, dir, balls).dist;
}

/** 当前后拉状态（按住左键时 active） */
export const charge: { active: boolean; pull: number } = { active: false, pull: 0 };

/** 按下的物理键，用于 A / D 粗调与塞盘方向键 */
export const held = new Set<string>();
