/* T5 · 新 HUD 控件绑定（顶栏视角切换 / 力度刻度尺 / 仰角按钮 / 底部微调条 / 瞄准辅助下拉 /
   球桌设置菜单 / 全屏 / 击球按钮）。纯 DOM 胶水，状态来自 rig / store / session。
   input.ts 的键盘路径与这里的按钮共享同一组状态（aim / view / aids / store），互不冲突。 */

import { aim, view, applyPreset } from '../view/rig';
import { placeCamera } from '../view/basic';
import type { Stage } from '../view/basic';
import { held } from '../view/rig';
import { aids, aidLabel, store, cycleDifficulty, difficultyOf } from './store';
import { AID_LEVELS, aidLabelFor } from '../core/preview';
import {
  curvePower,
  nextElevation,
  powerFromRulerY,
  type PowerCurve,
} from './gesture';
import { state as STATE, play, cueBall as cueBallOf, refreshHud, refreshScore, startShot, toggleKeepTable, cycleMode, cycleAiLevel, aiLocked, shotFromAim } from './session';
import { aiLevelInfo } from '../core/ai';
import { legalTargets, selectNextTarget } from './aim';
import { labelOf } from '../core/rules';
import { toast } from './hud';


const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  (typeof document === 'undefined' ? null : (document.getElementById(id) as T | null));

const CLAMP = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** 当前袋口宽容度的显示名（真实 / 标准 / 休闲） */
function difficultyName(): string {
  const d = difficultyOf();
  return d.label.replace(/\s*[（(].*$/, '');
}

/* ── 力度手感曲线：linear（默认，保持 legacy 行为）/ soft（低段更细腻） ── */
const savedCurve = store.get<string>('powerCurve', 'linear');
export const powerState: { curve: PowerCurve } = {
  curve: savedCurve === 'soft' ? 'soft' : 'linear',
};

/** 预设力度经手感曲线换算后的实际出杆力度（Enter / 击球按钮 / 预览共用）。 */
export function effectivePower(): number {
  return curvePower(aim.powerPreset, powerState.curve);
}

/** 设置力度预设（夹取 0.02..1，保留三位小数），落盘并刷新 HUD。 */
export function setPowerPreset(v: number): number {
  const next = Math.round(CLAMP(v, 0.02, 1) * 1000) / 1000;
  aim.powerPreset = next;
  store.set('powerPreset', next);
  refreshHud();
  return next;
}

/** 触摸瞄准手感（柔和 0.45× / 标准 1×），落盘；input.ts 读取。 */
const savedFeel = store.get<string>('touchAimFeel', 'soft');
export const touchState: { feel: 'soft' | 'norm' } = {
  feel: savedFeel === 'norm' ? 'norm' : 'soft',
};

/** 触屏选下一颗合法目标球（与 Tab 键同一套逻辑）。 */
export function cycleTarget(step = 1): void {
  const t = selectNextTarget(STATE.game.frame, STATE.balls, step);
  if (t) {
    const list = legalTargets(STATE.game.frame, STATE.balls);
    const cue = cueBallOf();
    const idx = list.findIndex(b => b.id === t.id) + 1;
    const dist = cue ? Math.hypot(t.x - cue.x, t.z - cue.z) : 0;
    toast(`目标 ${idx}/${list.length}：${labelOf(t.id)} · ${Math.round(dist)}mm`);
  } else {
    toast('这一杆没有可打的目标球');
  }
}

/** 全屏切换（顶栏 ⛶ 与 U 键共用）。不支持全屏的浏览器给一句 toast。 */
export function toggleFullscreen(): void {
  const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void };
  const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void };
  const cur = doc.fullscreenElement || doc.webkitFullscreenElement;
  try {
    if (cur) {
      if (doc.exitFullscreen) doc.exitFullscreen().catch(() => {});
      else doc.webkitExitFullscreen?.();
    } else if (el.requestFullscreen) {
      el.requestFullscreen().catch(() => toast('这个浏览器不允许全屏'));
    } else if (el.webkitRequestFullscreen) {
      el.webkitRequestFullscreen();
    } else {
      toast('这个浏览器不支持全屏');
    }
  } catch {
    toast('这个浏览器不支持全屏');
  }
}

/** 击球：按当前预设力度（经手感曲线）出杆，等同 Enter。返回是否成功。 */
export function shootFromButton(): boolean {
  if (play.active) return false;
  if (aiLocked()) return false;                            // T13：AI 回合 / 手动 Miss 待决期间锁住出杆
  const r = startShot(shotFromAim(effectivePower()));       // 本局已结束 / 手中球由 startShot 自己提示
  if (r) toast(`按预设 ${Math.round(aim.powerPreset * 100)}% 出杆`);
  return !!r;
}

/** 顶栏「全台 / 绕台 / 杆后」。to = overview（= 空格切到 2 后）| orbit（自由环绕机位 4）| follow（C） */
export function gotoView(stage: Stage, to: 'overview' | 'orbit' | 'follow'): void {
  if (to === 'overview') {
    applyPreset('2');
    toast('全台俯视');
  } else if (to === 'orbit') {
    applyPreset('4');
    toast('绕台（右键拖 / 单指拖动环绕）');
  } else {
    view.mode = 'follow';
    view.preset = '1';
    toast('杆后跟随');
  }
  placeCamera(stage, cueBallOf());
  syncViewButtons();
}

let lastViewKey = '';
function viewKey(): string {
  if (view.mode === 'follow') return 'follow';
  if (view.preset === '2') return 'overview';
  return 'orbit';
}

/** 同步顶栏视角按钮的按下态（每帧或切换后调用，只在变化时碰 DOM）。 */
export function syncViewButtons(): void {
  const key = viewKey();
  if (key === lastViewKey) return;
  lastViewKey = key;
  for (const el of Array.from(document.querySelectorAll<HTMLButtonElement>('#viewbtns button'))) {
    const on = el.dataset.view === key;
    el.classList.toggle('on', on);
    el.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

let lastAid = -1;
/** 同步右下「瞄准辅助」下拉到 aids.level（L 键 / 教程改动后调用）。 */
export function syncAidSelect(): void {
  if (aids.level === lastAid) return;
  lastAid = aids.level;
  const sel = byId<HTMLSelectElement>('aidselect');
  if (sel) sel.value = String(aids.level);
}

/** 设置辅助线档位（下拉 onchange / L 键共用）。 */
export function setAidLevel(level: number): number {
  const n = Math.trunc(Number(level));
  aids.level = Number.isFinite(n) && n >= 0 && n < AID_LEVELS ? n : aids.level;
  store.set('aidLevel', aids.level);
  syncAidSelect();
  return aids.level;
}

export interface ControlHooks {
  /** 教程：力度被调整（下拉/滚轮/按钮拖动都算） */
  onPowerAdjusted?(v: number): void;
  /** 首次交互的音频唤醒（按钮点击也会触发 window pointerdown，这里兜底） */
  enableAudio?(): void;
}

/**
 * 绑定新 HUD 的全部按钮与控件。返回每帧要调用的 sync（只做便宜的缓存比较）。
 */
export function bindControls(stage: Stage, hooks: ControlHooks = {}): { sync: () => void; closeMenu: () => void; menuShown: () => boolean } {
  const enableAudio = (): void => { hooks.enableAudio?.(); };

  /* ── 顶栏：视角切换 ── */
  for (const el of Array.from(document.querySelectorAll<HTMLButtonElement>('#viewbtns button'))) {
    el.addEventListener('click', e => {
      e.preventDefault();
      const v = el.dataset.view;
      if (v === 'overview' || v === 'orbit' || v === 'follow') gotoView(stage, v);
      el.blur();                                   // 避免空格再触发一次按钮
    });
  }

  /* ── 顶栏：球桌设置菜单 ── */
  const menu = byId('tablemenu');
  const tableBtn = byId('tablebtn');
  const tmDiff = byId('tm-diff');
  const tmKeep = byId('tm-keep');
  const tmMode = byId('tm-mode');
  const tmAi = byId('tm-ai');
  const tmAim = byId('tm-aim');
  const modeName = (): string => (STATE.game.mode === 'ai' ? '人机' : STATE.game.mode === 'match' ? '热座' : '练习');
  const paintMenu = (): void => {
    if (tmDiff) tmDiff.innerHTML = `袋口宽容度 <b>${difficultyName()}</b>`;
    if (tmKeep) tmKeep.innerHTML = `保留台面 <b>${STATE.game.keepTable ? '开' : '关'}</b>`;
    if (tmMode) tmMode.innerHTML = `模式 <b>${modeName()}</b>（练习→热座→人机）`;
    if (tmAi) tmAi.innerHTML = `AI 档位 <b>${aiLevelInfo(STATE.game.aiLevel).label}</b>`;
    if (tmAim) tmAim.innerHTML = `触摸瞄准 <b>${touchState.feel === 'soft' ? '柔和' : '标准'}</b>`;
  };
  const closeMenu = (): void => { menu?.classList.remove('show'); tableBtn?.classList.remove('on'); };
  /** 菜单是否开着（input.ts 的 Esc 用它决定是否先关菜单） */
  const menuShown = (): boolean => !!menu?.classList.contains('show');
  const openMenu = (): void => { paintMenu(); menu?.classList.add('show'); tableBtn?.classList.add('on'); };
  tableBtn?.addEventListener('click', e => {
    e.preventDefault();
    if (menu?.classList.contains('show')) closeMenu(); else openMenu();
    tableBtn.blur();
  });
  tmDiff?.addEventListener('click', () => { toast(`袋口宽容度：${cycleDifficulty()}`); paintMenu(); });
  tmKeep?.addEventListener('click', () => {
    const on = toggleKeepTable();
    if (on != null) toast(on ? '保留台面：开（失误后只放回母球）' : '保留台面：关（失误重摆）');
    else toast('保留台面只在练习模式里（按 M 切回练习）');
    paintMenu();
  });
  tmMode?.addEventListener('click', e => { cycleMode(); refreshScore(); paintMenu(); (e.currentTarget as HTMLElement).blur(); });
  tmAi?.addEventListener('click', e => {
    const id = cycleAiLevel();
    toast(`AI 档位：${aiLevelInfo(id).label}${STATE.game.mode === 'ai' ? '' : '（按 M 或点「模式」切到人机对战）'}`);
    refreshScore();
    paintMenu();
    (e.currentTarget as HTMLElement).blur();
  });
  tmAim?.addEventListener('click', () => {
    touchState.feel = touchState.feel === 'soft' ? 'norm' : 'soft';
    store.set('touchAimFeel', touchState.feel);
    toast(touchState.feel === 'soft' ? '触摸瞄准：柔和（更慢更稳）' : '触摸瞄准：标准（与鼠标同速）');
    paintMenu();
  });
  document.addEventListener('pointerdown', e => {
    if (!menu?.classList.contains('show')) return;
    const t = e.target as Node | null;
    if (t && (menu.contains(t) || tableBtn?.contains(t))) return;
    closeMenu();
  });

  /* ── 顶栏：全屏 ── */
  const fullBtn = byId('fullbtn');
  fullBtn?.addEventListener('click', e => { e.preventDefault(); toggleFullscreen(); fullBtn.blur(); });
  const syncFull = (): void => {
    const on = !!document.fullscreenElement;
    fullBtn?.classList.toggle('on', on);
    fullBtn?.setAttribute('title', on ? '退出全屏（U）' : '全屏（U）');
  };
  document.addEventListener('fullscreenchange', syncFull);
  syncFull();

  /* ── 右侧：竖直力度刻度尺（点选 / 拖动 / 滚轮） ── */
  const bar = byId('powerbar');
  const pct = byId('powerpct');
  let dragId: number | null = null;
  const setPctLabel = (v: number): void => { if (pct) pct.textContent = `预设 ${Math.round(v * 100)}%`; };
  const applyPowerAt = (clientX: number, clientY: number): void => {
    if (!bar) return;
    const r = bar.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    const v = r.width > r.height
      ? CLAMP((clientX - r.left) / r.width, 0.02, 1)            // 手机横条
      : powerFromRulerY(clientY, r.top, r.height);              // 桌面竖尺
    const next = setPowerPreset(v);
    setPctLabel(next);
    hooks.onPowerAdjusted?.(next);
  };
  if (bar) {
    bar.addEventListener('pointerdown', e => {
      if (play.active) return;
      e.preventDefault();
      enableAudio();
      dragId = e.pointerId;
      try { bar.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      bar.classList.add('drag');
      applyPowerAt(e.clientX, e.clientY);
    });
    bar.addEventListener('pointermove', e => { if (dragId === e.pointerId) applyPowerAt(e.clientX, e.clientY); });
    const endDrag = (e: PointerEvent): void => {
      if (dragId !== e.pointerId) return;
      dragId = null;
      bar.classList.remove('drag');
      try { if (bar.hasPointerCapture(e.pointerId)) bar.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };
    bar.addEventListener('pointerup', endDrag);
    bar.addEventListener('pointercancel', endDrag);
    bar.addEventListener('wheel', e => {
      e.preventDefault();
      if (play.active) return;
      const sign = e.deltaY < 0 ? 1 : -1;
      const next = setPowerPreset(aim.powerPreset + sign * (e.shiftKey ? 0.05 : 0.01));
      setPctLabel(next);
      hooks.onPowerAdjusted?.(next);
    }, { passive: false });
  }
  const curveBtn = byId('powercurve');
  const paintCurve = (): void => {
    if (!curveBtn) return;
    const soft = powerState.curve === 'soft';
    curveBtn.textContent = soft ? '柔和' : '线性';
    curveBtn.classList.toggle('soft', soft);
    curveBtn.setAttribute('aria-pressed', soft ? 'true' : 'false');
  };
  curveBtn?.addEventListener('click', e => {
    e.preventDefault();
    powerState.curve = powerState.curve === 'linear' ? 'soft' : 'linear';
    store.set('powerCurve', powerState.curve);
    paintCurve();
    refreshHud();
    toast(powerState.curve === 'soft' ? '力度曲线：柔和（低段更细腻）' : '力度曲线：线性');
    curveBtn.blur();
  });
  paintCurve();
  setPctLabel(aim.powerPreset);

  /* ── 击球按钮 ── */
  const shootBtn = byId<HTMLButtonElement>('shootbtn');
  shootBtn?.addEventListener('click', e => {
    e.preventDefault();
    enableAudio();
    shootFromButton();
    shootBtn.blur();
  });

  /* ── 仰角按钮：点按循环档位 ── */
  const elevBtn = byId('elevbtn');
  elevBtn?.addEventListener('click', e => {
    e.preventDefault();
    if (play.active) return;
    aim.elevation = nextElevation(aim.elevation);
    refreshHud();
    toast(`抬杆 ${Math.round(aim.elevation)}°`);
    elevBtn.blur();
  });

  /* ── 底部微调条：按住 ◀ / ▶ 连续微调（等价于按住 Shift+A / Shift+D：9°/s）；「选球」= Tab ── */
  const holdKey = (btn: HTMLElement | null, code: 'KeyA' | 'KeyD'): void => {
    if (!btn) return;
    let active = false;
    const start = (e: PointerEvent): void => {
      if (play.active) return;
      e.preventDefault();
      active = true;
      try { btn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      held.add('ShiftLeft');        // 细调倍率 0.1
      held.add(code);
      btn.classList.add('on');
    };
    const stop = (): void => {
      if (!active) return;
      active = false;
      held.delete(code);
      held.delete('ShiftLeft');
      btn.classList.remove('on');
    };
    btn.addEventListener('pointerdown', start);
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointercancel', stop);
    btn.addEventListener('lostpointercapture', stop);
  };
  holdKey(byId('fine-left'), 'KeyA');
  holdKey(byId('fine-right'), 'KeyD');
  byId('targetbtn')?.addEventListener('click', e => {
    e.preventDefault();
    if (!play.active) cycleTarget(1);
    (e.currentTarget as HTMLElement).blur();
  });

  /* ── 右下：瞄准辅助下拉 ── */
  const sel = byId<HTMLSelectElement>('aidselect');
  if (sel) {
    if (sel.options.length !== AID_LEVELS) {
      sel.innerHTML = Array.from({ length: AID_LEVELS }, (_v, i) => `<option value="${i}">${aidLabelFor(i)}</option>`).join('');
    }
    sel.value = String(aids.level);
    lastAid = aids.level;
    sel.addEventListener('change', () => {
      setAidLevel(Number(sel.value));
      toast(`辅助线：${aidLabel()}`);
      sel.blur();
    });
  }

  let lastElevOn = false;
  let lastShootDis = false;
  const sync = (): void => {
    syncViewButtons();
    syncAidSelect();
    const dis = play.active || STATE.game.frame.over || aiLocked();
    if (shootBtn && dis !== lastShootDis) { shootBtn.disabled = dis; lastShootDis = dis; }
    const eOn = aim.elevation > 0.01;
    if (elevBtn && eOn !== lastElevOn) { elevBtn.classList.toggle('on', eOn); lastElevOn = eOn; }
  };

  // 菜单开着时，Esc 由 input.ts 的 keydown 统一关（通过 closeMenu 钩子）
  return { sync, closeMenu, menuShown };
}
