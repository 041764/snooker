/* 辅助线 / 接触点放大镜 / 走位预览 —— 纯逻辑部分（零 DOM / 零 WebGL / 零全局状态）。
   迁移自 legacy/snooker.html 07 段的 firstHit 与「走位预览」段（trackPath / 路径总长 / 签名），
   并把放大镜的显示条件与取景抽成纯函数。渲染在 src/view/aids.ts，防抖在视图层。 */

import { BALL_R, POCKETS, T } from './table';
import type { BallLayout, Vec2 } from './table';
import { shotDirection, simulateShot } from './physics';
import type { Shot, ShotResult, SimulateOptions } from './physics';

/* ── 辅助线档位：0 无 / 1 出球线 / 2 +幽灵球 / 3 +接触点放大镜 / 4 +走位预览 ── */
export const AID_LEVELS = 5;
export const LINE_LEVEL = 1;
export const GHOST_LEVEL = 2;
/** 接触点放大镜从第 3 档开始出现 */
export const MAGNIFIER_LEVEL = 3;
/** 走位预览从第 4 档开始出现 */
export const PREVIEW_LEVEL = 4;

/** 各档文案（L 键 toast 与 store.aidLabel 共用） */
export const AID_LABELS: readonly string[] = Object.freeze([
  '关闭',
  '出球线',
  '出球线 + 幽灵球',
  '出球线 + 幽灵球 + 接触点放大镜',
  '以上全部 + 走位预览',
]);

/** 下一档（循环）：0→1→2→3→4→0；越界输入也安全回绕 */
export function nextAidLevel(level: number): number {
  const n = Number.isFinite(level) ? Math.trunc(level) : 0;
  return (((n + 1) % AID_LEVELS) + AID_LEVELS) % AID_LEVELS;
}

/** 档位文案；未知档位回落到「关闭」 */
export function aidLabelFor(level: number): string {
  return AID_LABELS[level] || AID_LABELS[0];
}
/** 走位预览的防抖时长（ms）。一次 simulateShot 约 6–7ms，停住瞄准才重算。 */
export const PREVIEW_DEBOUNCE_MS = 180;
/** 「其它被打动的球」路径总长阈值（mm）：动得太少的球不画带子 */
export const PREVIEW_MIN_MOVE_MM = 30;
/** 幽灵球辅助线里目标球出射方向示意线的长度（mm） */
export const GHOST_DEPART_MM = 320;

/* ── 第一碰 ─────────────────────────────────────────────── */

export interface Hit {
  /** 母球球心沿 dir 走到接触点（或库边）的距离（mm） */
  dist: number;
  /** 撞到的球 id；null = 先碰库边 */
  ballId: string | null;
  kind: 'ball' | 'cushion';
}

/**
 * 从 cue 沿 dir 出发，第一个碰到的球或库边。迁移自 legacy 07 段的 firstHit。
 * 球算“挡住”的条件：球心到射线距离 ≤ 球径（2R）；库边按球心能到的边界算（袋口忽略）。
 * 纯函数：dir 会被归一化；已落袋（onTable === false）的球与母球自己不算。
 */
export function firstHit(
  cue: Vec2,
  dir: Vec2,
  balls: readonly BallLayout[],
): Hit {
  const dl = Math.hypot(dir.x, dir.z);
  if (dl < 1e-12) return { dist: 1, ballId: null, kind: 'cushion' };
  const dx = dir.x / dl, dz = dir.z / dl;

  let best = Infinity;
  let ballId: string | null = null;
  const reach = T.ballDiameter;                 // 2R
  for (const b of balls) {
    if (b.id === 'cue' || b.onTable === false) continue;
    const ox = b.x - cue.x;
    const oz = b.z - cue.z;
    const along = ox * dx + oz * dz;
    if (along <= 0) continue;
    const perp2 = ox * ox + oz * oz - along * along;
    if (perp2 > reach * reach) continue;
    const t = along - Math.sqrt(reach * reach - perp2);
    if (t > 0 && t < best) { best = t; ballId = b.id; }
  }

  const maxX = T.playLength / 2 - BALL_R;
  const maxZ = T.playWidth / 2 - BALL_R;
  let wall = Infinity;
  if (Math.abs(dx) > 1e-9) {
    const tx = ((dx > 0 ? maxX : -maxX) - cue.x) / dx;
    if (tx > 0) wall = Math.min(wall, tx);
  }
  if (Math.abs(dz) > 1e-9) {
    const tz = ((dz > 0 ? maxZ : -maxZ) - cue.z) / dz;
    if (tz > 0) wall = Math.min(wall, tz);
  }

  if (wall < best) return { dist: Math.max(1, wall), ballId: null, kind: 'cushion' };
  return { dist: Math.max(1, best), ballId, kind: ballId ? 'ball' : 'cushion' };
}

export function firstHitDistance(cue: Vec2, dir: Vec2, balls: readonly BallLayout[]): number {
  return firstHit(cue, dir, balls).dist;
}

/* ── 辅助线（出球线 + 幽灵球 + 目标球出射方向）──────────── */

export interface AimGuideOptions {
  spin?: { x: number; y: number };
  elevation?: number;
}

export interface AimGuide {
  /** 杆指方向（单位向量，= (cos yaw, sin yaw)） */
  aimDir: Vec2;
  /** 实际出球方向（含 squirt，与物理同源：shotDirection） */
  shotDir: Vec2;
  /** 沿杆指方向的第一碰（暖色线） */
  aim: Hit;
  /** 沿实际出球方向的第一碰（绿色线） */
  shot: Hit;
  /** 幽灵球：母球撞上目标球那一刻的母球球心；没碰到球为 null */
  ghost: Vec2 | null;
  /** 被撞目标球的位置与 id；没碰到球为 null */
  targetPos: Vec2 | null;
  targetId: string | null;
  /** 目标球出射方向示意（从目标球球心沿接触法线方向，长 GHOST_DEPART_MM） */
  depart: { from: Vec2; dir: Vec2; to: Vec2; length: number } | null;
  /** 两条辅助线的终点（渲染直接用） */
  aimEnd: Vec2;
  shotEnd: Vec2;
}

/**
 * 当前瞄准的辅助线几何（对应 legacy 辅助线第 1–2 档）：
 *   1 档：出球线（杆指方向 + 计入 squirt 的实际方向两条线，都是 firstHit 到第一碰为止）；
 *   2 档：再加幽灵球位置 + 目标球出射方向（接触瞬间两球心连线方向）。
 * 纯函数：不读 aim 全局，显式给出 cue / yaw / 击球点 / 抬杆。
 */
export function aimGuide(
  cue: Vec2,
  yaw: number,
  balls: readonly BallLayout[],
  opts: AimGuideOptions = {},
): AimGuide {
  const spin = opts.spin ?? { x: 0, y: 0 };
  const elevation = opts.elevation ?? 0;
  const aimDir = { x: Math.cos(yaw), z: Math.sin(yaw) };
  const shotDir = shotDirection({ yaw, spin, elevation });
  const aim = firstHit(cue, aimDir, balls);
  const shot = firstHit(cue, shotDir, balls);

  const aimEnd = { x: cue.x + aimDir.x * aim.dist, z: cue.z + aimDir.z * aim.dist };
  const shotEnd = { x: cue.x + shotDir.x * shot.dist, z: cue.z + shotDir.z * shot.dist };

  const obj = shot.ballId ? balls.find(b => b.id === shot.ballId) ?? null : null;
  if (!obj) {
    return {
      aimDir, shotDir, aim, shot,
      ghost: null, targetPos: null, targetId: null, depart: null,
      aimEnd, shotEnd,
    };
  }

  const ghost = { x: cue.x + shotDir.x * shot.dist, z: cue.z + shotDir.z * shot.dist };
  const gx = obj.x - ghost.x, gz = obj.z - ghost.z;
  const gl = Math.hypot(gx, gz) || 1;
  const departDir = { x: gx / gl, z: gz / gl };
  const depart = {
    from: { x: obj.x, z: obj.z },
    dir: departDir,
    to: { x: obj.x + departDir.x * GHOST_DEPART_MM, z: obj.z + departDir.z * GHOST_DEPART_MM },
    length: GHOST_DEPART_MM,
  };
  return {
    aimDir, shotDir, aim, shot,
    ghost, targetPos: { x: obj.x, z: obj.z }, targetId: obj.id, depart,
    aimEnd, shotEnd,
  };
}

/* ── 接触点放大镜（显示条件 + 取景）──────────────────────── */

/** 放大镜取景参数：独立窄视场相机从正上方俯视接触瞬间的两颗球 */
export const MAGNIFIER = Object.freeze({
  size: 240,        // 小窗边长（px）
  margin: 18,       // 距屏幕右下角的边距（px）
  height: 400,      // 相机高度（mm）
  fov: 12,          // 视场角（度）
});

/**
 * 放大镜是否显示：档位 ≥ 3（第 3、4 档都带放大镜）**且**瞄准线上有球。
 * 没碰到球（先碰库边）时返回 false，不显示空窗。
 */
export function shouldShowMagnifier(
  level: number,
  aimLine: Pick<Hit, 'ballId'> | null | undefined,
): boolean {
  return level >= MAGNIFIER_LEVEL && !!aimLine && !!aimLine.ballId;
}

export interface MagnifierPose {
  /** 相机俯视的中心：接触瞬间两球心连线的中点（mm，y 恒为 0） */
  center: Vec2;
  /** 画面上方 = 实际出球方向（让图与台面方向一致） */
  up: Vec2;
  height: number;
  fov: number;
}

/** 放大镜取景：对准幽灵球与目标球连线的中点，从正上方俯视；没有可看的接触点返回 null。 */
export function magnifierPose(
  guide: Pick<AimGuide, 'ghost' | 'targetPos' | 'shotDir'>,
): MagnifierPose | null {
  if (!guide.ghost || !guide.targetPos) return null;
  return {
    center: {
      x: (guide.ghost.x + guide.targetPos.x) / 2,
      z: (guide.ghost.z + guide.targetPos.z) / 2,
    },
    up: { x: guide.shotDir.x, z: guide.shotDir.z },
    height: MAGNIFIER.height,
    fov: MAGNIFIER.fov,
  };
}

/* ── 走位预览：用真实物理算当前这一杆 ──────────────────── */

export interface PreviewShotOptions extends SimulateOptions {
  /** 「其它被打动的球」的最小路径总长（mm），默认 PREVIEW_MIN_MOVE_MM */
  minMoveMm?: number;
  /** 轨迹采样步长（每隔几帧取一点），默认 2 → 约 60Hz 的点列 */
  sampleStride?: number;
}

export type PreviewRole = 'cue' | 'target' | 'other';

export interface PreviewBallTrack {
  id: string;
  role: PreviewRole;
  /** 轨迹采样点（从出杆前位置开始；进袋就截断在过袋口处；至少 2 点） */
  points: Vec2[];
  /** 停点；进袋或不在台面为 null */
  end: Vec2 | null;
  potted: boolean;
  /** 进袋的袋口（渲染在袋口画绿环用） */
  pocket: { id: string; x: number; z: number } | null;
  /** 路径总长（mm） */
  lengthMm: number;
}

export interface PreviewPot {
  id: string;
  pocketId: string;
  /** 袋口中心（mm）——绿环落点 */
  x: number;
  z: number;
}

export interface PreviewShot {
  shot: Shot;
  /** 真实的物理结果（与真正出杆同一个 simulateShot） */
  result: ShotResult;
  /** 母球轨迹（必有一个，只要母球在台上） */
  cue: PreviewBallTrack | null;
  /** 第一目标球（母球第一碰到的球）的轨迹；没碰到球为 null */
  target: PreviewBallTrack | null;
  /** 其它被打动的球：路径总长 ≥ minMoveMm，不含母球与第一目标球 */
  others: PreviewBallTrack[];
  /** 母球停点（进袋为 null） */
  cueStop: Vec2 | null;
  /** 所有进袋的球与袋口（含母球） */
  potted: PreviewPot[];
  /** 第一目标球是否进袋 */
  targetPotted: boolean;
}

/** 从物理结果里取一颗球的轨迹点（进袋就截断在 pottedAt 那一帧；首尾点必含）。 */
export function trackPath(res: ShotResult, id: string, stride = 2): Vec2[] | null {
  const n = res.track.ids.length;
  const i = res.track.ids.indexOf(id);
  if (i < 0) return null;
  const data = res.track.data;
  const frames = Math.floor(data.length / (n * 2));
  if (frames < 1) return null;
  let stop = frames - 1;
  const potAt = res.pottedAt[id];
  if (potAt != null && res.track.frameMs > 0) {
    stop = Math.min(stop, Math.max(0, Math.ceil(potAt / res.track.frameMs)));
  }
  const step = Math.max(1, Math.floor(stride));
  const idxs: number[] = [];
  for (let f = 0; f < stop; f += step) idxs.push(f);
  idxs.push(stop);
  const pts: Vec2[] = [];
  for (const f of idxs) {
    const o = (f * n + i) * 2;
    pts.push({ x: data[o], z: data[o + 1] });
  }
  return pts.length >= 2 ? pts : null;
}

/** 折线总长（mm） */
export function pathLength(pts: readonly Vec2[] | null | undefined): number {
  if (!pts || pts.length < 2) return 0;
  let L = 0;
  for (let i = 1; i < pts.length; i++) {
    L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  }
  return L;
}

function buildTrack(
  res: ShotResult,
  id: string,
  role: PreviewRole,
  stride: number,
  layoutById: ReadonlyMap<string, BallLayout>,
): PreviewBallTrack | null {
  const pts = trackPath(res, id, stride);
  if (!pts) return null;
  const start = layoutById.get(id);
  if (start && Math.hypot(pts[0].x - start.x, pts[0].z - start.z) > 1e-6) {
    // 轨迹从出杆前的位置出发（物理第一帧就是初始位置，这里只是保险）
    pts.unshift({ x: start.x, z: start.z });
  }
  const potted = res.potted.includes(id);
  const fp = res.finalPositions[id];
  const end = !potted && fp ? { x: fp.x, z: fp.z } : null;
  if (end) {
    const last = pts[pts.length - 1];
    if (Math.hypot(last.x - end.x, last.z - end.z) > 1e-6) pts.push(end);
  }
  const pid = potted ? res.pocketOf[id] : undefined;
  const pk = pid ? POCKETS.find(p => p.id === pid) : undefined;
  return {
    id,
    role,
    points: pts,
    end,
    potted,
    pocket: pk ? { id: pk.id, x: pk.x, z: pk.z } : null,
    lengthMm: pathLength(pts),
  };
}

/**
 * 走位预览：拿真实物理把「当前这一杆」算一遍（与出杆同一个 simulateShot，确定性），
 * 返回适合渲染的轨迹点列与停点：
 *   - cue   ：母球轨迹 + 停点（进袋则无停点，袋口见 potted）
 *   - target：第一目标球轨迹（res.firstContact），进袋时 pocket 给出袋口坐标
 *   - others：其它被打动的球（路径总长 ≥ minMoveMm）
 *   - potted：所有进袋球及其袋口中心
 * layout 不会被修改；opts 透传物理选项（difficulty / cushion / mouthBonus）。
 */
export function previewShot(
  layout: readonly BallLayout[],
  shot: Shot,
  opts: PreviewShotOptions = {},
): PreviewShot {
  const { minMoveMm = PREVIEW_MIN_MOVE_MM, sampleStride = 2, ...simOpts } = opts;
  const result = simulateShot(layout as BallLayout[], shot, simOpts);

  const byId = new Map<string, BallLayout>();
  for (const b of layout) byId.set(b.id, b);
  const onTable = (id: string): boolean => byId.get(id)?.onTable !== false;

  const cue = onTable('cue') ? buildTrack(result, 'cue', 'cue', sampleStride, byId) : null;
  const targetId = result.firstContact;
  const target = targetId ? buildTrack(result, targetId, 'target', sampleStride, byId) : null;

  const others: PreviewBallTrack[] = [];
  for (const b of layout) {
    if (b.id === 'cue' || b.id === targetId || b.onTable === false) continue;
    const tr = buildTrack(result, b.id, 'other', sampleStride, byId);
    if (tr && tr.lengthMm >= minMoveMm) others.push(tr);
  }
  others.sort((a, b) => b.lengthMm - a.lengthMm);

  const potted: PreviewPot[] = [];
  for (const id of result.potted) {
    const pid = result.pocketOf[id];
    const pk = pid ? POCKETS.find(p => p.id === pid) : undefined;
    if (pk) potted.push({ id, pocketId: pk.id, x: pk.x, z: pk.z });
  }

  const cueStop = result.finalPositions['cue']
    ? { x: result.finalPositions['cue'].x, z: result.finalPositions['cue'].z }
    : null;

  return {
    shot,
    result,
    cue,
    target,
    others,
    cueStop,
    potted,
    targetPotted: !!targetId && result.potted.includes(targetId),
  };
}

/**
 * 预览的缓存签名：瞄准/击球点/抬杆/力度/母球位置/台面摆位任一变化都换签名。
 * 防抖（180ms）在视图层做，这里只给纯字符串，便于测试「不同输入 → 不同签名」。
 */
export function previewSignature(
  shot: Shot,
  cue: Vec2,
  balls: readonly BallLayout[],
): string {
  const spin = shot.spin ?? { x: 0, y: 0 };
  const parts: string[] = [
    (shot.yaw ?? 0).toFixed(4),
    (spin.x ?? 0).toFixed(3),
    (spin.y ?? 0).toFixed(3),
    Math.round(shot.elevation ?? 0).toString(),
    (shot.power ?? 0).toFixed(3),
    cue.x.toFixed(1),
    cue.z.toFixed(1),
  ];
  for (const b of balls) {
    if (b.onTable === false) continue;
    parts.push(`${b.id}:${b.x.toFixed(0)},${b.z.toFixed(0)}`);
  }
  return parts.join('|');
}
