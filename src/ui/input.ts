/* 07/08 输入层 —— 迁移自 legacy/snooker.html 的 bindView / updateAimKeys / 键盘处理 / 手中球点选。
   键位与行为与 legacy 保持一致；出杆播放中除 R 外全部锁定。
   所有位移一律用 movementX/Y：指针锁定后 clientX/clientY 是冻住的。 */

import * as THREE from 'three';
import { BALL_R } from '../core/table';
import {
  AIM,
  CAM,
  PULL,
  aim,
  applyAimDelta,
  charge,
  detachToOrbit,
  elevationFromDrag,
  elevationFromWheel,
  held,
  orbit,
  powerFromPull,
  retargetOrbit,
  returnToFollow,
  toggleOrbitFocus,
  view,
  applyPreset,
  PRESETS,
  clampSpin,
  spinFromDisc,
} from '../view/rig';
import { placeCamera } from '../view/basic';
import type { Stage } from '../view/basic';
import { U } from '../view/units';
import { cycleDifficulty, store, toggleAidLine, aidLabel } from './store';
import {
  aimRate,
  legalTargets,
  nudgePowerPreset,
  nudgeThickness,
  selectNextTarget,
  shotFromAim,
} from './aim';
import {
  state as STATE,
  beginPlaceCueBall,
  cancelPlaceCueBall,
  placeCueBallAt,
  play,
  refreshAimUI,
  refreshHud,
  refreshNotice,
  refreshScore,
  restartGame,
  resetScoreHistory,
  startReplay,
  startShot,
  undoPractice,
  cancelCharge,
  concede,
  nextDrill,
  toggleKeepTable,
  cueBall as cueBallOf,
  cycleMode,
  callManualMiss,
  duelHooks,
  aiLocked,
} from './session';
import {
  askChoice,
  helpShown,
  hideHelp,
  hideScorecard,
  promptShown,
  scorecardShown,
  toast,
  toggleHelp,
  bindSpinPad,
} from './hud';
import { audio, ensureAudio, setVolume, toggleMute } from './audio';
import { labelOf } from '../core/rules';
import {
  classifyTwoFinger,
  newSingleDrag,
  pinchScale,
  stepSingleDrag,
  touchAimDelta,
  touchEyeDelta,
  touchPowerDelta,
  twoFingerOf,
  type GesturePointer,
} from './gesture';
import { effectivePower, touchState, toggleFullscreen } from './controls';

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** A / D 转身（Shift 细调）；方向键调击球点（指针锁定时塞盘够不着，所以键盘必须有） */
export function updateAimKeys(dtSec: number): void {
  if (play.active) return;
  if (aiLocked()) return;                        // T13：AI 回合 / 待判 Miss 时不响应方向键
  const fine = held.has('ShiftLeft') || held.has('ShiftRight');
  let turn = 0;
  if (held.has('KeyA')) turn -= 1;
  if (held.has('KeyD')) turn += 1;
  if (turn !== 0) aim.yaw += turn * AIM.keyRadPerSec * dtSec * (fine ? AIM.fineScale : 1);

  const SPIN_RATE = 0.6;                  // 每秒 0.6（盘半径的倍数）
  let sx = 0, sy = 0;
  if (held.has('ArrowLeft')) sx -= 1;
  if (held.has('ArrowRight')) sx += 1;
  if (held.has('ArrowUp')) sy += 1;
  if (held.has('ArrowDown')) sy -= 1;
  if (sx !== 0 || sy !== 0) {
    aim.spin = clampSpin(
      aim.spin.x + sx * SPIN_RATE * dtSec,
      aim.spin.y + sy * SPIN_RATE * dtSec,
    );
    refreshAimUI();
  }
}

/** 空格：当前机位 ⇄ 全台俯视（记得上一个预设，再按一次回去） */
let lastPreset = '1';
/** 视图同步用观察者：视角变化（空格 / C / 1–5 / 右键环绕脱离）后回调，供顶栏按钮刷新按下态 */
let viewWatcher: (() => void) | null = null;
export function setViewWatcher(fn: (() => void) | null): void { viewWatcher = fn; }
let lastMode = '';
export function syncViewMode(): void {
  const key = `${view.mode}|${view.preset ?? ''}`;
  if (key === lastMode) return;
  lastMode = key;
  viewWatcher?.();
}
export function toggleView(stage: Stage): void {
  if (view.preset === '2') {
    applyPreset(lastPreset === '2' ? '1' : lastPreset);
  } else {
    lastPreset = view.preset || '1';
    applyPreset('2');
  }
  placeCamera(stage, cueBallOf());
}

export interface InputHooks {
  /** T 键 / 左下「2D 俯视」按钮：切换 2D 全台俯视图 */
  toggleMap?: () => void;
  /** B 键 / 顶部「球型」按钮：训练球形面板（T8） */
  toggleDrills?: () => void;
  /** I 键 / 顶部「摆球」按钮：手动摆球编辑器（T8） */
  toggleEditor?: () => void;
  /** 当前是否被 T8 的弹层（球形面板 / 编辑器 / 教程卡片）占用键盘 */
  overlayOpen?: () => boolean;
  /** T8 弹层开着时把按键转交给它；返回 true = 已处理 */
  overlayKey?: (e: KeyboardEvent) => boolean;
  /** 教程 / 弹层期间锁住出杆相关的输入（鼠标瞄准、蓄力、Tab 等） */
  inputLocked?: () => boolean;
  /** 事件钩子：给教程的 check(state) 记「用过 Q/E、Z/X、撤销」等（T8） */
  events?: InputEvents;
  /** T5：Esc 时先关球桌设置菜单：返回 true = 菜单开着（已关掉，不再继续其它 Esc 动作） */
  menuShown?: () => boolean;
  closeMenu?: () => void;
  /** T5：预设有变化（Z/X / 滑轮 / 按钮）后同步外部控件 */
  onPowerPreset?(v: number): void;
  /** T5：强制唤醒音频（按钮点击走 window pointerdown 已够，这里留给非指针触发） */
  enableAudio?(): void;
}

/** T8：输入层报告给教程状态机的动作事件（纯记录，不影响原有行为） */
export interface InputEvents {
  thickness?(off: number | null): void;
  power?(preset: number): void;
  shot?(): void;
  undo?(): void;
}

/** 绑定输入。返回每帧要调用的 tick。 */
export function bindInput(stage: Stage, hooks: InputHooks = {}): { tick: (dtSec: number) => void; syncCamera: () => void } {
  const canvas = stage.canvas;
  const camera = stage.camera;
  const drag = { btn: -1 };
  const locked = (): boolean => document.pointerLockElement === canvas;

  /* ═══ T5：触摸 / 笔的统一指针手势（pointerType !== 'mouse'） ═══
     多指表 pts 里存每个按下指针的起点与最新坐标（CSS px）。
     阶段：1 指 → single（短横拖 = 细调瞄准；纵拖 = 眼高）
           2 指 → two（捏合 = 改杆后距离；上下滑 = 改力度；松到 1 指后该指重新计基线，避免跳变） */
  const pts = new Map<number, GesturePointer>();
  let single: ReturnType<typeof newSingleDrag> | null = null;
  let two: { spread: number; midY: number } | null = null;
  let touchActive = false;                 // 当前 canvas 上有非鼠标指针按下
  let longPressTimer = 0;                  // 长按提示（「纵拖调眼高」）

  const isTouchLike = (e: PointerEvent): boolean => e.pointerType === 'touch' || e.pointerType === 'pen';
  const sortedPts = (): GesturePointer[] => Array.from(pts.values());

  /** 两指都抬起 / 回落到单指后，用剩下那根指重新建立基线，避免手势切换时画面跳动 */
  const rebaseSingle = (p: GesturePointer): void => {
    single = newSingleDrag();
    single.lastX = p.x;
    single.lastY = p.y;
    p.startX = p.x;
    p.startY = p.y;
    p.startT = performance.now();
    two = null;
  };

  const clearTouch = (): void => {
    pts.clear();
    single = null;
    two = null;
    touchActive = false;
    clearTimeout(longPressTimer);
  };

  /** 一次触摸移动：把单指/双指的状态变化映射到瞄准 / 眼高 / 距离 / 力度。纯判定在 gesture.ts。 */
  const onTouchMove = (now: number): void => {
    if (play.active || lockedOut() || STATE.placingCue) return;
    const list = sortedPts();
    if (list.length >= 2) {
      const a = list[0], b = list[1];
      const tf = twoFingerOf(a, b);
      if (!two) { two = { spread: tf.spread, midY: tf.midY }; return; }
      // 两指的 pointermove 是分开到的：每根指只走了一半距离。所以只在「从上次提交点累计的位移」
      // 超过门槛时才提交一次并应用，否则保持参考点不变（把两次半程移动累积起来）。
      const kind = classifyTwoFinger(two.spread, tf.spread, two.midY, tf.midY);
      if (kind === 'none') return;
      const prevSpread = two.spread;
      const dMidY = tf.midY - two.midY;
      two.spread = tf.spread;
      two.midY = tf.midY;
      if (kind === 'pinch') {
        // 捏合 / 张开 = 改杆后距离（杆后模式改 view.pull，环绕模式改 orbit.dist）
        if (view.mode === 'orbit') {
          orbit.dist = pinchScale(orbit.dist, prevSpread, tf.spread, 900, 12000);
        } else {
          view.pull = pinchScale(view.pull, prevSpread, tf.spread, CAM.pullMin, CAM.pullMax);
          placeCamera(stage, cueBallOf());
        }
        refreshHud();
      } else {
        // 双指上下滑 = 改力度预设（上滑加重）
        const v = touchPowerDelta(aim.powerPreset, dMidY);
        if (v !== aim.powerPreset) {
          aim.powerPreset = v;
          store.set('powerPreset', v);
          refreshHud();
          hooks.events?.power?.(v);
        }
      }
      return;
    }
    const p = list[0];
    if (!p || !single) return;
    const r = stepSingleDrag(single, p.x, p.y, p.startX, p.startY, now - p.startT);
    if (r.phase === 'aim' && r.aimDx !== 0) {
      // 单指短横拖 = 细调瞄准：灵敏度比鼠标低（柔和 0.45×，可在 ⚙ 球桌设置切「标准」）
      aim.yaw = touchAimDelta(aim.yaw, r.aimDx, aimRate(STATE.game.frame, STATE.balls), touchState.feel);
    } else if (r.phase === 'eye' && r.eyeDy !== 0) {
      // 单指纵拖 = 调相机眼高（上拖抬高、下拖趴低）；只影响杆后模式
      view.height = touchEyeDelta(view.height, r.eyeDy, CAM.eyeMinHeight, CAM.eyeMaxHeight);
      returnToFollow();
      placeCamera(stage, cueBallOf());
      refreshHud();
    }
  };

  canvas.addEventListener('contextmenu', e => e.preventDefault());

  document.addEventListener('pointerlockchange', () => {
    const on = locked();
    document.body.classList.toggle('locked', on);
    if (!on) {
      // 解锁（比如按了 Esc）时如果还按着左键，把这次后拉作废，否则杆会一直举着
      charge.active = false;
      charge.pull = 0;
      aim.power = 0;
      drag.btn = -1;
      canvas.style.cursor = 'default';
      refreshHudAndBar();
    }
  });

  function requestLock(): void {
    if (locked()) return;
    try {
      const p = canvas.requestPointerLock && canvas.requestPointerLock();
      if (p && typeof p.catch === 'function') p.catch(() => {});   // Esc 后 1s 内会被拒，忽略
    } catch {
      /* 浏览器不支持就照常跑，只是会滑到屏幕边缘 */
    }
  }

  function refreshHudAndBar(): void {
    refreshHud();
  }

  const lockedOut = (): boolean => !!hooks.inputLocked && hooks.inputLocked();
  const overlayOn = (): boolean => !!hooks.overlayOpen && hooks.overlayOpen();

  canvas.addEventListener('pointerdown', e => {
    if (play.active) return;
    if (aiLocked()) return;                              // T13：AI 回合 / 待判 Miss 时不蓄力、不摆母球
    if (lockedOut()) return;                             // T8：编辑器 / 球形面板 / 教程等占用输入
    if (STATE.placingCue) { drag.btn = -1; return; }     // 摆母球时不拉杆，顺手清掉按键态
    if (promptShown() || scorecardShown()) return;       // 弹层开着时不许出杆

    // T5：触摸 / 笔走手势分支，不进桌面鼠标的「按住后拉出杆」路径
    if (isTouchLike(e)) {
      if (e.pointerType === 'pen' && e.button === 2) return;     // 笔的侧键不参与
      const now = performance.now();
      pts.set(e.pointerId, {
        id: e.pointerId, x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, startT: now,
      });
      try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      e.preventDefault();
      if (pts.size === 1) {
        single = newSingleDrag();
        single.lastX = e.clientX;
        single.lastY = e.clientY;
        two = null;
        touchActive = true;
        clearTimeout(longPressTimer);
        longPressTimer = window.setTimeout(() => {
          if (touchActive && pts.size === 1 && !play.active) toast('纵拖调眼高 · 双指上下滑调力度 · 双指捏合改距离');
        }, 620);
      } else if (pts.size >= 2) {
        clearTimeout(longPressTimer);
        const list = sortedPts();
        const tf = twoFingerOf(list[0], list[1]);
        two = { spread: tf.spread, midY: tf.midY };
        single = null;
      }
      return;
    }

    // 开始出杆就回到杆线：杆法只能沿着杆判断，侧看开枪必然是错的。
    if (e.button === 0 && view.mode === 'orbit') {
      returnToFollow();
      placeCamera(stage, cueBallOf());
      toast('回到杆后');
    }
    // 蓄力中途按右键 = 取消这一杆
    if (e.button === 2 && (charge.active || charge.pull > 0)) {
      cancelCharge('已取消这一杆');
      drag.btn = -1;
      canvas.style.cursor = 'default';
      return;
    }

    drag.btn = e.button;
    if (e.button === 0) {
      // T5：单击不再自动锁定鼠标 —— 新顶栏 / 力度尺 / 按钮要随时可点（锁定后所有点击都被 canvas 吞掉）。
      // 需要无限瞄准时双击画面进入指针锁定（Esc 解锁），与 legacy 的 movementX 瞄准完全兼容。
      charge.active = true;
      charge.pull = 0;
      canvas.style.cursor = 'grabbing';
    }
    if (!locked()) {
      try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    }
  });

  canvas.addEventListener('pointermove', e => {
    if (play.active) return;
    if (aiLocked()) return;
    if (lockedOut()) return;
    if (STATE.placingCue) return;
    if (isTouchLike(e) || pts.has(e.pointerId)) {
      const p = pts.get(e.pointerId);
      if (!p) return;
      p.x = e.clientX;
      p.y = e.clientY;
      onTouchMove(performance.now());
      return;
    }
    const dx = e.movementX || 0;
    const dy = e.movementY || 0;

    // ⌘/Ctrl + 上下滑动 = 抬杆（优先于其它分支，且不碰 yaw）
    if (e.metaKey || e.ctrlKey) {
      aim.elevation = elevationFromDrag(aim.elevation, dy);
      refreshHud();
      return;
    }

    // 未按键：指针锁定后鼠标水平位移就是瞄准（无限瞄准）；未锁定时不动视角，
    // 避免普通移动鼠标就带着相机绕母球猛转（改用 A/D、Q/E、Tab、微调条或双击锁定后瞄准）。
    if (drag.btn < 0) {
      if (locked()) aim.yaw = applyAimDelta(aim.yaw, dx, e.shiftKey, aimRate(STATE.game.frame, STATE.balls));
      return;
    }

    // 按住左键：向下拖 = 后拉（超过满行程就硬停，不把杆拉出画面）
    if (drag.btn === 0 && charge.active) {
      charge.pull = clamp(charge.pull + dy * PULL.pxToMm, 0, PULL.max);
      aim.power = charge.pull >= PULL.min ? powerFromPull(charge.pull) : 0;
      refreshHud();
      return;
    }

    // 右键：环绕。从“杆后跟随”拉起来时反解球面参数，画面不跳；环绕中心统一到母球。
    if (drag.btn === 2) {
      if (locked()) { try { document.exitPointerLock?.(); } catch { /* ignore */ } }
      const cue = cueBallOf();
      detachToOrbit(cue);
      if (!orbit.focusCue && cue) {
        retargetOrbit({ x: cue.x, y: BALL_R, z: cue.z });
        orbit.focusCue = true;
      }
      orbit.yaw -= dx * 0.0052;
      orbit.pitch = clamp(orbit.pitch + dy * 0.0045, 0.05, 1.45);
      placeCamera(stage, cue);
      syncViewMode();
    }
  });

  const release = (e: PointerEvent): void => {
    if (isTouchLike(e) || pts.has(e.pointerId)) {
      pts.delete(e.pointerId);
      try { if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      clearTimeout(longPressTimer);
      const rest = sortedPts();
      if (rest.length === 1) rebaseSingle(rest[0]);       // 双指 → 单指：剩下的那根重新计基线
      else if (rest.length === 0) clearTouch();
      return;
    }
    if (STATE.placingCue) { drag.btn = -1; return; }     // 摆母球时不发杆，顺手清掉按键态
    if (promptShown() || scorecardShown()) return;
    const wasCharging = charge.active && drag.btn === 0;
    if (e.pointerId !== undefined && canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
    drag.btn = -1;
    canvas.style.cursor = 'default';
    if (!wasCharging) return;

    charge.active = false;
    const pull = charge.pull;
    charge.pull = 0;
    aim.power = 0;
    refreshHud();
    if (pull < PULL.min) return;              // 点一下、或者拉太少 → 取消，不出杆
    if (startShot(shotFromAim(powerFromPull(pull)))) hooks.events?.shot?.();
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', e => {
    if (isTouchLike(e) || pts.has(e.pointerId)) {
      // 触摸被打断（系统手势等）：只清手势态，不触发任何出杆
      pts.delete(e.pointerId);
      if (pts.size === 0) clearTouch();
      return;
    }
    // 指针被系统抢走（切窗口等）时不能当成松手出杆
    cancelCharge();
    drag.btn = -1;
    canvas.style.cursor = 'default';
  });
  canvas.style.cursor = 'default';

  // T5：触屏设备标一个 body.touch 类（CSS 用来隐藏 hover 提示）；第一次触摸时补上
  if (typeof window !== 'undefined' && ('ontouchstart' in window || (navigator.maxTouchPoints || 0) > 0)) {
    document.body.classList.add('touch');
  }
  canvas.addEventListener('pointerdown', e => {
    if (isTouchLike(e)) document.body.classList.add('touch');
  }, { capture: true });

  // T5：双击画面 = 切换指针锁定（无限瞄准）；点顶栏按钮不受影响
  canvas.addEventListener('dblclick', e => {
    if (isTouchLike(e as unknown as PointerEvent) || STATE.placingCue) return;
    if (locked()) { try { document.exitPointerLock?.(); } catch { /* ignore */ } }
    else { requestLock(); toast('鼠标已锁定（Esc 解锁）'); }
  });

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    if (play.active) return;
    const step = clamp(e.deltaY, -140, 140);    // 触控板捏合会给出很大的 deltaY

    // ⌥/Alt + 滚轮 = 眼高（趴下去看接触点）。滚上去 = 站起来。
    if (e.altKey) {
      view.height = clamp(view.height - step * 0.45, CAM.eyeMinHeight, CAM.eyeMaxHeight);
      returnToFollow();
      placeCamera(stage, cueBallOf());
      refreshHud();
      return;
    }

    // ⌘/Ctrl + 滚轮 = 抬杆。与 ⌘+垂直拖动是同一个控制。
    if (e.metaKey || e.ctrlKey) {
      aim.elevation = elevationFromWheel(aim.elevation, step);
      refreshHud();
      return;
    }

    // 无修饰 = 镜头远近
    const k = Math.exp(step * 0.0016);
    if (view.mode === 'orbit') {
      orbit.dist = clamp(orbit.dist * k, 900, 12000);
    } else {
      view.pull = clamp(view.pull * k, CAM.pullMin, CAM.pullMax);
    }
    placeCamera(stage, cueBallOf());
  }, { passive: false });

  /* ── 手中球（H）：点画面在 D 区内放下母球 ── */
  const raycaster = new THREE.Raycaster();
  const tablePlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -BALL_R * U);
  const hitPoint = new THREE.Vector3();

  canvas.addEventListener('pointerup', e => {
    if (aiLocked()) return;
    if (!STATE.placingCue || play.active) return;
    if (e.button !== 0) { cancelPlaceCueBall(); return; }   // 右键取消
    if (document.pointerLockElement === canvas) {
      toast('按 Esc 解锁后再点 D 区放母球');
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    raycaster.setFromCamera(ndc, camera);
    if (raycaster.ray.intersectPlane(tablePlane, hitPoint)) {
      if (!placeCueBallAt(hitPoint.x / U, hitPoint.z / U)) toast('那个位置放不下');
    }
    cancelPlaceCueBall();
  });

  bindSpinPad({
    disabled: () => play.active,
    onSpin: (dx, dy, r) => {
      aim.spin = spinFromDisc(dx, dy, r);
      refreshAimUI();
    },
    onReset: () => {
      aim.spin = { x: 0, y: 0 };
      refreshAimUI();
    },
  });

  // 第一次用户操作时把音频上下文唤醒（浏览器策略）
  window.addEventListener('pointerdown', ensureAudio);
  window.addEventListener('keydown', ensureAudio);

  window.addEventListener('keydown', e => {
    // T5：输入框 / 下拉框（瞄准辅助 select）里的按键不抢：空格不会误触发俯视，L 不会误切档
    const tgt = e.target as HTMLElement | null;
    const inField = !!tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'SELECT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable);
    // T5：U 全屏（不与 legacy 的 F=环绕中心冲突）；菜单 / 输入框里除外
    if ((e.key === 'u' || e.key === 'U') && !inField && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (!play.active && !overlayOn()) { e.preventDefault(); toggleFullscreen(); return; }
    }
    // T8：编辑器 / 球形面板 / 教程卡片开着时，按键先交给弹层；不再进入原有出杆键位
    if (overlayOn()) {
      const handled = hooks.overlayKey ? hooks.overlayKey(e) : true;
      if (handled) { e.preventDefault(); e.stopPropagation(); return; }
      // handled === false：教程进行中，按键继续走下面的正常键位（由教程步骤判定）
    }
    // T5：球桌设置菜单开着时，Esc 先关菜单（其它键照常，比如 M 改模式后菜单会重画）
    if (e.key === 'Escape' && hooks.menuShown?.()) { hooks.closeMenu?.(); e.preventDefault(); return; }
    // 局末记分卡 / 弹层开着时，任意键就是“继续”或忽略
    if (scorecardShown()) {
      e.preventDefault();
      hideScorecard();
      return;
    }
    if (promptShown()) return;                     // 弹层等鼠标点
    if (helpShown() && e.key !== 'Escape') return; // 帮助开着时不响应其它键；Esc 要能关掉它

    if (inField) return;                           // 输入框 / 下拉框自己处理按键（Enter、方向键等）
    // T11/T13：好友房激活时，本地会话命令键（M/G/R/H/N/K/B/I/Backspace…）交给房间接管，
    // 不能让它们改写本地 frame/balls 而与服务端权威状态分叉。视角/瞄准键照常。
    if (duelHooks.interceptKey && duelHooks.interceptKey(e.key)) { e.preventDefault(); return; }
    // T：2D 全台俯视图 ⇄ 3D（不改任何会话/瞄准状态；开着时仍然可以在 2D 里瞄准、出杆）
    if ((e.key === 't' || e.key === 'T') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      hooks.toggleMap?.();
      return;
    }
    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault();                  // 空格默认会滚页面
      if (!play.active) toggleView(stage);
      return;
    }
    if (e.key.startsWith('Arrow')) e.preventDefault();   // 方向键调塞盘，别让页面滚
    if (play.active) { held.add(e.code); return; }

    // 固定机位 1–5
    if (e.key >= '1' && e.key <= '5' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      applyPreset(e.key);
      placeCamera(stage, cueBallOf());
      toast(`${e.key} · ${PRESETS[e.key].label}`);
      return;
    }
    // C 回杆后跟随（保留调好的距离与眼高）
    if (e.key === 'c' || e.key === 'C') {
      returnToFollow();
      placeCamera(stage, cueBallOf());
      toast('C · 杆后跟随');
      return;
    }
    // L 辅助线开关
    if (e.key === 'l' || e.key === 'L') {
      toggleAidLine();
      toast(`辅助线：${aidLabel()}`);
      return;
    }
    // P 慢镜回放最近一杆
    if (e.key === 'p' || e.key === 'P') {
      if (!startReplay()) toast('还没有可回放的杆');
      else toast('慢镜回放中…');
      return;
    }
    // O 袋口宽容度
    if (e.key === 'o' || e.key === 'O') {
      toast(`袋口宽容度：${cycleDifficulty()}`);
      return;
    }
    // F 环绕中心（母球 / 台面）
    if (e.key === 'f' || e.key === 'F') {
      const onCue = toggleOrbitFocus(cueBallOf());
      placeCamera(stage, cueBallOf());
      toast(onCue ? '环绕中心：母球' : '环绕中心：台面');
      return;
    }
    if (e.key === 'Escape') {
      if (hooks.menuShown?.()) { hooks.closeMenu?.(); return; }
      if (helpShown()) { hideHelp(); return; }
      if (charge.active || charge.pull > 0) { cancelCharge('已取消这一杆'); return; }
      if (STATE.placingCue) { cancelPlaceCueBall(); return; }
    }
    if (e.key === '?' || e.key === '/') {
      e.preventDefault();
      toggleHelp();
      return;
    }
    // Tab / Shift+Tab：在合法目标球之间循环，瞄准线直接指向球心
    if (e.key === 'Tab') {
      e.preventDefault();                       // 不然焦点会跳到别的控件
      const t = selectNextTarget(STATE.game.frame, STATE.balls, e.shiftKey ? -1 : 1);
      if (t) {
        const list = legalTargets(STATE.game.frame, STATE.balls);
        const cue = cueBallOf();
        const idx = list.findIndex(b => b.id === t.id) + 1;
        const dist = cue ? Math.hypot(t.x - cue.x, t.z - cue.z) : 0;
        toast(`目标 ${idx}/${list.length}：${labelOf(t.id)} · ${Math.round(dist)}mm`);
      } else {
        toast('这一杆没有可打的目标球');
      }
      return;
    }
    // Z / X：键盘力度预设 ±1%（Shift ±10%）；Enter 按预设出杆
    if (e.key === 'z' || e.key === 'Z' || e.key === 'x' || e.key === 'X') {
      const v = nudgePowerPreset((e.key === 'x' || e.key === 'X') ? 1 : -1, e.shiftKey);
      store.set('powerPreset', v);
      refreshHud();
      hooks.onPowerPreset?.(v);
      toast(`力度预设 ${Math.round(v * 100)}%`);
      hooks.events?.power?.(v);
      return;
    }
    if (e.key === 'Enter') {
      if (aiLocked()) { toast('轮到 AI 出杆，请稍候'); return; }
      // T5：预设力度经手感曲线（线性=原样 / 柔和=低段更细腻）换算后出杆
      const r = startShot(shotFromAim(effectivePower()));
      if (r) { toast(`按预设 ${Math.round(aim.powerPreset * 100)}% 出杆`); hooks.events?.shot?.(); }
      return;
    }
    // Q / E：厚薄微调，接触点每次移动固定 2mm
    if (e.key === 'q' || e.key === 'Q' || e.key === 'e' || e.key === 'E') {
      const off = nudgeThickness(STATE.game.frame, STATE.balls, (e.key === 'e' || e.key === 'E') ? 1 : -1);
      if (off == null) toast('先按 Tab 选一颗目标球');
      hooks.events?.thickness?.(off);
      return;
    }
    // T8：B 球形面板 / I 手动摆球编辑器（避开已用键：A/D/C/F/G/H/J(未用)/K/L/M/N/O/P/Q/E/R/T/V/Z/X）
    if (e.key === 'b' || e.key === 'B') {
      hooks.toggleDrills?.();
      return;
    }
    if (e.key === 'i' || e.key === 'I') {
      hooks.toggleEditor?.();
      return;
    }
    // 音量： [ ] 减增 10%，V 静音
    if (e.key === '[' || e.key === ']') {
      const v = setVolume(audio.volume + (e.key === ']' ? 0.1 : -0.1));
      toast(`音量 ${Math.round(v * 100)}%`);
      return;
    }
    if (e.key === 'v' || e.key === 'V') {
      toast(toggleMute() ? '静音' : `音量 ${Math.round(audio.volume * 100)}%`);
      return;
    }
    // K 练习：保留台面；N 练习：切球型
    if (e.key === 'k' || e.key === 'K') {
      const on = toggleKeepTable();
      if (on != null) toast(on ? '保留台面：开（失误后只放回母球）' : '保留台面：关（失误重摆）');
      return;
    }
    if (e.key === 'n' || e.key === 'N') {
      const d = nextDrill();
      if (d) toast(`球型：${d.label}`);
      return;
    }
    // M 切模式（练习 → 热座 → 人机）
    if (e.key === 'm' || e.key === 'M') {
      cycleMode();
      return;
    }
    // J 手动判 Miss（T13）：上一杆犯规、未先碰 ball on 时显示「判 Miss」入口；AI 回合由 AI 自己决定
    if (e.key === 'j' || e.key === 'J') {
      callManualMiss();
      return;
    }
    // G 认输
    if (e.key === 'g' || e.key === 'G') {
      if (STATE.game.frame.over) return;
      const f = STATE.game.frame;
      const sub = STATE.game.mode === 'ai'
        ? `当前轮到 ${f.players[f.turn].name}，认输后 AI（${f.players[1].name.replace(/^AI（|）$/g, '') || '对手'}）赢下本局。`
        : `当前轮到 ${f.players[f.turn].name}，认输后对手赢下本局。`;
      askChoice('确认认输？', sub, '继续打', '认输', null, () => concede());
      return;
    }
    // H 手中球（练习时在 D 区重新摆母球）
    if (e.key === 'h' || e.key === 'H') {
      if (beginPlaceCueBall()) toast('点击 D 区放下母球');
      return;
    }
    if (e.key === 'Backspace') {
      e.preventDefault();                    // 不然会退回到上一个页面
      if (undoPractice()) { toast('已撤销上一杆'); hooks.events?.undo?.(); }
      return;
    }
    if (e.key === 'r' || e.key === 'R') {
      if (!play.active) { resetScoreHistory(); restartGame(); toast('重开一局'); }
      return;
    }
    held.add(e.code);
  });
  window.addEventListener('keyup', e => held.delete(e.code));
  window.addEventListener('blur', () => held.clear());

  /* 注：窗口尺寸变化统一由 main.ts 的 doResize → resizeStage 处理（含 orientationchange 延迟重排）。
     这里不再重复 setSize：原先两处都会调 renderer.setSize，resize 一次会触发两次 drawing buffer 重建。 */

  /** 出杆播放中冻结相机；平时每帧跟住母球（趴姿是相对母球算的） */
  const syncCamera = (): void => {
    syncViewMode();                               // T5：顶栏视角按钮跟着真正机位刷新（空格/C/1–5/环绕都覆盖）
    viewWatcher?.();                              // 每帧也通知（controls 内部有缓存比较）
    if (play.active) return;
    const cue = cueBallOf();
    if (!cue || cue.onTable === false) return;
    placeCamera(stage, cue);
  };

  refreshNotice();
  refreshScore();
  refreshHud();

  return { tick: updateAimKeys, syncCamera };
}
