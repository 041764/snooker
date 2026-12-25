/* 11 · 启动 —— 迁移自 legacy/snooker.html 11 段。
   WebGL 失败兜底、初始质量自适应、每帧渲染循环。
   旧版的 `?test` 页面内套件已退役，测试改由 Vitest（npm test）承担。 */

import './styles/hud.css';
import { aim, charge, PULL } from './view/rig';
import {
  createStage,
  placeCamera,
  renderStage,
  resizeStage,
  updateCue,
  updateTargetRings,
} from './view/basic';
import type { Stage } from './view/basic';
import { updateAids } from './view/aids';
import { aimGuide } from './core/preview';
import { PHYS } from './core/physics';
import { aids, store } from './ui/store';
import { bindInput } from './ui/input';
import { legalTargetIds, selectedTarget } from './ui/aim';
import { createMap2DHost, drawMapFrame, hideShotScore } from './ui/scorecard';
import {
  state as STATE,
  attachStage,
  cueBall,
  placeAll,
  play,
  refreshAimUI,
  refreshHud,
  refreshNotice,
  tickPlayback,
  tickReplayCamera,
} from './ui/session';
import {
  bindHudDismiss,
  bootError,
  hideBoot,
  toast,
} from './ui/hud';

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

  const input = bindInput(stage, { toggleMap });
  bindHudDismiss();

  refreshHud();
  refreshAimUI();
  refreshNotice();

  window.addEventListener('resize', () => resizeStage(stage, window.innerWidth, window.innerHeight));

  let firstFrame = true;
  let prevT = performance.now();
  stage.renderer.setAnimationLoop(() => {
    const now = performance.now();
    const dtMs = Math.min(80, now - prevT);    // 切后台回来时别把整杆一瞬间喷完
    prevT = now;
    adaptQuality(stage, dtMs);

    input.tick(dtMs / 1000);
    tickPlayback(dtMs);
    tickReplayCamera(dtMs);
    input.syncCamera();

    const aiming = !play.active && !play.replay;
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
    const legalIds = legalTargetIds(STATE.game.frame, STATE.balls);
    const selId = selectedTarget(STATE.game.frame, STATE.balls)?.id ?? null;
    updateTargetRings(stage, STATE.balls, legalIds, selId);
    refreshAimUI();
    refreshNotice();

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
    }
  });
}

if (typeof document !== 'undefined') boot();
