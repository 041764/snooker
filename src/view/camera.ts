/* 镜头控制器 —— 把"机位目标"变成有缓动的相机运动。
   - 离散切机位（预设 / 空格俯视 / 回杆后 / 离台后）：距离大 → 0.42s 缓入缓出平滑过渡；
   - 连续交互（拖拽环绕、滚轮、转身瞄准）：相邻两次目标变化间隔 < 120ms 或步子小 → 立即到位，保持 1:1 手感；
   - 回放（P）直接写 camera，下一帧 setGoal 时自动同步起点再过渡回来；
   - 出杆冻结：调用方在出杆期间不 tick；开始出杆时调 finish() 把未完成的过渡一步到位，避免冻结在半途。 */

import * as THREE from 'three';
import type { CameraPose } from './rig';
import { m } from './units';

export interface CamVec {
  x: number;
  y: number;
  z: number;
}

export interface CameraCtl {
  /** 设定目标机位（毫米）。immediate=true 时不缓动直接到位。 */
  setGoal(pose: CameraPose, immediate?: boolean): void;
  /** 每帧调用，推进缓动。dtSec 秒。 */
  tick(dtSec: number): void;
  /** 把未完成的过渡一步到位（出杆瞬间冻结前调用）。 */
  finish(): void;
  /** 当前相机实际所在（米）。 */
  readonly shown: { eye: CamVec; target: CamVec };
  readonly tweening: boolean;
}

const TRANSITION_SEC = 0.42;          // 机位切换时长（落在 0.3–0.5s）
const MIN_JUMP = 0.16;                // 米：小于它视为微调，直接到位
const JUMP_RATIO = 0.29;              // 或当前视距的 29%（滚轮单格 25% 不触发缓动）
const CONT_INTERVAL_MS = 110;         // 两次目标变化间隔小于它 → 视为拖拽/滚轮连续交互

const easeInOutCubic = (t: number): number =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

function toVec(p: { x: number; y: number; z: number }): any {
  return new THREE.Vector3(m(p.x), m(p.y), m(p.z));
}

function toPose(v: any): { x: number; y: number; z: number } {
  return { x: v.x, y: v.y, z: v.z };
}

export function createCameraCtl(camera: any): CameraCtl {
  const shown = { eye: new THREE.Vector3(), target: new THREE.Vector3() };
  const goal = { eye: new THREE.Vector3(), target: new THREE.Vector3() };
  let hasPose = false;
  let lastChangeAt = -1e9;
  let tween: {
    fromEye: any;
    fromTarget: any;
    toEye: any;
    toTarget: any;
    t: number;
  } | null = null;
  const _dir = new THREE.Vector3();

  const write = (): void => {
    camera.position.copy(shown.eye);
    camera.lookAt(shown.target);
  };

  /** 相机被外部（回放轨道机）挪过时，把 shown 同步成实际位置，避免下一次过渡从旧位置起步。 */
  const adoptExternal = (): void => {
    if (!hasPose) return;
    if (camera.position.distanceTo(shown.eye) < 1e-3) return;
    camera.getWorldDirection(_dir);
    const len = Math.max(0.5, shown.target.distanceTo(shown.eye));
    shown.eye.copy(camera.position);
    shown.target.copy(camera.position).addScaledVector(_dir, len);
    tween = null;
  };

  const snap = (eye: any, target: any): void => {
    tween = null;
    shown.eye.copy(eye);
    shown.target.copy(target);
    write();
  };

  const setGoal = (pose: CameraPose, immediate = false): void => {
    adoptExternal();
    const eye = toVec(pose.eye);
    const target = toVec(pose.target);
    const now = performance.now();

    if (!hasPose || immediate) {
      goal.eye.copy(eye);
      goal.target.copy(target);
      hasPose = true;
      lastChangeAt = now;
      snap(eye, target);
      return;
    }

    const goalJump = Math.max(eye.distanceTo(goal.eye), target.distanceTo(goal.target));
    if (goalJump < 1e-4) return;                  // 目标没变

    const shownJump = Math.max(eye.distanceTo(shown.eye), target.distanceTo(shown.target));
    const dist = Math.max(shown.eye.distanceTo(shown.target), eye.distanceTo(target));
    const threshold = Math.max(MIN_JUMP, JUMP_RATIO * dist);
    const continuous = now - lastChangeAt < CONT_INTERVAL_MS;

    goal.eye.copy(eye);
    goal.target.copy(target);
    lastChangeAt = now;

    if (tween) {
      if (goalJump <= threshold) {
        // 过渡途中目标连续微调（如杆后跟随下又动了一下鼠标）：只挪终点，保持节奏
        tween.toEye.copy(eye);
        tween.toTarget.copy(target);
        return;
      }
      if (!continuous) {
        // 过渡途中又切到另一机位：从当前位置重新起一段
        tween = {
          fromEye: shown.eye.clone(), fromTarget: shown.target.clone(),
          toEye: eye.clone(), toTarget: target.clone(), t: 0,
        };
        return;
      }
    }

    if (continuous || shownJump <= threshold) {
      snap(eye, target);
      return;
    }

    tween = {
      fromEye: shown.eye.clone(), fromTarget: shown.target.clone(),
      toEye: eye.clone(), toTarget: target.clone(), t: 0,
    };
  };

  const tick = (dtSec: number): void => {
    if (!tween) return;
    tween.t = Math.min(1, tween.t + Math.max(0, dtSec) / TRANSITION_SEC);
    const k = easeInOutCubic(tween.t);
    shown.eye.lerpVectors(tween.fromEye, tween.toEye, k);
    shown.target.lerpVectors(tween.fromTarget, tween.toTarget, k);
    write();
    if (tween.t >= 1) tween = null;
  };

  const finish = (): void => {
    if (!tween) return;
    snap(goal.eye, goal.target);
  };

  return {
    setGoal,
    tick,
    finish,
    get shown() {
      return { eye: toPose(shown.eye), target: toPose(shown.target) };
    },
    get tweening() {
      return tween !== null;
    },
  };
}
