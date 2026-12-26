/* 2D 全台俯视图 —— 纯 canvas 2D，按 WPBSA 尺寸比例画台框 / 袋口 / baulk 线 / D 区 / 点位 / 现役球，
   球色与 3D 台面一致（取自 layout 的 hex）；叠加当前辅助线（出球线 / 幽灵球 / 出射方向）与走位预览。
   不新增依赖、不引入外部资源。坐标约定与 3D 一致：x 沿台长（+x 黑球端在右），z 沿台宽（+z 在下），
   与 legacy 全台俯视「baulk 在左」的朝向一致。

   分成两层：src/view/map2d.ts（绘制，可在 node 下用假 ctx 单测）与 ui 层的开关按钮 / T 键接线。 */

import {
  BAULK_X,
  COLOURS,
  HALF_L,
  HALF_W,
  HOLE_CORNER_R,
  HOLE_MIDDLE_R,
  POCKETS,
  SPOTS,
  T,
} from '../core/table';
import type { BallLayout } from '../core/table';
import type { AimGuide, PreviewShot } from '../core/preview';

export interface Map2DView {
  /** 在台球位（含母球）；已落袋的（onTable === false）不画 */
  balls: readonly BallLayout[];
  /** 当前辅助线（可空） */
  guide?: AimGuide | null;
  /** 当前走位预览（可空，仅第 4 档且防抖算出后才有） */
  preview?: PreviewShot | null;
  /** 选中 / 合法目标球高亮（id 集合） */
  legalIds?: ReadonlySet<string> | null;
  selectedId?: string | null;
  /** 当前瞄准线（暖色细虚线）；guide 为空时也可单独画 */
  yaw?: number | null;
  /** 画布尺寸（CSS 像素） */
  width: number;
  height: number;
  /** 像素比（默认 1） */
  dpr?: number;
  /** 摆母球（手中球）时在 D 区给提示环 */
  placingCue?: boolean;
  /** 附加文字提示（如「2D 俯视 · 按 T 回 3D」） */
  caption?: string;
}

/** 台面（含木框）的世界坐标半宽 / 半高（mm），用于换算 画布 → 毫米 */
export const MAP_BOUNDS = Object.freeze({
  halfX: HALF_L + T.cushionDepth + T.railWidth,
  halfZ: HALF_W + T.cushionDepth + T.railWidth,
});

export interface MapTransform {
  /** 世界 mm → 画布 px */
  sx: (x: number) => number;
  sy: (z: number) => number;
  /** 每 mm 对应的像素数 */
  scale: number;
  cx: number;
  cy: number;
}

/** 计算把整张台（含木框）等比放进 width×height 的变换（留 pad 像素边距） */
export function fitTransform(width: number, height: number, pad = 10): MapTransform {
  const availW = Math.max(1, width - pad * 2);
  const availH = Math.max(1, height - pad * 2);
  const scale = Math.min(availW / (MAP_BOUNDS.halfX * 2), availH / (MAP_BOUNDS.halfZ * 2));
  const cx = width / 2, cy = height / 2;
  return {
    sx: (x: number) => cx + x * scale,
    sy: (z: number) => cy + z * scale,
    scale,
    cx,
    cy,
  };
}

const hexCss = (hex: number | undefined, fallback: string): string =>
  typeof hex === 'number' ? `#${hex.toString(16).padStart(6, '0')}` : fallback;

/** 一颗球的绘制色（与 3D 台面同源：layout 的 hex；红球缺省 #b00024） */
export function ballColour(b: Pick<BallLayout, 'kind' | 'hex'>): string {
  if (b.kind === 'cue') return hexCss(b.hex, '#f6f3e7');
  if (b.kind === 'red') return hexCss(b.hex, '#b00024');
  return hexCss(b.hex, '#888888');
}

/* 任意 2D 上下文的最小接口（浏览器 CanvasRenderingContext2D 与测试用的假 ctx 都满足） */
export interface Ctx2DLike {
  save(): void;
  restore(): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw?: boolean): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fill(): void;
  stroke(): void;
  fillText(text: string, x: number, y: number): void;
  setLineDash(segments: number[]): void;
  fillStyle: any;
  strokeStyle: any;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  font: string;
  textAlign: string;
  textBaseline: string;
  globalAlpha: number;
}

function polyline(ctx: Ctx2DLike, pts: readonly { x: number; z: number }[], tf: MapTransform): void {
  if (!pts.length) return;
  ctx.beginPath();
  ctx.moveTo(tf.sx(pts[0].x), tf.sy(pts[0].z));
  for (let i = 1; i < pts.length; i++) ctx.lineTo(tf.sx(pts[i].x), tf.sy(pts[i].z));
}

/** 画完整一帧：台面底图 + 辅助线 + 走位预览 + 球。只调 ctx 的 2D 基本图元。 */
export function drawMap2D(ctx: Ctx2DLike, v: Map2DView): void {
  const { width, height } = v;
  const tf = fitTransform(width, height, Math.max(8, Math.min(width, height) * 0.03));
  const R = T.ballDiameter / 2;

  ctx.save();
  ctx.globalAlpha = 1;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 背景（卡片底色）
  ctx.fillStyle = '#0b1218';
  ctx.fillRect(0, 0, width, height);

  // 木框外沿
  const frameX0 = tf.sx(-MAP_BOUNDS.halfX), frameX1 = tf.sx(MAP_BOUNDS.halfX);
  const frameY0 = tf.sy(-MAP_BOUNDS.halfZ), frameY1 = tf.sy(MAP_BOUNDS.halfZ);
  ctx.fillStyle = '#4d2c15';
  ctx.fillRect(frameX0, frameY0, frameX1 - frameX0, frameY1 - frameY0);

  // 台呢（击球区 = 库鼻线围成的矩形）
  const bedX0 = tf.sx(-HALF_L), bedX1 = tf.sx(HALF_L);
  const bedY0 = tf.sy(-HALF_W), bedY1 = tf.sy(HALF_W);
  ctx.fillStyle = '#0a5a3d';
  ctx.fillRect(bedX0, bedY0, bedX1 - bedX0, bedY1 - bedY0);

  // 库皮（木框内、库鼻线外的 50mm 深）颜色略亮
  const c0x = tf.sx(-MAP_BOUNDS.halfX + T.railWidth), c1x = tf.sx(MAP_BOUNDS.halfX - T.railWidth);
  const c0y = tf.sy(-MAP_BOUNDS.halfZ + T.railWidth), c1y = tf.sy(MAP_BOUNDS.halfZ - T.railWidth);
  ctx.strokeStyle = '#0c6444';
  ctx.lineWidth = Math.max(2, T.cushionDepth * tf.scale);
  // strokeRect 的线宽有一半露在矩形外：把矩形四边向内收半个线宽，库皮色才只落在木框与库鼻线之间
  const halfLW = ctx.lineWidth / 2;
  ctx.strokeRect(c0x + halfLW, c0y + halfLW, (c1x - c0x) - 2 * halfLW, (c1y - c0y) - 2 * halfLW);

  // 台呢边线
  ctx.strokeStyle = 'rgba(255,255,255,0.22)';
  ctx.lineWidth = 1;
  ctx.strokeRect(bedX0, bedY0, bedX1 - bedX0, bedY1 - bedY0);

  // baulk 线
  ctx.setLineDash([]);
  ctx.strokeStyle = 'rgba(232,238,244,0.55)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(tf.sx(BAULK_X), bedY0);
  ctx.lineTo(tf.sx(BAULK_X), bedY1);
  ctx.stroke();

  // D 区（baulk 线后侧的半圆）
  ctx.beginPath();
  ctx.arc(tf.sx(BAULK_X), tf.sy(0), T.dRadius * tf.scale, Math.PI / 2, Math.PI * 1.5);
  ctx.strokeStyle = 'rgba(232,238,244,0.55)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  if (v.placingCue) {
    ctx.beginPath();
    ctx.arc(tf.sx(BAULK_X), tf.sy(0), T.dRadius * tf.scale, Math.PI / 2, Math.PI * 1.5);
    ctx.fillStyle = 'rgba(123,216,255,0.14)';
    ctx.fill();
  }

  // 六个点位（小圆点）
  ctx.fillStyle = 'rgba(232,238,244,0.55)';
  for (const c of COLOURS) {
    const s = SPOTS[c.id];
    ctx.beginPath();
    ctx.arc(tf.sx(s.x), tf.sy(s.z), Math.max(1.2, 3 * tf.scale * 2), 0, Math.PI * 2);
    ctx.fill();
  }

  // 袋口
  for (const p of POCKETS) {
    const rr = (p.corner ? HOLE_CORNER_R : HOLE_MIDDLE_R) * tf.scale;
    ctx.beginPath();
    ctx.arc(tf.sx(p.x), tf.sy(p.z), rr, 0, Math.PI * 2);
    ctx.fillStyle = '#05070a';
    ctx.fill();
    ctx.strokeStyle = '#2a3138';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // 走位预览：母球/目标球轨迹带、其它球细带、停点环、进袋绿环
  if (v.preview) {
    const pv = v.preview;
    const band = (pts: readonly { x: number; z: number }[] | undefined, color: string, widthPx: number): void => {
      if (!pts || pts.length < 2) return;
      polyline(ctx, pts, tf);
      ctx.strokeStyle = color;
      ctx.lineWidth = widthPx;
      ctx.stroke();
    };
    for (const o of pv.others) band(o.points, 'rgba(159,180,196,0.38)', 1.2);
    band(pv.target?.points, 'rgba(255,209,102,0.72)', 2.2);
    band(pv.cue?.points, 'rgba(127,212,255,0.78)', 2.6);

    if (pv.cueStop) {
      ctx.beginPath();
      ctx.arc(tf.sx(pv.cueStop.x), tf.sy(pv.cueStop.z), Math.max(3, R * tf.scale), 0, Math.PI * 2);
      ctx.strokeStyle = '#7fd4ff';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
    if (pv.targetPotted) {
      const tp = pv.potted.find(p => p.id === pv.target?.id);
      if (tp) {
        ctx.beginPath();
        ctx.arc(tf.sx(tp.x), tf.sy(tp.z), Math.max(4, R * tf.scale * 1.1), 0, Math.PI * 2);
        ctx.strokeStyle = '#6bff9a';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }
  }

  // 当前辅助线
  if (v.guide) {
    const g = v.guide;
    const cue = v.balls.find(b => b.id === 'cue' && b.onTable !== false);
    if (cue) {
      // 杆指方向（暖色虚线）与出球方向（绿线）
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(tf.sx(cue.x), tf.sy(cue.z));
      ctx.lineTo(tf.sx(g.aimEnd.x), tf.sy(g.aimEnd.z));
      ctx.strokeStyle = 'rgba(255,226,168,0.85)';
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.setLineDash([]);

      if (g.shot.ballId) {
        ctx.beginPath();
        ctx.moveTo(tf.sx(cue.x), tf.sy(cue.z));
        ctx.lineTo(tf.sx(g.shotEnd.x), tf.sy(g.shotEnd.z));
        ctx.strokeStyle = 'rgba(75,224,168,0.9)';
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }

      // 幽灵球圈 + 目标球出射方向
      if (g.ghost) {
        ctx.beginPath();
        ctx.arc(tf.sx(g.ghost.x), tf.sy(g.ghost.z), Math.max(2.5, R * tf.scale), 0, Math.PI * 2);
        ctx.strokeStyle = '#ffd166';
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
      if (g.depart) {
        ctx.beginPath();
        ctx.moveTo(tf.sx(g.depart.from.x), tf.sy(g.depart.from.z));
        ctx.lineTo(tf.sx(g.depart.to.x), tf.sy(g.depart.to.z));
        ctx.strokeStyle = '#ffd166';
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
    }
  } else if (typeof v.yaw === 'number') {
    const cue = v.balls.find(b => b.id === 'cue' && b.onTable !== false);
    if (cue) {
      const len = 500;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(tf.sx(cue.x), tf.sy(cue.z));
      ctx.lineTo(tf.sx(cue.x + Math.cos(v.yaw) * len), tf.sy(cue.z + Math.sin(v.yaw) * len));
      ctx.strokeStyle = 'rgba(255,226,168,0.85)';
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // 球（后画，盖住轨迹；母球最后画，带描边）
  const onTable = v.balls.filter(b => b.onTable !== false);
  const ordered = [...onTable.filter(b => b.id !== 'cue'), ...onTable.filter(b => b.id === 'cue')];
  const ballR = Math.max(2.4, R * tf.scale);
  for (const b of ordered) {
    const x = tf.sx(b.x), y = tf.sy(b.z);
    const legal = !!v.legalIds && v.legalIds.has(b.id);
    const selected = v.selectedId === b.id;
    if (legal) {
      ctx.beginPath();
      ctx.arc(x, y, ballR + Math.max(1.5, ballR * 0.28), 0, Math.PI * 2);
      ctx.strokeStyle = selected ? '#ffd166' : 'rgba(232,238,244,0.36)';
      ctx.lineWidth = selected ? 2 : 1;
      ctx.stroke();
    }
    // 球体
    ctx.beginPath();
    ctx.arc(x, y, ballR, 0, Math.PI * 2);
    ctx.fillStyle = ballColour(b);
    ctx.fill();
    ctx.strokeStyle = b.id === 'cue' ? '#8b8574' : 'rgba(0,0,0,0.55)';
    ctx.lineWidth = b.id === 'cue' ? 1.4 : 1;
    ctx.stroke();
    // 高光点
    ctx.beginPath();
    ctx.arc(x - ballR * 0.3, y - ballR * 0.32, Math.max(0.6, ballR * 0.22), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fill();
  }

  // 底部说明文字（雾化底）
  if (v.caption) {
    const fs = Math.max(10, Math.min(12.5, width * 0.026));
    ctx.font = `500 ${fs}px ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif`;
    const tw = v.caption.length * fs * 0.62;
    const bx = width - tw - 30, by = height - fs - 22, bw = tw + 18, bh = fs + 10;
    ctx.fillStyle = 'rgba(4,6,10,0.62)';
    ctx.fillRect(bx, by, bw, bh);
    ctx.fillStyle = '#9fb4c4';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(v.caption, bx + 9, by + bh / 2 + 0.5);
  }

  ctx.restore();
}

/** 浏览器入口：把一帧画到给定 canvas（自动处理 DPR 与 CSS 尺寸） */
export function renderMap2D(canvas: HTMLCanvasElement, view: Omit<Map2DView, 'dpr'>): void {
  const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const w = Math.max(1, Math.round(view.width));
  const h = Math.max(1, Math.round(view.height));
  const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawMap2D(ctx as unknown as Ctx2DLike, { ...view, width: w, height: h, dpr });
}

export const DEFAULT_MAP_CAPTION = '2D 俯视 · T 回 3D';
