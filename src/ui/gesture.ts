/* T5 · 触屏手势的纯函数层（零 DOM / 零 THREE，可单测）。
   输入层（input.ts）把 pointer 事件喂成 GesturePointer 列表交给这里的判定，
   再把结果映射到 aim.yaw / view.height / view.pull / aim.powerPreset / aim.elevation。

   触摸手势约定（杆后视角，单指或双指）：
     · 单指短横拖           → 细调瞄准（yaw），灵敏度比鼠标低（默认 0.45×，可切「标准」）
     · 单指纵向长拖 / ⌘+拖   → 调相机眼高（上拖抬高、下拖趴低）
     · 双指捏合             → 改杆后距离 pull（张开拉近）
     · 双指上下滑           → 改力度预设（上滑加重）
     · 力度尺 / 击球按钮    → 直接设力度与出杆（不走这里的拖拽出杆）
   桌面鼠标沿用 legacy 的「未按键移动 = 瞄准、左键后拉 = 蓄力松手出杆」，不经过本模块。 */

export interface GesturePointer {
  id: number;
  x: number;
  y: number;
  /** 起始点（一根/多指手势的起点用于算总位移） */
  startX: number;
  startY: number;
  /** 按下后的毫秒时间戳（performance.now()） */
  startT: number;
}

/** 单指横拖瞄准的灵敏度倍率：柔和（默认，比鼠标低）/ 标准。 */
export const TOUCH_AIM_SCALE = Object.freeze({ soft: 0.45, norm: 1 });
export type TouchAimFeel = keyof typeof TOUCH_AIM_SCALE;

/** 单指手势变成「纵向调眼高」的判定：先满足纵向位移门槛且方向明显偏竖。 */
export const TOUCH_VERTICAL = Object.freeze({
  /** 从按下到此刻至少移动这么多 px 才能判方向（避免手抖误判） */
  decidePx: 10,
  /** 纵向位移超过横向位移这个倍数才判为竖拖 */
  ratio: 1.3,
  /** 竖拖眼高：每 px 多少 mm（与鼠标 ⌥+滚轮同量级，但手指行程短，放大一点） */
  mmPerPx: 1.6,
});

/** 单指拖拽的阶段：pending（还没判方向）/ aim（横拖瞄准）/ eye（纵拖调眼高）。 */
export type SinglePhase = 'pending' | 'aim' | 'eye';

export interface SingleDrag {
  phase: SinglePhase;
  /** 上一次回调时的指针位置（用来算增量）；null = 尚未建立基线 */
  lastX: number | null;
  lastY: number | null;
}

export function newSingleDrag(): SingleDrag {
  return { phase: 'pending', lastX: null, lastY: null };
}

/** 单指手势判定 + 增量。返回新的阶段、本帧瞄准 yaw 增量与眼高增量（px 为屏幕像素，右/下为正）。 */
export interface SingleResult {
  phase: SinglePhase;
  /** 本帧的横向瞄准像素（>=0 表示向右拖；调用方乘灵敏度后再加到 yaw） */
  aimDx: number;
  /** 本帧的竖拖像素（>=0 表示向下拖 = 压低眼高） */
  eyeDy: number;
}

/**
 * 单指拖拽：判定阶段并给出本帧增量。
 * @param drag 手势状态（就地更新）
 * @param x,y 当前指针坐标（CSS px）
 * @param startX,startY 手势起点
 * @param elapsedMs 从按下到现在的毫秒数
 */
export function stepSingleDrag(
  drag: SingleDrag, x: number, y: number, startX: number, startY: number, elapsedMs: number,
): SingleResult {
  if (drag.lastX == null || drag.lastY == null) {
    // 基线：第一次移动只记位置，不产生增量，避免把手抖当成瞄准
    drag.lastX = x;
    drag.lastY = y;
    return { phase: drag.phase, aimDx: 0, eyeDy: 0 };
  }

  const dx = x - drag.lastX;
  const dy = y - drag.lastY;
  drag.lastX = x;
  drag.lastY = y;

  if (drag.phase === 'pending') {
    const tx = x - startX, ty = y - startY;
    const ax = Math.abs(tx), ay = Math.abs(ty);
    if (Math.max(ax, ay) >= TOUCH_VERTICAL.decidePx) {
      // 长按（> 600ms）且纵向为主 → 调眼高；否则看主方向
      const longY = elapsedMs > 600 && ay >= ax;
      drag.phase = (longY || ay > ax * TOUCH_VERTICAL.ratio) ? 'eye' : 'aim';
    }
    return { phase: drag.phase, aimDx: 0, eyeDy: 0 };
  }
  if (drag.phase === 'aim') return { phase: 'aim', aimDx: dx, eyeDy: 0 };
  return { phase: 'eye', aimDx: 0, eyeDy: dy };
}

/** 触摸瞄准：横向像素 → yaw 增量。feel = soft（默认，0.45×）/ norm（1×）。纯函数。 */
export function touchAimDelta(
  yaw: number, dxPx: number, baseRate: number, feel: TouchAimFeel = 'soft',
): number {
  return yaw + dxPx * baseRate * TOUCH_AIM_SCALE[feel];
}

/** 触摸竖拖：纵向像素 → 新眼高（mm）。向下拖 = 压低眼高。纯函数。 */
export function touchEyeDelta(
  heightMm: number, dyPx: number, minHeight: number, maxHeight: number,
): number {
  const h = heightMm - dyPx * TOUCH_VERTICAL.mmPerPx;
  return Math.min(maxHeight, Math.max(minHeight, h));
}

/** 双指捏合：两指距离之比 → 新的镜头距离（拉近/推远）。张开（scale>1）→ 拉近（距离变小）。 */
export function pinchScale(
  dist: number, prevSpreadPx: number, spreadPx: number, minDist: number, maxDist: number,
): number {
  if (!(prevSpreadPx > 0) || !Number.isFinite(spreadPx) || !(spreadPx > 0)) return dist;
  const ratio = prevSpreadPx / spreadPx;              // 手指张开 spread 增大 → ratio < 1 → 距离变小
  const next = dist * ratio;
  return Math.min(maxDist, Math.max(minDist, next));
}

/** 双指（或单指在力度条上）上下滑：中点纵向位移 → 新力度预设（0..1）。上滑（dy<0）= 加重。 */
export function touchPowerDelta(power: number, dyPx: number, pxPerFull = 260): number {
  const next = power - dyPx / Math.max(1, pxPerFull);
  // 与 Z/X 的最小力度 + 1% 步进保持一致的夹取；上限 1
  const clamped = Math.min(1, Math.max(0.02, next));
  return Math.round(clamped * 1000) / 1000;
}

/** 竖直力度尺：把屏幕 y 坐标映射到力度（0..1，底部 = 0 / 顶部 = 1，夹取）。 */
export function powerFromRulerY(clientY: number, topPx: number, heightPx: number): number {
  if (!(heightPx > 0)) return 0.02;
  const t = 1 - (clientY - topPx) / heightPx;
  return Math.min(1, Math.max(0.02, t));
}

/** 两点距离（px）。 */
export function pointerSpread(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 两点中点（px）。 */
export function pointerMid(a: { x: number; y: number }, b: { x: number; y: number }): { x: number; y: number } {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** 双指手势的快照：够不够两指、当前 spread 与中点。 */
export interface TwoFinger {
  spread: number;
  midX: number;
  midY: number;
}

export function twoFingerOf(a: GesturePointer, b: GesturePointer): TwoFinger {
  return {
    spread: pointerSpread(a, b),
    midX: (a.x + b.x) / 2,
    midY: (a.y + b.y) / 2,
  };
}

/** 双指手势的「主导意图」：捏合（改变距离）还是上下滑（改力度）。
    返回本次是否按捏合处理：spread 变化 > 6px 且超过中点纵向变化 → pinch；否则 → power（若纵向变化 > 6px）。 */
export type TwoPhase = 'none' | 'pinch' | 'power';
export function classifyTwoFinger(
  prevSpread: number, spread: number, prevMidY: number, midY: number, thresholdPx = 6,
): TwoPhase {
  const dS = Math.abs(spread - prevSpread);
  const dY = Math.abs(midY - prevMidY);
  if (Math.max(dS, dY) < thresholdPx) return 'none';
  return dS >= dY ? 'pinch' : 'power';
}

/** 抬杆角循环档位（供「仰角」按钮点按使用）：0 → 5 → 10 → 15 → 20 → 30 → 45 → 60 → 0。 */
export const ELEV_STOPS: readonly number[] = Object.freeze([0, 5, 10, 15, 20, 30, 45, 60]);
export function nextElevation(elev: number): number {
  for (const e of ELEV_STOPS) if (e > elev + 0.05) return e;
  return ELEV_STOPS[0];
}

/** 力度尺预设刻度（点击即到）：与 DeepSnooker 式刻度对应。 */
export const POWER_STOPS: readonly number[] = Object.freeze([0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 1]);

/** 力度手感曲线：linear（线性）/ soft（柔和：低段更细腻，高段更陡）。纯函数，0..1。 */
export type PowerCurve = 'linear' | 'soft';
export function curvePower(p: number, curve: PowerCurve): number {
  const t = Math.min(1, Math.max(0, p));
  if (curve === 'soft') return Math.pow(t, 1.6);
  return t;
}
