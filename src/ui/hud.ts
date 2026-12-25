/* HUD —— 迁移自 legacy/snooker.html 的界面层：计分条、塞盘、力量条、读数、提示条、
   toast、帮助浮层 ?、记分卡、二选一弹层、眼高标尺。
   本模块只碰 DOM：可见状态由调用方传进来，动作通过回调返回（不直接依赖会话/视图）。 */

import type { Frame } from '../core/rules';
import type { FoulRecord } from './session-pure';

const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

/** HTML 转义：玩家名 / 犯规原因可能来自远端（好友房对手可自选名字），拼进 innerHTML 前必须转义 */
export const esc = (v: unknown): string => String(v).replace(/[&<>"']/g, ch => (
  ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;'
));

/* ── 启动遮罩 ── */
export function hideBoot(): void {
  const el = byId('boot');
  if (el) el.classList.add('gone');
}

export function bootError(msg: string): void {
  const bootEl = byId('boot');
  if (!bootEl) return;
  bootEl.innerHTML = '<span>这台机器的浏览器开不了 WebGL</span><span class="err"></span>';
  const err = byId('boot-err');
  if (err) err.textContent = msg;
}

/* ── 底部一闪而过的提示 ── */
let toastTimer = 0;
export function toast(msg: string): void {
  const el = byId('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), 1400);
}

/* ── 左上的状态提示：手中球 / 自由球 / 贴球 ── */
let lastNotice = '\u0000';
export function setNotice(msg: string): void {
  if (msg === lastNotice) return;
  lastNotice = msg;
  const el = byId('notice');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('show', !!msg);
}

/** 只在值变化时才写 DOM（每帧调用 5 次的读数与圆点；避免无谓的样式重算） */
function setText(el: HTMLElement | null, text: string): void {
  if (el && el.textContent !== text) el.textContent = text;
}
function setStyle(el: HTMLElement | null, prop: 'left' | 'top' | 'bottom' | 'height' | 'width', value: string): void {
  if (el && el.style[prop] !== value) el.style[prop] = value;
}

/* ── 力量条：显示当前力度（不是后拉比例 —— 两者在低端差很多） ── */
export function updatePowerBar(active: boolean, power: number, powerPreset: number): void {
  const fill = byId('powerfill');
  const pct = byId('powerpct');
  const tick = byId('powertick');
  const bar = byId('powerbar');
  const t = Math.min(1, Math.max(0, powerPreset)) * 100;
  if (tick) {
    // 桌面竖尺用 bottom；手机横条用 left（CSS 里各取其一）
    setStyle(tick, 'bottom', `${t}%`);
    setStyle(tick, 'left', `${t}%`);
  }
  if (bar) {
    const now = String(Math.round(t));
    if (bar.getAttribute('aria-valuenow') !== now) bar.setAttribute('aria-valuenow', now);
  }
  if (!fill) return;
  const p = active ? Math.min(1, Math.max(0, power)) : 0;
  // 竖尺用 height、手机横条用 width（另一个在 CSS 里被覆盖为 auto）
  setStyle(fill, 'height', `${p * 100}%`);
  setStyle(fill, 'width', `${p * 100}%`);
  setText(pct, active ? `${Math.round(p * 100)}%` : `预设 ${Math.round(powerPreset * 100)}%`);
}

/* ── 眼高标尺：0 = 台面，最高量到 600mm（超过就顶到头，数字仍给真值） ── */
const GAUGE_MAX_MM = 600;
export function updateGauge(height: number, maxHeight: number): void {
  const fill = document.querySelector<HTMLElement>('#gauge .fill');
  const head = document.querySelector<HTMLElement>('#gauge .head');
  const val = byId('gaugeval');
  if (!fill || !head || !val) return;

  const h = Math.min(maxHeight, Math.max(0, height));
  const t = Math.min(1, Math.max(0, h / GAUGE_MAX_MM));
  setStyle(fill, 'height', `${t * 100}%`);
  setStyle(head, 'bottom', `${t * 100}%`);
  setText(val, `${Math.round(h)}mm`);
}

/** HUD：抬杆角度、眼高读数 */
export function refreshHud(elevationDeg: number, heightMm: number, maxHeight: number): void {
  setText(byId('elevreadout'), `${Math.round(elevationDeg)}°`);
  setText(byId('heightreadout'), `${Math.round(heightMm)}mm`);
  updateGauge(heightMm, maxHeight);
}

/** 目标球与厚薄、击球点读数：每帧刷（鼠标一动就会变） */
export function refreshAimReadout(targetText: string, thicknessText: string, spinText: string): void {
  setText(byId('targetreadout'), targetText);
  setText(byId('thickreadout'), thicknessText);
  setText(byId('spinreadout'), spinText);
}

/** 把当前击球点同步到塞盘圆点 */
export function paintSpinPad(spin: { x: number; y: number }): void {
  const dot = byId('spindot');
  setStyle(dot, 'left', `${50 + spin.x * 50}%`);
  setStyle(dot, 'top', `${50 - spin.y * 50}%`);
}

/** 塞盘：拖动设置击球点，双击归零。onSpin 收到盘上的二维偏移（-1..1）。 */
export function bindSpinPad(opts: {
  disabled: () => boolean;
  onSpin: (dxPx: number, dyPx: number, radiusPx: number) => void;
  onReset: () => void;
}): void {
  const pad = byId('spinpad');
  if (!pad) return;

  let dragging = false;
  const apply = (e: PointerEvent): void => {
    const r = pad.getBoundingClientRect();
    opts.onSpin(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2), r.width / 2);
  };

  pad.addEventListener('pointerdown', e => {
    if (opts.disabled()) return;
    dragging = true;
    pad.setPointerCapture(e.pointerId);
    e.preventDefault();
    apply(e);
  });
  pad.addEventListener('pointermove', e => { if (dragging) apply(e); });
  const stop = (): void => { dragging = false; };
  pad.addEventListener('pointerup', stop);
  pad.addEventListener('pointercancel', stop);
  pad.addEventListener('dblclick', e => {
    e.preventDefault();
    opts.onReset();
  });
}

/* ── 二选一弹层（Miss 重打 / 认输确认） ── */
export function askChoice(
  title: string, sub: string, aText: string, bText: string,
  onA: (() => void) | null, onB: (() => void) | null,
): void {
  const el = byId('prompt');
  if (!el) return;
  const t = byId('pr-title');
  const s = byId('pr-sub');
  const a = byId<HTMLButtonElement>('pr-a');
  const b = byId<HTMLButtonElement>('pr-b');
  if (!t || !s || !a || !b) return;
  t.textContent = title;
  s.textContent = sub;
  a.textContent = aText;
  b.textContent = bText;
  a.onclick = () => { el.classList.remove('show'); if (onA) onA(); };
  b.onclick = () => { el.classList.remove('show'); if (onB) onB(); };
  el.classList.add('show');
}

export const promptShown = (): boolean => !!byId('prompt')?.classList.contains('show');

export function hidePrompt(): void {
  byId('prompt')?.classList.remove('show');
}

/* ── 帮助浮层（? 键） ── */
export const helpShown = (): boolean => !!byId('help')?.classList.contains('show');

export function hideHelp(): void {
  byId('help')?.classList.remove('show');
}

export function toggleHelp(): boolean {
  const el = byId('help');
  if (!el) return false;
  const on = el.classList.toggle('show');
  if (on) el.focus();
  return on;
}

/* ── 局末记分卡 ── */
export const scorecardShown = (): boolean => !!byId('scorecard')?.classList.contains('show');

export function showScorecard(frame: Frame, sub: string, fouls: readonly FoulRecord[]): void {
  const card = byId('scorecard');
  const rows = byId('sc-rows');
  if (!card || !rows) return;
  const subEl = byId('sc-sub');
  if (subEl) subEl.textContent = sub || '';
  rows.innerHTML = frame.players.map((p, i) => (
    `<div class="row${frame.winner === i ? ' win' : ''}">`
    + `<span class="name">${esc(p.name)}</span>`
    + `<span class="score">${p.score}</span>`
    + '</div>'
  )).join('') + (fouls.length
    ? `<div class="fouls">${fouls.slice(-8).map(x => (
      `<div class="foul">${esc(frame.players[x.by].name)} · 罚 ${x.points} · ${esc(x.reason)}</div>`
    )).join('')}</div>`
    : '');
  card.classList.add('show');
}

export function hideScorecard(): void {
  byId('scorecard')?.classList.remove('show');
}

/* ── 计分条 ── */
export interface ScoreView {
  mode: 'practice' | 'match' | 'ai';
  /** 可选：覆盖模式标签（好友房用「好友房」） */
  modeLabel?: string;
  /** 人机对战：AI 档位显示名（如「进阶」） */
  aiLevelLabel?: string;
  frame: Frame;
  best: number;
  keepTable: boolean;
  drillLabel: string | null;
  /** 顶部「球型」按钮上的文字（当前球形 / 自定义摆位名） */
  drillButton: string;
  tail: string;
  stat: string;           // 已含 <span class="stat">…</span> 或空串
}

export function renderScore(v: ScoreView): void {
  const modeEl = byId('modelabel');
  const body = byId('scorebody');
  const drillBtn = byId<HTMLButtonElement>('drillbtn');
  if (modeEl) modeEl.textContent = v.modeLabel ?? (v.mode === 'ai' ? `人机${v.aiLevelLabel ? `·${v.aiLevelLabel}` : ''}` : v.mode === 'match' ? '热座' : '练习');
  // 球型按钮：练习模式常显（点它或按 B 打开球形面板）；热座 / 人机隐藏
  if (drillBtn) {
    drillBtn.style.display = v.mode === 'practice' ? '' : 'none';
    drillBtn.innerHTML = `球型 · ${v.drillButton} <kbd>B</kbd>`;
  }
  if (!body) return;

  const f = v.frame;
  if (v.mode === 'match' || v.mode === 'ai') {
    body.innerHTML = f.players.map((p, i) => {
      const up = i === f.turn && !f.over;
      return `<span class="${up ? 'up' : ''}">${esc(p.name)} <b>${p.score}</b>${up ? '  ▲' : ''}</span>`;
    }).join('') + `<span>${v.tail}</span>` + v.stat;
    return;
  }

  const flags: string[] = [];
  if (v.keepTable) flags.push('<span class="stat">保留台面</span>');
  if (v.drillLabel) flags.push(`<span class="stat">球型 ${v.drillLabel}</span>`);
  body.innerHTML =
    `<span>单杆 <b>${f.players[0].break}</b></span>`
    + `<span class="best">最佳 <b>${v.best}</b></span>`
    + `<span>${esc(v.tail)}</span>` + v.stat + flags.join('');
}

/** 初始静态 DOM 上挂记分卡/帮助/帮助按钮的关闭手势 */
export function bindHudDismiss(): void {
  byId('scorecard')?.addEventListener('pointerdown', hideScorecard);
  byId('help')?.addEventListener('pointerdown', hideHelp);
  const helpBtn = byId('helpbtn');
  if (helpBtn) {
    helpBtn.addEventListener('click', e => { e.preventDefault(); toggleHelp(); });
  }
  byId('helpclose')?.addEventListener('click', e => { e.preventDefault(); hideHelp(); });
}
