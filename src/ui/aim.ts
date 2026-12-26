/* 瞄准辅助（07 段的可玩性优化部分）—— 只读 rig 的 aim 状态，显式接收 frame/balls，
   不依赖会话与 DOM，方便以后单测。 */

import { T } from '../core/table';
import type { BallLayout } from '../core/table';
import { isOn, labelOf } from '../core/rules';
import type { Frame } from '../core/rules';
import type { Shot } from '../core/physics';
import { AIM, CLAMP, PULL, aim, firstHit } from '../view/rig';
import type { AimState } from '../view/rig';

export function legalTargets(frame: Frame, balls: readonly BallLayout[]): BallLayout[] {
  const cue = balls.find(b => b.id === 'cue');
  const list = balls.filter(b => b.onTable !== false && isOn(frame, b.id));
  if (!cue) return list;
  return list.sort((a, b) => (
    Math.atan2(a.z - cue.z, a.x - cue.x) - Math.atan2(b.z - cue.z, b.x - cue.x)
  ));
}

/** Tab 选中的目标球；失效（被进袋 / 不再合法）时返回 null */
export function selectedTarget(frame: Frame, balls: readonly BallLayout[]): BallLayout | null {
  const id = aim.targetId;
  if (!id) return null;
  const b = balls.find(x => x.id === id);
  if (!b || b.onTable === false || !isOn(frame, id)) return null;
  return b;
}

/** Tab / Shift+Tab：在合法球之间循环，并把瞄准线指向球心 */
export function selectNextTarget(frame: Frame, balls: readonly BallLayout[], step: number): BallLayout | null {
  const cue = balls.find(b => b.id === 'cue');
  const list = legalTargets(frame, balls);
  if (!cue || !list.length) return null;
  const cur = list.findIndex(b => b.id === aim.targetId);
  const next = cur < 0 ? 0 : (cur + step + list.length) % list.length;
  const t = list[next];
  aim.targetId = t.id;
  aim.yaw = Math.atan2(t.z - cue.z, t.x - cue.x);
  return t;
}

export function clearTarget(): void {
  aim.targetId = null;
}

/** 瞄准线相对选中目标球心的垂直偏移（带符号，mm）。0 = 满球，±26.25 = 半颗，±52.5 = 擦边。 */
export function contactOffsetMm(frame: Frame, balls: readonly BallLayout[], a: AimState = aim): number | null {
  const cue = balls.find(b => b.id === 'cue');
  const t = selectedTarget(frame, balls);
  if (!cue || !t) return null;
  const dx = t.x - cue.x, dz = t.z - cue.z;
  return dx * Math.sin(a.yaw) - dz * Math.cos(a.yaw);
}

export function thicknessLabel(off: number): string {
  const a = Math.abs(off);
  if (a < 3) return '满球';
  if (a < 15) return '厚';
  if (a < 30) return '半颗';
  if (a < 45) return '薄';
  return '擦边';
}

/** Q / E：让瞄准线相对目标球心的垂直偏移精确移动 step mm，与距离无关。 */
export function nudgeThickness(frame: Frame, balls: readonly BallLayout[], sign: number): number | null {
  const cue = balls.find(b => b.id === 'cue');
  const t = selectedTarget(frame, balls);
  if (!cue || !t) return null;
  const dx = t.x - cue.x, dz = t.z - cue.z;
  const d = Math.hypot(dx, dz);
  if (d < T.ballDiameter) return null;

  const cur = contactOffsetMm(frame, balls);
  if (cur == null) return null;
  const want = cur + sign * AIM.thicknessStepMm;
  const ratio = CLAMP(want / d, -0.999, 0.999);
  aim.yaw = Math.atan2(dz, dx) + Math.asin(ratio);
  return contactOffsetMm(frame, balls);
}

/** 当前瞄准灵敏度（rad/px）：参考球 = Tab 选中的 → 瞄准线上第一颗 → 最近的合法球。 */
export function aimRate(frame: Frame, balls: readonly BallLayout[]): number {
  const cue = balls.find(b => b.id === 'cue');
  if (!cue) return AIM.radPerPx;
  const ux = Math.cos(aim.yaw), uz = Math.sin(aim.yaw);

  let ref = selectedTarget(frame, balls);
  if (!ref) {
    const hit = firstHit(cue, { x: ux, z: uz }, balls);
    if (hit.ballId) ref = balls.find(b => b.id === hit.ballId) || null;
  }

  let perp: number;
  if (ref) {
    perp = Math.abs((ref.x - cue.x) * uz - (ref.z - cue.z) * ux);
  } else {
    perp = Infinity;
    for (const b of balls) {
      if (b.onTable === false || !isOn(frame, b.id)) continue;
      const dx = b.x - cue.x, dz = b.z - cue.z;
      if (dx * ux + dz * uz <= 0) continue;                 // 只看前方的球
      const p = Math.abs(dx * uz - dz * ux);
      if (p < perp) { perp = p; ref = b; }
    }
  }
  if (!ref) return AIM.radPerPx;

  const dist = Math.hypot(ref.x - cue.x, ref.z - cue.z);
  if (dist < 1) return AIM.radPerPx;
  const fine = CLAMP(AIM.refMm / dist, AIM.rateMin, AIM.rateMax);
  const inner = T.ballDiameter, outer = T.ballDiameter * 4;
  const t = CLAMP((outer - perp) / (outer - inner), 0, 1);
  return AIM.radPerPx + (fine - AIM.radPerPx) * t;
}

/** 击球点文字（中杆 / 高杆 · 右塞 63%） */
export function spinLabel(spin: { x: number; y: number }): string {
  const mag = Math.hypot(spin.x, spin.y);
  if (mag < 0.08) return '中杆';
  const parts: string[] = [];
  if (spin.y > 0.15) parts.push('高杆');
  else if (spin.y < -0.15) parts.push('低杆');
  if (spin.x > 0.15) parts.push('右塞');
  else if (spin.x < -0.15) parts.push('左塞');
  return `${parts.length ? parts.join(' · ') : '中杆'} ${Math.round(mag * 100)}%`;
}

export function targetReadout(frame: Frame, balls: readonly BallLayout[]): { target: string; thickness: string } {
  const t = selectedTarget(frame, balls);
  const off = contactOffsetMm(frame, balls);
  return {
    target: t ? labelOf(t.id) : '未选（Tab 选球）',
    thickness: off == null ? '—' : `${off >= 0 ? '+' : ''}${off.toFixed(1)}mm ${thicknessLabel(off)}`,
  };
}

/** 把当前瞄准状态固化成一次出杆描述。 */
export function shotFromAim(power: number, a: AimState = aim): Shot {
  return {
    yaw: a.yaw,
    power,
    elevation: a.elevation,
    spin: { x: a.spin.x, y: a.spin.y },
  };
}

/** Z / X：调整键盘力度预设（Shift 时 ±10%）。返回新预设。 */
export function nudgePowerPreset(sign: number, coarse: boolean): number {
  const step = coarse ? 0.1 : 0.01;
  aim.powerPreset = CLAMP(+(aim.powerPreset + sign * step).toFixed(4), PULL.minPower, 1);
  return aim.powerPreset;
}

/** 哪些球是合法目标（给高亮环用） */
export function legalTargetIds(frame: Frame, balls: readonly BallLayout[]): Set<string> {
  const s = new Set<string>();
  for (const b of balls) if (b.onTable !== false && isOn(frame, b.id)) s.add(b.id);
  return s;
}

