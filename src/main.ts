/* 11 · 启动 —— 迁移自 legacy/snooker.html 11 段。
   WebGL 失败兜底、初始质量自适应、每帧渲染循环。
   旧版的 `?test` 页面内套件已退役，测试改由 Vitest（npm test）承担。 */

import './styles/hud.css';
import { aim, charge, PULL } from './view/rig';
import {
  createStage,
  finishCamera,
  frameStats,
  placeCamera,
  renderStage,
  resizeStage,
  tickCamera,
  updateAimLines,
  updateCue,
  updateTargetRings,
} from './view/basic';
import type { Stage } from './view/basic';
import { PHYS } from './core/physics';
import { aids, store } from './ui/store';
import { bindInput } from './ui/input';
import { legalTargetIds, selectedTarget } from './ui/aim';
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
  const input = bindInput(stage);
  bindHudDismiss();

  refreshHud();
  refreshAimUI();
  refreshNotice();

  window.addEventListener('resize', () => resizeStage(stage, window.innerWidth, window.innerHeight));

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
    const replaying = play.replay;
    tickReplayCamera(dtMs);

    // 出杆瞬间冻结相机（T4：还没走完的机位过渡先一步到位，不能冻在半途）；回放走轨道机，不缓动
    if (play.active && !wasPlaying) finishCamera(stage);
    wasPlaying = play.active;
    if (!play.active && !replaying) {
      input.syncCamera();
      tickCamera(stage, dtMs / 1000);
    }

    const aiming = !play.active && !play.replay;
    const cue = cueBall();
    updateCue(
      stage, cue, aiming,
      aim.yaw, charge.active ? charge.pull : 0, aim.elevation, aim.spin, PHYS.tipLimit,
    );
    updateAimLines(stage, aiming, cue, STATE.balls, aim.yaw, aim.spin, aim.elevation, aids.level);
    updateTargetRings(
      stage, STATE.balls,
      legalTargetIds(STATE.game.frame, STATE.balls),
      selectedTarget(STATE.game.frame, STATE.balls)?.id ?? null,
    );
    refreshAimUI();
    refreshNotice();

    renderStage(stage);

    if (firstFrame) {
      firstFrame = false;
      hideBoot();
      // 调试/验收用：在控制台读 window.__snooker 可看一帧的渲染统计（不参与逻辑）
      (window as any).__snooker = { stage, frameStats: () => frameStats(stage) };
    }
  });
}

if (typeof document !== 'undefined') boot();
