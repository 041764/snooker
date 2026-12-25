/* 11 · 启动 —— 迁移自 legacy/snooker.html 11 段。
   WebGL 失败兜底、初始质量自适应、每帧渲染循环。
   旧版的 `?test` 页面内套件已退役，测试改由 Vitest（npm test）承担。 */

import './styles/hud.css';
import { aim, charge, orbit, PULL, view } from './view/rig';
import {
  createStage,
  finishCamera,
  frameStats,
  placeCamera,
  renderStage,
  resizeStage,
  tickCamera,
  updateCue,
  updateTargetRings,
} from './view/basic';
import type { Stage } from './view/basic';
import { updateAids } from './view/aids';
import { aimGuide } from './core/preview';
import { PHYS } from './core/physics';
import { aids, store } from './ui/store';
import { bindInput, setViewWatcher } from './ui/input';
import { bindControls } from './ui/controls';
import { legalTargetIds, selectedTarget } from './ui/aim';
import { createMap2DHost, drawMapFrame, hideShotScore } from './ui/scorecard';
import {
  state as STATE,
  attachStage,
  aiLocked,
  cueBall,
  placeAll,
  play,
  refreshAimUI,
  refreshHud,
  refreshNotice,
  tickAi,
  tickPlayback,
  tickReplayCamera,
} from './ui/session';
import {
  bindHudDismiss,
  bootError,
  hideBoot,
  toast,
} from './ui/hud';
import { TUTORIAL_DRILL, TUTORIAL_DRILL_ID } from './core/drills';
import type { DrillDef, TutorialSnapshot } from './core/drills';
import { createDrillPanel } from './ui/drills-panel';
import { createEditor } from './ui/editor';
import { createTutorial } from './ui/tutorial';
import { initDuel } from './ui/duel';
import { createFreeBallMenu } from './ui/freeball';
import { createMissMenu } from './ui/miss-menu';
import {
  applyCustomLayout,
  refreshScore,
  setDrill,
  setDrillById,
  startSnapshot,
} from './ui/session';
import type { StartSnapshot } from './ui/session';
import { selectedTarget as selectedTargetOf } from './ui/aim';

/* ── 自适应分辨率：目标 60fps，持续超标就降像素比，有余量再升回去 ── */
const quality = {
  maxRatio: Math.min(window.devicePixelRatio || 1, 2),
  ratio: 0,
  avgMs: 16.7,
  cooldown: 0,
};

function applyPixelRatio(stage: Stage): void {
  stage.renderer.setPixelRatio(quality.ratio);
  stage.renderer.setSize(window.innerWidth, window.innerHeight, false);
}

export function initQuality(stage: Stage): void {
  // 起步不用满像素比：先给 1.5，跑得动再往上加
  quality.ratio = Math.min(quality.maxRatio, 1.5);
  applyPixelRatio(stage);
}

export function adaptQuality(stage: Stage, dtMs: number): void {
  quality.avgMs = quality.avgMs * 0.92 + dtMs * 0.08;
  if (quality.cooldown > 0) { quality.cooldown--; return; }

  if (quality.avgMs > 26 && quality.ratio > 1) {
    quality.ratio = Math.max(1, quality.ratio - 0.5);
    applyPixelRatio(stage);
    quality.cooldown = 30;
  } else if (quality.avgMs > 19 && quality.ratio > 1) {
    quality.ratio = Math.max(1, quality.ratio - 0.25);
    applyPixelRatio(stage);
    quality.cooldown = 45;
  } else if (quality.avgMs < 13 && quality.ratio < quality.maxRatio) {
    quality.ratio = Math.min(quality.maxRatio, quality.ratio + 0.25);
    applyPixelRatio(stage);
    quality.cooldown = 120;
  }
}

function boot(): void {
  const canvas = document.getElementById('scene') as HTMLCanvasElement | null;
  if (!canvas) return;

  let stage: Stage;
  try {
    stage = createStage(canvas);
  } catch (err) {
    bootError(err instanceof Error ? err.message : String(err));
    return;
  }

  initQuality(stage);
  attachStage(stage);

  // 恢复力度预设（aim 的字面量在 store 之前声明，不能在那里读 localStorage）
  const savedPreset = store.get<number | null>('powerPreset', null);
  if (typeof savedPreset === 'number' && savedPreset >= PULL.minPower && savedPreset <= 1) {
    aim.powerPreset = savedPreset;
  }

  placeAll();
  placeCamera(stage, cueBall());

  /* 2D 全台俯视图：覆盖式卡片，切换不改任何会话/瞄准状态；3D 画面照常渲染保底。
     T 键与左下角「2D 俯视」按钮调同一个 toggle。 */
  let mapToggle: () => void = () => {};
  const map = createMap2DHost(() => mapToggle());
  const closeMap = document.getElementById('mapclose');
  if (closeMap) closeMap.addEventListener('click', e => { e.preventDefault(); toggleMap(); });
  const ssClose = document.getElementById('ss-close');
  if (ssClose) ssClose.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); hideShotScore(); });
  function toggleMap(): void {
    const on = map.toggle();
    if (on) {
      // 2D 卡片打开时释放指针锁定，鼠标可以正常点「回 3D」或按 T
      if (document.pointerLockElement) document.exitPointerLock?.();
      toast('2D 全台俯视图（按 T 回 3D）');
    }
  }
  mapToggle = toggleMap;

  /* ═══ T8：训练球形面板 / 手动摆球编辑器 / 新手教程 ═══
     三者共用一个「输入锁」：任一开着时 3D 场景不再吃鼠标瞄准与出杆键，键盘先交给弹层。 */
  // 教程的完成判定快照：在教程开始时清零的计数 + 实时可读的 aim / 辅助线档位
  const tut = {
    active: false,
    thicknessAdjusted: false,
    powerAdjusted: false,
    shots: 0,
    scored: false,
    undoUsed: false,
    prevScores: 0,
    saved: null as StartSnapshot | null,
    savedAid: aids.level,
  };
  let tutorialHandle: ReturnType<typeof createTutorial> | null = null;
  const panelDrillId = (): string | null => {
    const n = startSnapshot();
    if (n.custom) return null;
    return n.drillId;
  };

  const tutSnapshot = (): TutorialSnapshot => {
    const sel = selectedTargetOf(STATE.game.frame, STATE.balls);
    return {
      selectedTarget: sel ? sel.id : null,
      thicknessAdjusted: tut.thicknessAdjusted,
      contactOffset: null,
      spin: { x: aim.spin.x, y: aim.spin.y },
      powerPreset: aim.powerPreset,
      powerAdjusted: tut.powerAdjusted,
      shots: tut.shots,
      scored: tut.scored,
      aidLevel: aids.level,
      undoUsed: tut.undoUsed,
    };
  };

  const leaveTutorial = (reason: 'done' | 'skip' | 'manual'): void => {
    tut.active = false;
    aids.level = tut.savedAid;
    store.set('aidLevel', aids.level);
    // 恢复到进入教程之前的球形 / 自定义摆位
    const saved = tut.saved;
    if (saved && saved.customBalls) applyCustomLayout(saved.customBalls, '自定义摆位');
    else setDrillById(saved ? saved.drillId : 'break');
    tut.saved = null;
    if (panel) panel.setCurrent(panelDrillId());
    refreshScore();
    if (reason === 'done') toast('教程完成！已回到普通练习');
    else if (reason === 'skip') toast('已跳过教程，回到练习');
  };

  tutorialHandle = createTutorial({
    onEnter(): void {
      if (tut.active) return;               // 「重来」时保持原保存态
      tut.active = true;
      tut.thicknessAdjusted = false;
      tut.powerAdjusted = false;
      tut.shots = 0;
      tut.scored = false;
      tut.undoUsed = false;
      tut.prevScores = STATE.scores.length;
      tut.savedAid = aids.level;
      tut.saved = startSnapshot();
      if (document.pointerLockElement) document.exitPointerLock?.();
      setDrill(TUTORIAL_DRILL);
      // 教程期间固定「保留台面」：没打进也会把母球放回原位，这样最后一步的撤销总能退回上一杆。
      // （不写 localStorage，退出教程后各球型仍是默认的「失误重摆」）
      STATE.game.keepTable = true;
      // 教程期间统一从第 2 档（出球线 + 幽灵球）开始；最后一步要求按 L 切到第 4 档（走位预览）
      if (aids.level !== 2) { aids.level = 2; store.set('aidLevel', 2); }
      if (panel) panel.setCurrent(TUTORIAL_DRILL_ID);
    },
    onRestart(): void {
      tut.thicknessAdjusted = false;
      tut.powerAdjusted = false;
      tut.shots = 0;
      tut.scored = false;
      tut.undoUsed = false;
      tut.prevScores = 0;
      setDrill(TUTORIAL_DRILL);
      STATE.game.keepTable = true;
      if (aids.level !== 2) { aids.level = 2; store.set('aidLevel', 2); }
    },
    onExit(reason): void { leaveTutorial(reason); },
    snapshot: tutSnapshot,
    toast: (m: string) => toast(m),
  });

  const editor = createEditor({
    snapshot: () => STATE.balls,
    onApply(balls) {
      const out = applyCustomLayout(balls, '自定义摆位');
      if (out.ok) {
        if (panel) panel.setCurrent(null);
        toast('已应用自定义摆位');
      }
      return out;
    },
    onClose(reason): void {
      if (reason === 'applied') placeAll();
      refreshScore();
    },
    toast: (m: string) => toast(m),
  });

  const panel = createDrillPanel({
    onPickDrill(d: DrillDef): void {
      if (STATE.game.mode !== 'practice') { toast('球型只在练习模式里有（按 M 切回练习）'); return; }
      if (setDrill(d)) {
        panel.setCurrent(d.id);
        toast(`球型：${d.label}`);
      }
    },
    onTutorial(): void {
      if (STATE.game.mode !== 'practice') { toast('教程只在练习模式里有（按 M 切回练习）'); return; }
      tutorialHandle?.start();
    },
    onEdit(): void {
      if (STATE.game.mode !== 'practice') { toast('摆球只在练习模式里有（按 M 切回练习）'); return; }
      if (play.active) { toast('这一杆还在走，等球停了再摆'); return; }
      if (document.pointerLockElement) document.exitPointerLock?.();
      editor.open();
    },
  });
  panel.setCurrent(panelDrillId());

  const openDrills = (): void => { if (!editor.visible && !tut.active) panel.toggle(); };
  const openEditor = (): void => {
    if (panel.visible || tut.active) return;
    if (STATE.game.mode !== 'practice') { toast('摆球只在练习模式里有（按 M 切回练习）'); return; }
    if (play.active) { toast('这一杆还在走，等球停了再摆'); return; }
    if (document.pointerLockElement) document.exitPointerLock?.();
    editor.open();
  };

  // T11：好友房（未开启时 locked()/modalOpen() 恒为 false，本地模式不受影响）
  const duel = initDuel();
  /* ═══ T5：新 HUD 控件（顶栏视角 / 力度尺 / 仰角 / 微调条 / 瞄准辅助下拉 / 球桌设置 / 全屏 / 击球）═══ */
  const controls = bindControls(stage, {
    onPowerAdjusted(v: number): void { hooksPowerAdjusted(v); },
    enableAudio: () => {},
  });
  function hooksPowerAdjusted(_v: number): void {
    tut.powerAdjusted = true;
  }
  setViewWatcher(() => controls.sync());

  const input = bindInput(stage, {
    toggleMap,
    menuShown: () => controls.menuShown(),
    closeMenu: () => controls.closeMenu(),
    onPowerPreset: () => controls.sync(),
    toggleDrills: openDrills,
    toggleEditor: openEditor,
    overlayOpen: () => panel.visible || editor.visible || tut.active || duel.modalOpen(),
    inputLocked: () => panel.visible || editor.visible || tut.active || duel.locked(),
    overlayKey(e: KeyboardEvent): boolean {
      if (duel.modalOpen()) return true;
      if (editor.visible) { editor.key(e); return true; }
      if (panel.visible) {
        if (e.key === 'Escape' || e.key === 'b' || e.key === 'B') panel.close();
        return true;                        // 面板开着时吞掉其它键，避免背后出杆
      }
      if (tut.active) {
        if (e.key === 'Escape') { tutorialHandle?.escape(); return true; }
        // 教程进行中不许切模式 / 换球型 / 开编辑器（会打乱教程摆位与步骤状态）
        if (['m', 'M', 'n', 'N', 'b', 'B', 'i', 'I'].includes(e.key)) return true;
        return false;                       // 其余键照常（由 step 的 check 判定）
      }
      return false;
    },
    events: {
      thickness(off: number | null): void { if (off != null) tut.thicknessAdjusted = true; },
      power(): void { tut.powerAdjusted = true; },
      shot(): void { if (tut.active) tut.shots++; },
      undo(): void { if (tut.active) tut.undoUsed = true; },
    },
  });
  bindHudDismiss();
  // T13：自由球申报菜单 / 手动 Miss 入口（每帧 sync，内部缓存）
  const freeBallMenu = createFreeBallMenu();
  const missMenu = createMissMenu();

  // 顶部「球型 / 摆球」按钮与弹层里的入口
  document.getElementById('drillbtn')?.addEventListener('click', e => { e.preventDefault(); openDrills(); });
  document.getElementById('editbtn')?.addEventListener('click', e => { e.preventDefault(); openEditor(); });

  refreshHud();
  refreshAimUI();
  refreshNotice();

  // 台面最大化：canvas 占满视口（手机竖屏 100dvh，地址栏收起也不截断）
  const doResize = (): void => { resizeStage(stage, window.innerWidth, window.innerHeight); };
  window.addEventListener('resize', doResize);
  window.addEventListener('orientationchange', () => setTimeout(doResize, 120));
  doResize();

  // body.touch：触屏设备（首次触摸也会补上），CSS 用来隐藏 hover 提示
  if (typeof window !== 'undefined' && ('ontouchstart' in window || (navigator.maxTouchPoints || 0) > 0)) {
    document.body.classList.add('touch');
  }

  let firstFrame = true;
  let prevT = performance.now();
  let wasPlaying = false;
  stage.renderer.setAnimationLoop(() => {
    const now = performance.now();
    const dtMs = Math.min(80, now - prevT);    // 切后台回来时别把整杆一瞬间喷完
    prevT = now;
    adaptQuality(stage, dtMs);

    input.tick(dtMs / 1000);
    tickPlayback(dtMs);
    duel.tick();
    tickAi(dtMs);
    const replaying = play.replay;
    tickReplayCamera(dtMs);

    // 出杆瞬间冻结相机（T4：还没走完的机位过渡先一步到位，不能冻在半途）；回放走轨道机，不缓动
    if (play.active && !wasPlaying) finishCamera(stage);
    wasPlaying = play.active;
    if (!play.active && !replaying) {
      input.syncCamera();
      tickCamera(stage, dtMs / 1000);
    }

    // T8：教程每帧判定当前步骤是否完成（完成则自动前进）；编辑器可见时重绘 2D 摆球画布
    if (tut.active) {
      if (STATE.scores.length > tut.prevScores && STATE.scores.length > 0) tut.scored = true;
      tutorialHandle?.tick();
    }
    if (editor.visible) editor.draw();

    const overlayUp = panel.visible || editor.visible || tut.active;
    document.body.classList.toggle('overlay-on', overlayUp);
    const aiming = !play.active && !play.replay && !editor.visible && !panel.visible && !aiLocked();
    const cue = cueBall();
    updateCue(
      stage, cue, aiming,
      aim.yaw, charge.active ? charge.pull : 0, aim.elevation, aim.spin, PHYS.tipLimit,
    );
    const powerNow = charge.active ? aim.power : aim.powerPreset;
    updateAids(stage.aids, {
      level: aids.level,
      aiming,
      now,
      cue,
      balls: STATE.balls,
      shot: { yaw: aim.yaw, power: powerNow, elevation: aim.elevation, spin: { x: aim.spin.x, y: aim.spin.y } },
      yaw: aim.yaw,
      spin: aim.spin,
      elevation: aim.elevation,
    });
    // T5：放大镜取景框出现时，右下角控件上移让位；每帧同步新控件状态（内部有缓存比较，很便宜）
    document.body.classList.toggle('mag-on', stage.aids.magnifier.visible);
    controls.sync();
    const legalIds = legalTargetIds(STATE.game.frame, STATE.balls);
    const selId = selectedTarget(STATE.game.frame, STATE.balls)?.id ?? null;
    updateTargetRings(stage, STATE.balls, legalIds, selId);
    refreshAimUI();
    refreshNotice();
    freeBallMenu.sync();
    missMenu.sync();

    renderStage(stage);

    // 2D 全台俯视图（显示时才画）：当前摆位、目标球、瞄准方向/辅助线、走位预览、已结算的评分
    if (map.visible) {
      const guide = aiming && cue && cue.onTable !== false
        ? aimGuide(cue, aim.yaw, STATE.balls, { spin: aim.spin, elevation: aim.elevation })
        : null;
      drawMapFrame(map, {
        balls: STATE.balls,
        guide,
        preview: aiming && stage.aids.preview.snapshot().visible ? stage.aids.preview.res : null,
        legalIds,
        selectedId: selId,
        yaw: aim.yaw,
        placingCue: STATE.placingCue,
      });
    }

    if (firstFrame) {
      firstFrame = false;
      hideBoot();
      // 调试/验收用：在控制台读 window.__snooker 可看一帧的渲染统计（不参与逻辑）
      (window as any).__snooker = { stage, frameStats: () => frameStats(stage), aim, view, orbit, aids };
    }
  });
}

if (typeof document !== 'undefined') boot();
